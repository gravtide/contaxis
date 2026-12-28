import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createToolResultMessage, type TextBlock, type ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { isDeepStrictEqual } from 'node:util'
import type { HandoffSource } from '../../compaction/handoff'
import { isTokenCount } from '../../context/budget'
import { historySpan, historyToolName, historyTransfer, type HistoryTransfer } from '../../recovery/evidence'
import { formatRecallSpan, readOriginalCall, readRecallEvent } from '../../recovery/recall'
import { sessionKeyFromHeader } from '../../session/session-log'
import { mergeSourceSpans, sameSessionKey, subtractSourceSpans, type ScopedSourceSpan, type SourceSpan } from '../../session/sources'
import { measureCapacityBudget } from '../capacity/capacity-budget'
import { readCheckpointEvidence } from '../engine/evidence'
import { inspectCheckpointMemory } from '../local/memory-inspect'

const maximumCodePoints = 1024
const maximumResultTokens = 512
const continuationMarginTokens = 96
const callLookback = 256
const inspectionLimit = 12

export interface HistoryLocation {
  readonly checkpointSeq: number
  /** Original tool block, or the requested slice when locating one command. */
  readonly span: SourceSpan
  readonly missing: readonly SourceSpan[]
  readonly presented: readonly SourceSpan[]
}

/** Human-facing locators for a command whose original tool position has left the view. */
export function formatHistoryRecall({ checkpointSeq, span, missing, presented }: HistoryLocation): string {
  const [next] = missing
  const sentences = [
    next
      ? `Checkpoint #${checkpointSeq} verifies ${formatRecallSpan(span)}.`
      : `Already visible ${formatRecallSpan(span)} in tool evidence linked to checkpoint #${checkpointSeq}.`,
  ]
  if (presented.length) sentences.push(`Presentation confirmed for ${presented.map(formatRecallSpan).join(', ')}.`)

  // Only the visible part of the requested range can lack a presentation receipt.
  const unconfirmed: SourceSpan[] = []
  let cursor = span.start
  for (const range of [...missing, ...presented].sort((left, right) => left.start - right.start)) {
    if (cursor < range.start) unconfirmed.push({ ...span, start: cursor, end: range.start })
    cursor = Math.max(cursor, range.end)
  }
  if (cursor < span.end) unconfirmed.push({ ...span, start: cursor })
  if (unconfirmed.length) sentences.push(`Presentation unconfirmed for visible ranges ${unconfirmed.map(formatRecallSpan).join(', ')}.`)
  if (next) {
    sentences.push(
      `Missing from the current tool evidence: ${missing.map(formatRecallSpan).join(', ')}.`,
      `The model can retrieve the next gap with ${historyToolName}(${JSON.stringify(next)}).`
    )
  }
  return sentences.join(' ')
}

interface HistoryCandidate {
  readonly checkpointSeq: number
  readonly source: HandoffSource
  readonly sourceTool: ToolDefinition
  readonly time: number
}

type HistoryValue = {
  readonly notice: string
  readonly text: string
  readonly provenance: string
}

type View = ReturnType<Context['contaxisHost']['read']>

function evidenceNotice(transfer: HistoryTransfer, time: number, source: HandoffSource): string {
  const next = transfer.next ? ` Next missing range: ${formatRecallSpan(transfer.next)}.` : ''
  return `Historical tool evidence from ${JSON.stringify(source.toolName)} at ${new Date(time).toISOString()} (turn ${source.turn}), ${formatRecallSpan(transfer.returned)}, checkpoint #${transfer.checkpointSeq}.${next}\n`
}

function renderEvidence({ notice, text }: HistoryValue): TextBlock[] {
  return text
    ? [
        { type: 'text', text: notice },
        { type: 'text', text },
      ]
    : [{ type: 'text', text: notice }]
}

function parseTransfer(value: string): HistoryTransfer | undefined {
  try {
    return historyTransfer.safeParse(JSON.parse(value)).data
  } catch {
    return undefined
  }
}

async function originalFor(agent: Agent, checkpointSeq: number, source: HandoffSource): Promise<HistoryCandidate | undefined> {
  if (source.role !== 'tool' || !source.toolName || source.toolName === historyToolName || source.isError !== false) return undefined
  const { session } = agent
  const event = await readRecallEvent(session, source.seq)
  if (event?.type !== 'tool/result' || event.surfaceOp !== 'append' || event.seq < session.inheritedEventCount) return undefined
  const block = event.data.message.content[source.block]
  if (event.data.message.isError !== false || block?.type !== 'text' || block.text !== source.text) return undefined
  const sourceTool = agent.ctx.get('tools')?.get(source.toolName, agent)
  if (sourceTool && Number.isFinite(new Date(event.time).valueOf())) return { checkpointSeq, source, sourceTool, time: event.time }
}

/** Match one real model call in the open step, outside nested or direct API dispatch. */
async function modelCall(session: Session, callId: ToolCallId, end = session.seq): Promise<SessionEvent<'tool/call'> | undefined> {
  const start = Math.max(session.inheritedEventCount, end - callLookback)
  let events: readonly SessionEvent[]
  try {
    events = await session.readEvents(SessionLogOffset(start), end)
  } catch {
    return undefined
  }
  if (events.length !== end - start) return undefined
  let call: SessionEvent<'tool/call'> | undefined
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event.seq !== start + index) return undefined
    if (
      event.type === 'step/end' ||
      event.type === 'step/start' ||
      event.type === 'turn/end' ||
      (event.type === 'tool/result' && event.data.message.toolCallId === callId)
    ) {
      return undefined
    }
    if (event.type === 'tool/call' && event.data.callId === callId) {
      if (call || event.data.name !== historyToolName) return undefined
      call = event
    }
    if (event.type === 'assistant/message') {
      if (
        call &&
        event.data.turn === call.data.turn &&
        event.data.step === call.data.step &&
        event.data.message.content.some(
          (block) => block.type === 'tool-call' && block.id === callId && block.name === historyToolName && block.arguments === call?.data.arguments
        )
      )
        return call
      return undefined
    }
  }
}

function matchesRequest(span: SourceSpan, requested: SourceSpan): boolean {
  return span.seq === requested.seq && span.block === requested.block && span.start >= requested.start && span.end <= requested.end
}

function callRange(rawArguments: string): SourceSpan | undefined {
  try {
    return historySpan.safeParse(JSON.parse(rawArguments)).data
  } catch {
    return undefined
  }
}

async function visibleTransfers(agent: Agent, view: View, candidate: HistoryCandidate, signal: AbortSignal) {
  const { session } = agent
  const sessionKey = sessionKeyFromHeader(session.header, session.inheritedEventCount)
  const { source, time } = candidate
  const points = Array.from(source.text)
  const visible: ScopedSourceSpan[] = []
  const presented: ScopedSourceSpan[] = []
  for (const node of view.snapshot?.visible ?? []) {
    signal.throwIfAborted()
    if (node.role !== 'tool' || node.replaced.length > 0 || node.seq <= source.seq) continue
    const event = await readRecallEvent(session, node.seq)
    if (event?.type !== 'tool/result' || event.surfaceOp !== 'append' || event.data.message.isError !== false) continue
    const { message } = event.data
    if (message.role !== 'tool' || message.source.kind !== 'tool' || message.source.callId !== message.toolCallId) continue
    const transfer = historyTransfer.safeParse(event.data.meta).data
    if (
      !transfer ||
      !sameSessionKey(sessionKey, transfer.session) ||
      transfer.checkpointSeq <= source.seq ||
      transfer.checkpointSeq >= event.seq ||
      transfer.returned.seq !== source.seq ||
      transfer.returned.block !== source.block ||
      transfer.returned.end > points.length ||
      session.deriveEventMessage(event) !== event.data.message
    )
      continue
    const call = await readOriginalCall(session, event.seq, event.sourceEventSeqs, message.toolCallId)
    if (call?.data.name !== historyToolName || call.data.turn !== event.data.turn || call.data.step !== event.data.step) continue
    if ((await modelCall(session, message.toolCallId, SessionLogOffset(call.seq + 1)))?.seq !== call.seq) continue
    const requested = callRange(call.data.arguments)
    if (!requested || !matchesRequest(transfer.returned, requested) || (transfer.next && !matchesRequest(transfer.next, requested))) continue
    const exact = renderEvidence({
      notice: evidenceNotice(transfer, time, source),
      text: points.slice(transfer.returned.start, transfer.returned.end).join(''),
      provenance: '',
    })
    if (!isDeepStrictEqual(exact, event.data.message.content)) continue
    const verified = { session: sessionKey, span: transfer.returned }
    visible.push(verified)
    if (view.presented.has(event.seq)) presented.push(verified)
  }
  return { visible, presented }
}

const historyToolAvailability = new WeakMap<ToolDefinition, (agent: Agent) => boolean>()

/** Resolve a live Contaxis-owned definition using the same authorization as tool execution. */
export function availableHistoryTool(agent: Agent): ToolDefinition | undefined {
  try {
    const tool = agent.ctx.get('tools')?.get(historyToolName, agent)
    if (tool && historyToolAvailability.get(tool)?.(agent)) return tool
  } catch {
    // A missing or ambiguous tool scope cannot authorize historical retrieval.
  }
}

/** Install in the managed preset scope. Its read-only helpers never return a tool body. */
export function registerHistoryTool(ctx: Context, canManage: (agent: Agent) => boolean) {
  const registry = ctx.get('tools')
  if (!registry) return undefined
  const viewFor = (agent: Agent) => ctx.get('contaxisHost')?.readProjected(agent.session)
  const pendingOutput = new WeakMap<Agent, { callId: ToolCallId; allowed: () => boolean }>()
  const available = (agent: Agent) =>
    ctx.get('agents')?.get(agent.id) === agent && canManage(agent) && agent.ctx.get('tools')?.get(historyToolName, agent) === tool
  const stable = (agent: Agent, generation: number, signal: AbortSignal) =>
    !signal.aborted && available(agent) && agent.session.surface.contentGeneration === generation
  const canReadSource = (agent: Agent, candidate: HistoryCandidate) => agent.ctx.get('tools')?.get(candidate.sourceTool.name, agent) === candidate.sourceTool

  async function candidates(
    agent: Agent,
    view: View,
    signal: AbortSignal,
    span?: SourceSpan,
    visitCheckpoint?: (seq: number, sources: readonly HandoffSource[]) => void
  ): Promise<HistoryCandidate[]> {
    const found: HistoryCandidate[] = []
    const seen = new Set<string>()
    const visible = view.snapshot?.visible ?? []
    for (const node of [...visible].reverse()) {
      signal.throwIfAborted()
      if (node.role !== 'user' || node.replaced.length === 0 || (span && node.seq <= span.seq)) continue
      const sources = await readCheckpointEvidence(agent.session, node.seq, signal, span)
      if (!sources) continue
      visitCheckpoint?.(node.seq, sources)
      for (const source of sources) {
        if (span && (source.seq !== span.seq || source.block !== span.block)) continue
        const key = `${source.seq}/${source.block}`
        if (seen.has(key)) continue
        const candidate = await originalFor(agent, node.seq, source)
        if (!candidate) continue
        found.push(candidate)
        seen.add(key)
        if (span || found.length >= inspectionLimit) return found
      }
    }
    return found
  }

  const tool: ToolDefinition = {
    name: historyToolName,
    host: 'independent',
    description:
      'Read an original historical tool result referenced by a Contaxis checkpoint in this conversation. Supply its event, block, and half-open Unicode code point range. Results may specify the next missing range.',
    parameters: {
      type: 'object',
      properties: {
        seq: { type: 'integer', minimum: 0, description: 'Original tool result event number' },
        block: { type: 'integer', minimum: 0, description: 'Zero-based original text block' },
        start: { type: 'integer', minimum: 0, description: 'Inclusive Unicode code point offset' },
        end: { type: 'integer', minimum: 1, description: 'Exclusive Unicode code point offset' },
      },
      required: ['seq', 'block', 'start', 'end'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: { notice: { type: 'string' }, text: { type: 'string' }, provenance: { type: 'string' } },
        required: ['notice', 'text', 'provenance'],
        additionalProperties: false,
      },
      render: (_args, value) => renderEvidence(value as HistoryValue),
      presentationMeta: (_args, value) => parseTransfer((value as HistoryValue).provenance) ?? null,
    },
    finalizeContent(exec, result) {
      if (!exec.agent) return
      const output = pendingOutput.get(exec.agent)
      if (output?.callId !== exec.callId) return
      pendingOutput.delete(exec.agent)
      if (result.isError) return
      try {
        if (output.allowed()) return
      } catch {
        // An inaccessible registry cannot authorize publication.
      }
      return [{ type: 'text', text: 'Historical evidence was withheld because the source scope changed.' }]
    },
    async execute(args, exec): Promise<HistoryValue> {
      const span = historySpan.safeParse(args).data
      if (!span) throw new Error('Use seq, block, start and end for one nonempty historical tool-text range.')
      const { agent, signal } = exec
      if (
        !agent ||
        exec.parent ||
        exec.rootCallId !== exec.callId ||
        exec.definition !== tool ||
        exec.toolStep?.agent !== agent ||
        !exec.toolStep.declares(tool) ||
        !available(agent)
      )
        throw new Error('Historical evidence is unavailable for this tool call.')
      const { session } = agent
      const call = await modelCall(session, exec.callId)
      if (!call || !isDeepStrictEqual(callRange(call.data.arguments), span)) throw new Error('Historical evidence requires a matching model tool call.')
      const generation = session.surface.contentGeneration
      const view = viewFor(agent)
      if (!view?.snapshot || view.snapshot.uncertain) throw new Error('The historical source view could not be verified.')
      const [candidate] = await candidates(agent, view, signal, span)
      if (!candidate || !exec.toolStep.declares(candidate.sourceTool)) {
        throw new Error(`Unavailable ${formatRecallSpan(span)} in the authorized checkpoints of this session.`)
      }
      const points = Array.from(candidate.source.text)
      if (span.end > points.length) throw new Error(`Unavailable ${formatRecallSpan(span)}. The original block has ${points.length} code points.`)
      const key = sessionKeyFromHeader(session.header, session.inheritedEventCount)
      const { visible } = await visibleTransfers(agent, view, candidate, signal)
      const gaps = subtractSourceSpans({ session: key, span }, visible)
      const stillAuthorized = () => stable(agent, generation, signal) && canReadSource(agent, candidate)
      if (!stillAuthorized()) throw new Error('The historical source scope changed. Retry through the current agent.')
      if (!gaps?.length) return { notice: `Already visible ${formatRecallSpan(span)} in tool evidence.`, text: '', provenance: '' }

      const budget = await measureCapacityBudget({
        agent,
        signal,
        admitted: [],
        target: session.requestHeader()?.config,
        phase: 'request-error',
        marginTokens: continuationMarginTokens,
      })
      const meter = agent.ctx.get('tokenMeter')
      if (!stillAuthorized() || !budget || !meter || budget.measurement.logRevision !== session.seq) {
        throw new Error('The historical result budget could not be verified for the current model.')
      }
      const allowance = Math.min(maximumResultTokens, budget.B - budget.U)
      const [gap, following] = gaps
      let lo = gap.start + 1
      let hi = Math.min(gap.end, gap.start + maximumCodePoints)
      let selected: HistoryValue | undefined
      while (lo <= hi) {
        const end = Math.floor((lo + hi) / 2)
        const transfer: HistoryTransfer = {
          kind: historyToolName,
          version: 1,
          session: key,
          checkpointSeq: candidate.checkpointSeq,
          returned: { ...gap, end },
          next: end < gap.end ? { ...gap, start: end } : (following ?? null),
        }
        const value = {
          notice: evidenceNotice(transfer, candidate.time, candidate.source),
          text: points.slice(gap.start, end).join(''),
          provenance: JSON.stringify(transfer),
        }
        const tokens = meter.estimateMessage(createToolResultMessage({ callId: exec.callId, content: renderEvidence(value), isError: false }))
        if (isTokenCount(tokens) && tokens <= allowance) {
          selected = value
          lo = end + 1
        } else hi = end - 1
      }
      if (!selected) throw new Error(`Insufficient model input budget for ${formatRecallSpan(gap)}. Continue after freeing context.`)
      pendingOutput.set(agent, { callId: exec.callId, allowed: stillAuthorized })
      return selected
    },
  }
  registry.register(tool)
  historyToolAvailability.set(tool, available)
  ctx.effect(() => () => {
    historyToolAvailability.delete(tool)
  })

  async function locations(
    agent: Agent,
    signal: AbortSignal,
    span?: SourceSpan,
    visitCheckpoint?: (seq: number, sources: readonly HandoffSource[]) => void
  ): Promise<HistoryLocation[]> {
    try {
      if (signal.aborted || !available(agent)) return []
      const { session } = agent
      const generation = session.surface.contentGeneration
      const view = viewFor(agent)
      if (!view?.snapshot || view.snapshot.uncertain) return []
      const sessionKey = view.snapshot.key
      const rows: { candidate: HistoryCandidate; location: HistoryLocation }[] = []
      for (const candidate of await candidates(agent, view, signal, span, visitCheckpoint)) {
        const { source, checkpointSeq } = candidate
        const end = Array.from(source.text).length
        if (span && span.end > end) return []
        const target = span ?? { seq: source.seq, block: source.block, start: 0, end }
        const { visible, presented } = await visibleTransfers(agent, view, candidate, signal)
        const missing = subtractSourceSpans({ session: sessionKey, span: target }, visible)
        if (!missing) continue
        const delivered = mergeSourceSpans(sessionKey, presented).flatMap((part) => {
          const start = Math.max(part.start, target.start)
          const end = Math.min(part.end, target.end)
          return start < end ? [{ ...part, start, end }] : []
        })
        rows.push({ candidate, location: { checkpointSeq, span: target, missing, presented: delivered } })
      }
      return stable(agent, generation, signal) ? rows.flatMap(({ candidate, location }) => (canReadSource(agent, candidate) ? [location] : [])) : []
    } catch {
      return []
    }
  }

  return {
    inspect: (agent: Agent, signal = new AbortController().signal) => locations(agent, signal),
    async inspectWithMemory(agent: Agent, limit: number, signal = new AbortController().signal) {
      const { session } = agent
      const generation = session.surface.contentGeneration
      const key = sessionKeyFromHeader(session.header, session.inheritedEventCount)
      let memory: string[] | undefined
      const rows = await locations(agent, signal, undefined, (seq, sources) => {
        if (limit > 0 && memory === undefined && stable(agent, generation, signal)) memory = inspectCheckpointMemory(key, seq, sources, limit)
      })
      return { locations: rows, memory: memory && stable(agent, generation, signal) ? memory : [] }
    },
    async locate(agent: Agent, span: SourceSpan, signal = new AbortController().signal) {
      if (!historySpan.safeParse(span).success) return undefined
      return (await locations(agent, signal, span))[0]
    },
  }
}
