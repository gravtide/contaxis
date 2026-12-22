import type { Agent } from '@deepseek-ai/dsh-agent'
import type { FsObservation, FsTarget } from '@deepseek-ai/dsh-fs'
import type { ToolCallBlock } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { ToolDefinition, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { isDeepStrictEqual } from 'node:util'
import type { RequestKey } from '../../session/requests'
import { sessionKeyFromHeader } from '../../session/session-log'
import { sameSessionKey, type ScopedSourceSpan, type SessionKey } from '../../session/sources'

export interface ReadScope {
  /** Runtime identities supplied by the managed composition. IDs must change on replacement. */
  readonly presetRevision: string
  readonly fileSystem: string
}

export interface ReadBinding extends ReadScope {
  /** The attested local built-in definition. A name match cannot authenticate it. */
  readonly readDefinition: ToolDefinition
}

export interface ReadArguments {
  readonly file_path: string
  readonly offset?: number
  readonly limit?: number
}

interface ReadPosition extends RequestKey {
  readonly session: SessionKey
  readonly scope: ReadScope
  readonly seq: number
}

export interface CompleteRead extends ReadPosition {
  readonly kind: 'complete'
  readonly callSeq: number
  readonly callId: string
  readonly targetKey: string
  readonly version: string
  readonly arguments: ReadArguments
  readonly writeEpoch: number
  /** The entire model-facing read envelope, in session-event code points. */
  readonly source: ScopedSourceSpan
}

type BarrierReason = 'unverified' | 'incomplete' | 'failed' | 'cancelled' | 'unclosed' | 'scope-changed' | 'write'

export interface ReadBarrier extends ReadPosition {
  readonly kind: 'barrier'
  readonly reason: BarrierReason
  readonly callSeq?: number
  readonly callId?: string
}

export type ReadObservation = CompleteRead | ReadBarrier

interface FileRead {
  readonly targetKey: string
  readonly version: string
}

interface Execution {
  readonly exec: Readonly<ToolExecution>
  readonly writeEpoch: number
  observed?: FileRead | null
  dispatched?: Readonly<ToolExecutionResult>
  final?: Readonly<ToolExecutionResult>
}

interface Call {
  readonly block: ToolCallBlock
  readonly args?: ReadArguments
  seq?: number
  execution?: Execution
  resultSeq?: number
  observation?: ReadObservation
}

interface Step extends RequestKey {
  readonly binding: ReadBinding
  readonly calls: Map<string, Call>
  invalid: boolean
  replySeen: boolean
  firstRead?: string
}

interface LiveSession {
  readonly agent: Agent
  readonly key: SessionKey
  binding: ReadBinding
  readonly records: ReadObservation[]
  readonly usedReadIds: Set<string>
  cursor: number
  latestStep: RequestKey
  step?: Step
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value as Record<string, unknown>
}

function integer(value: unknown, minimum: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum
}

function readArguments(input: unknown): ReadArguments | undefined {
  const row = object(input)
  if (!row) return undefined
  const { file_path, offset, limit } = row
  if (typeof file_path !== 'string' || !file_path.trim() || (offset !== undefined && !integer(offset, 1)) || (limit !== undefined && !integer(limit, 1))) {
    return undefined
  }
  if (Object.keys(row).some((key) => key !== 'file_path' && key !== 'offset' && key !== 'limit')) return undefined
  return { file_path, ...(offset === undefined ? {} : { offset }), ...(limit === undefined ? {} : { limit }) }
}

function loggedArguments(block: ToolCallBlock): ReadArguments | undefined {
  if (block.name !== 'read') return undefined
  try {
    return readArguments(JSON.parse(block.arguments))
  } catch {
    return undefined
  }
}

function sameBinding(left: ReadBinding, right: ReadBinding | undefined): boolean {
  return (
    right !== undefined && left.readDefinition === right.readDefinition && left.fileSystem === right.fileSystem && left.presetRevision === right.presetRevision
  )
}

function position(state: LiveSession, step: RequestKey, seq: number): ReadPosition {
  const { presetRevision, fileSystem } = state.binding
  return { session: state.key, scope: { presetRevision, fileSystem }, seq, turn: step.turn, step: step.step }
}

function barrier(at: ReadPosition, reason: BarrierReason, call?: Call): ReadBarrier {
  return { ...at, kind: 'barrier', reason, ...(call && { callId: call.block.id, callSeq: call.seq }) }
}

/** Check the rc.3 read window and exact renderer output against the committed model text. */
function fullText(value: unknown, meta: unknown, text: string, request: ReadArguments): boolean {
  const window = object(value)
  const card = object(meta)
  if (!window || !card) return false
  const { path, offset, totalLines, lines } = window
  if (typeof path !== 'string' || !path || /[\r\n\0]/u.test(path) || !integer(totalLines, 0) || !Array.isArray(lines)) return false
  if ((request.offset ?? 1) !== 1 || offset !== 1 || lines.length !== totalLines || (request.limit !== undefined && totalLines > request.limit)) return false
  if (card.path !== path || card.offset !== offset || card.totalLines !== totalLines || !isDeepStrictEqual(card.lines, lines)) return false

  const numbered: string[] = []
  for (const [index, candidate] of lines.entries()) {
    const row = object(candidate)
    if (!row || row.number !== index + 1 || typeof row.text !== 'string' || /[\n\0]|\.\.\. \(line truncated to \d+ chars\)$/u.test(row.text)) return false
    numbered.push(`${index + 1}: ${row.text}`)
  }
  const footer = `(End of file - total ${totalLines} lines)`
  return text === `<path>${path}</path>\n<type>file</type>\n<content>\n${numbered.length ? numbered.join('\n') + '\n\n' : ''}${footer}\n</content>`
}

function finishRead(state: LiveSession, step: Step, call: Call, event: SessionEvent<'tool/result'>): ReadObservation {
  const at = position(state, step, event.seq)
  const execution = call.execution
  if (execution?.exec.signal.aborted) return barrier(at, 'cancelled', call)
  if (event.data.message.isError || event.data.error || execution?.final?.isError) return barrier(at, 'failed', call)
  const { dispatched, final, observed } = execution ?? {}
  if (!execution || !observed || !dispatched || !final || dispatched.isError || final.isError || call.seq === undefined) return barrier(at, 'unverified', call)
  const args = readArguments(execution.exec.arguments)
  const { content } = event.data.message
  if (
    !args ||
    !isDeepStrictEqual(args, call.args) ||
    !isDeepStrictEqual(dispatched.value, final.value) ||
    !isDeepStrictEqual(dispatched.content, content) ||
    !isDeepStrictEqual(final.content, content) ||
    !isDeepStrictEqual(dispatched.meta, event.data.meta) ||
    !isDeepStrictEqual(final.meta, event.data.meta)
  ) {
    return barrier(at, 'unverified', call)
  }
  const block = content[0]
  if (content.length !== 1 || block?.type !== 'text' || !fullText(final.value, event.data.meta, block.text, args)) return barrier(at, 'incomplete', call)
  let end = 0
  for (let offset = 0; offset < block.text.length; end++) offset += block.text.codePointAt(offset)! > 0xffff ? 2 : 1
  return {
    ...at,
    kind: 'complete',
    callId: call.block.id,
    callSeq: call.seq,
    arguments: args,
    ...observed,
    writeEpoch: execution.writeEpoch,
    source: { session: state.key, span: { seq: event.seq, block: 0, start: 0, end } },
  }
}

/** Passive collector for the attested local read. Publish only at a closed tool group boundary. */
export function createReadObserver(bindingFor: (agent: Agent) => ReadBinding | undefined) {
  let sessions = new WeakMap<Session, LiveSession>()
  let executions = new WeakMap<object, Execution>()
  const writes = new Map<string, number>()
  let active = true

  function epoch(fileSystem: string): number {
    return writes.get(fileSystem) ?? 0
  }

  function bindingOf(agent: Agent): ReadBinding | undefined {
    try {
      return bindingFor(agent)
    } catch {
      return undefined
    }
  }

  function recordsFor(agent: Agent): readonly ReadObservation[] | undefined {
    const state = sessions.get(agent.session)
    if (active && state?.agent === agent && sameBinding(state.binding, bindingOf(agent))) return state.records
  }

  function liveExecution(exec: Readonly<ToolExecution>) {
    const { agent } = exec
    if (!active || !agent || exec.name !== 'read' || exec.parent || exec.rootCallId !== exec.callId || exec.host) return undefined
    const state = sessions.get(agent.session)
    const step = state?.step
    const call = step?.calls.get(exec.callId)
    if (!state || state.agent !== agent || !step || !call || call.block.name !== 'read' || call.seq === undefined || call.resultSeq !== undefined)
      return undefined
    if (!exec.toolStep || step.invalid || !sameBinding(step.binding, bindingOf(agent)) || exec.definition !== step.binding.readDefinition) return undefined
    return { step, call }
  }

  function close(state: LiveSession, step: Step, seq: number, reason?: BarrierReason): void {
    state.step = undefined
    if (step.firstRead === undefined) return
    const calls = [...step.calls.values()]
    const readCalls = calls.filter(({ block }) => block.name === 'read')
    if (reason || step.invalid || !step.replySeen || calls.some((call) => call.resultSeq === undefined)) {
      state.records.push(barrier(position(state, step, seq), reason ?? 'unclosed'))
      return
    }
    for (const call of readCalls.sort((a, b) => a.resultSeq! - b.resultSeq!)) {
      const observation = call.observation
      if (!observation) continue
      const blocked = call.execution?.exec.signal.aborted
        ? 'cancelled'
        : observation.kind === 'complete' && epoch(step.binding.fileSystem) !== observation.writeEpoch
          ? 'write'
          : undefined
      state.records.push(blocked ? barrier(position(state, step, observation.seq), blocked, call) : observation)
    }
  }

  return {
    /** Install innermost in the attested composition, next to the real tool body. */
    async observeDispatch(exec: Readonly<ToolExecution>, next: () => Promise<ToolExecutionResult>): Promise<ToolExecutionResult> {
      const slot = liveExecution(exec)
      let execution: Execution | undefined
      if (slot) {
        if (slot.call.execution) slot.step.invalid = true
        else {
          execution = { exec, writeEpoch: epoch(slot.step.binding.fileSystem) }
          slot.call.execution = execution
          executions.set(exec, execution)
        }
      }
      const result = await next()
      if (execution) execution.dispatched = result
      return result
    },

    /** Compatible with the fs/observed payload. An opaque actor is proven by object identity. */
    onFileObservation(target: FsTarget, observation: FsObservation, actor: object | undefined): void {
      if (!actor) return
      const execution = executions.get(actor)
      if (!execution || execution.dispatched || execution.exec.signal.aborted) return
      if (liveExecution(execution.exec)?.call.execution !== execution) return
      execution.observed =
        execution.observed !== undefined || observation.kind !== 'present' || !observation.version || !target.targetKey
          ? null
          : { targetKey: target.targetKey, version: observation.version }
    },

    /** Advance at a known mutation boundary in this filesystem realm, including other agents' writes. */
    invalidateFileSystem(fileSystem: string): void {
      if (active) writes.set(fileSystem, epoch(fileSystem) + 1)
    },

    onToolResult(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>): void {
      const slot = liveExecution(exec)
      const execution = slot?.call.execution
      if (!execution || execution.exec !== exec) return
      if (execution.final && execution.final !== result) slot.step.invalid = true
      else execution.final = result
    },

    onEvent(agent: Agent, session: Session, event: SessionEvent): void {
      if (!active || agent.session !== session) return
      const binding = bindingOf(agent)
      let state = sessions.get(session)
      if (state && state.agent !== agent) return
      if (!binding) {
        sessions.delete(session)
        return
      }
      const key = sessionKeyFromHeader(session.header, session.inheritedEventCount)
      if (state && !sameSessionKey(state.key, key)) return
      if (!state) {
        if (event.type !== 'step/start') return
        state = { agent, key, binding, records: [], usedReadIds: new Set(), cursor: -1, latestStep: event.data }
        sessions.set(session, state)
      }
      if (event.seq <= state.cursor) return
      state.cursor = event.seq
      const { step } = state
      if (!sameBinding(state.binding, binding)) {
        state.records.length = 0
        state.step = undefined
        state.binding = binding
        state.records.push(barrier(position(state, state.latestStep, event.seq), 'scope-changed'))
      }
      if (event.type === 'step/start') {
        if (state.step) close(state, state.step, event.seq, 'unclosed')
        state.latestStep = event.data
        state.step = { ...event.data, binding, calls: new Map(), replySeen: false, invalid: false }
        return
      }
      if (event.type === 'turn/end') {
        const reason = event.data.reason.kind
        const failure = reason === 'aborted' ? 'cancelled' : reason === 'error' || reason === 'blocked' ? 'failed' : undefined
        if (step && state.step === step && event.data.turn === step.turn && step.firstRead) close(state, step, event.seq, failure ?? 'unclosed')
        else if (failure) state.records.push(barrier(position(state, { turn: event.data.turn, step: state.latestStep.step }, event.seq), failure))
        return
      }
      if (!step || state.step !== step || !('turn' in event.data) || event.data.turn !== step.turn || !('step' in event.data) || event.data.step !== step.step)
        return
      switch (event.type) {
        case 'assistant/message':
          if (step.replySeen || event.data.interrupted) step.invalid = true
          step.replySeen = true
          for (const block of event.data.message.content) {
            if (block.type !== 'tool-call') continue
            if (step.calls.has(block.id)) step.invalid = true
            if (block.name === 'read') {
              step.firstRead ??= block.id
              if (state.usedReadIds.has(block.id)) step.invalid = true
              state.usedReadIds.add(block.id)
            }
            step.calls.set(block.id, { block, args: loggedArguments(block) })
          }
          break
        case 'tool/call': {
          const call = step.calls.get(event.data.callId)
          if (!call || call.seq !== undefined || call.block.name !== event.data.name || call.block.arguments !== event.data.arguments) step.invalid = true
          else call.seq = event.seq
          if (event.data.name === 'read') step.firstRead ??= event.data.callId
          break
        }
        case 'tool/result': {
          if (event.surfaceOp !== 'append') break
          const call = step.calls.get(event.data.message.source.callId)
          if (!call || call.seq === undefined || call.resultSeq !== undefined || event.sourceEventSeqs?.length !== 1 || event.sourceEventSeqs[0] !== call.seq) {
            step.invalid = true
            break
          }
          call.resultSeq = event.seq
          if (call.block.name === 'read') call.observation = finishRead(state, step, call, event)
          if (call.execution) {
            executions.delete(call.execution.exec)
            call.execution.dispatched = undefined
            call.execution.final = undefined
          }
          break
        }
        case 'step/end':
          close(state, step, event.seq)
          break
      }
    },

    read(agent: Agent): readonly ReadObservation[] {
      return recordsFor(agent)?.slice() ?? []
    },

    latest(agent: Agent): ReadObservation | undefined {
      return recordsFor(agent)?.at(-1)
    },

    currentWriteEpoch(agent: Agent): number | undefined {
      const binding = active ? bindingOf(agent) : undefined
      return binding && epoch(binding.fileSystem)
    },

    release(session: Session): void {
      sessions.delete(session)
    },

    dispose(): void {
      active = false
      sessions = new WeakMap()
      executions = new WeakMap()
      writes.clear()
    },
  }
}
