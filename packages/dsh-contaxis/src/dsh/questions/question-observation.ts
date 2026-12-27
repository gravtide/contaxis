import { Context, symbols, type FiberState } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { Domain, DomainFacility } from '@deepseek-ai/dsh-storage-domain'
import type { ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { Config as OfficialQuestionConfig } from '@deepseek-ai/dsh-tool-ask-user'
import type {} from '@deepseek-ai/dsh-user-questions'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { QuestionEvidence } from '../../session/decisions'
import { sessionKeyFromHeader } from '../../session/session-log'
import { json, lateQuestionKind, questionToolName, readLateResult, readQuestions, readResult, type RawAnswers } from './question-data'
import { createQuestionJournal, type QuestionPair } from './question-journal'
import type { QuestionOwner } from './question-service'
import { readRecallEvent } from '../../recovery/recall'

const activeFiber: FiberState = 2
const schema = z.strictObject({ resultSeq: z.int().nonnegative(), digest: z.string().regex(/^[0-9a-f]{64}$/u) })
type Seal = z.infer<typeof schema>
const specification = { name: 'contaxis_question_observations', version: 1, layout: 'per-record', tables: { calls: { valueSchema: schema } } } as const
type QuestionDomain = Domain<typeof specification>

type ToolResult = SessionEvent<'tool/result'>
type Reply = SessionEvent<'user/message'>

interface ObservedTool {
  readonly exec: Readonly<ToolExecution>
  readonly owner: QuestionOwner
  readonly timed: boolean
  readonly questions: NonNullable<ReturnType<typeof readQuestions>>
  requests: number
  answers?: RawAnswers
  output?: Readonly<ToolExecutionResult>
}

function original<T extends object>(object: T | undefined): T | undefined {
  return (object as (T & { [symbols.original]?: T }) | undefined)?.[symbols.original] ?? object
}

function blockText(content: readonly ContentBlock[]): string | undefined {
  if (content.length === 1 && content[0].type === 'text') return content[0].text
}

function digest(input: unknown): string {
  const value = JSON.stringify(input, (_key, item: unknown) => {
    if (item && typeof item === 'object' && !Array.isArray(item))
      return Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    return item
  })
  return createHash('sha256').update(value, 'utf16le').digest('hex')
}

function ownerKey(session: Session, callSeq: number): string {
  return digest([sessionKeyFromHeader(session.header, session.inheritedEventCount), callSeq])
}

function makeSeal(session: Session, pair: QuestionPair): Seal {
  return { resultSeq: pair.result.seq, digest: digest([sessionKeyFromHeader(session.header, session.inheritedEventCount), pair]) }
}

function callEvidence(pair: QuestionPair, isTimed: (tool: NonNullable<QuestionPair['header']['data']['header']['tools']>[number]) => boolean) {
  const { call, result, header } = pair
  if (result.data.error || result.data.message.isError || call.data.name !== questionToolName) return undefined
  const text = blockText(result.data.message.content)
  const declared = header.data.header.tools?.filter((tool) => tool.name === questionToolName)
  if (text === undefined || declared?.length !== 1) return undefined
  return readResult({ callSeq: call.seq, callId: call.data.callId, resultSeq: result.seq, arguments: call.data.arguments }, text, isTimed(declared[0]))
}

/** One journal and one durable witness domain owner per Host, across all retained presets. */
export async function createQuestionObservation(ctx: Context, owner: (session: Session) => QuestionOwner | undefined) {
  const [official, questions, scopes] = await Promise.all([
    import('@deepseek-ai/dsh-tool-ask-user'),
    import('@deepseek-ai/dsh-user-questions'),
    import('@deepseek-ai/dsh-scope'),
  ])
  const current = new AsyncLocalStorage<ObservedTool>()
  const executions = new WeakMap<Readonly<ToolExecution>, ObservedTool>()
  const journals = new WeakMap<Session, ReturnType<typeof createQuestionJournal>>()
  const results = new WeakMap<Session, Map<ToolCallId, ObservedTool>>()
  const writes = new WeakMap<Session, Promise<void>>()
  const sealing = new Set<Promise<void>>()
  let mounted = true
  let open: { readonly facility: DomainFacility; readonly handle: Promise<QuestionDomain | undefined> } | undefined

  function journal(session: Session) {
    let value = journals.get(session)
    if (!value) journals.set(session, (value = createQuestionJournal(session)))
    return value
  }

  function authorized(agent: Agent): boolean {
    const rootService = original(ctx[Context.root].get('userQuestions'))
    return rootService instanceof questions.UserQuestionService && original(agent.ctx.get('userQuestions')) === rootService
  }

  function mode(exec: Readonly<ToolExecution>, subject: QuestionOwner): boolean | undefined {
    const { agent, preset } = subject
    const definition = exec.definition
    if (
      exec.parent ||
      exec.callId !== exec.rootCallId ||
      !definition ||
      exec.toolStep?.agent !== agent ||
      !exec.toolStep.declares(definition) ||
      !authorized(agent)
    )
      return undefined
    const tools = original(preset.get('tools'))
    const agentTools = original(agent.ctx.get('tools'))
    const agentScope = scopes.scopeOf(agent.ctx)
    const presetScope = scopes.scopeOf(preset)
    if (
      !tools ||
      agentTools !== tools ||
      !agentScope ||
      !presetScope ||
      scopes.scopeParentOf(agentScope) !== presetScope ||
      tools.get(questionToolName, agentScope) !== definition
    )
      return undefined
    const plugin = ctx.registry.get(official)
    for (const fiber of plugin?.fibers ?? []) {
      if (
        fiber.uid === null ||
        fiber.state !== activeFiber ||
        fiber.committed?.tools?.value !== tools ||
        fiber.committed?.userQuestions?.value !== original(ctx[Context.root].get('userQuestions'))
      )
        continue
      const provider = scopes.scopeOf(fiber.ctx)
      if ((provider === undefined || provider === presetScope) && tools.get(questionToolName, provider) === definition) {
        return (fiber.effectiveConfig as OfficialQuestionConfig | undefined)?.mode === 'timed'
      }
    }
  }

  async function domain(): Promise<QuestionDomain | undefined> {
    const facility = original(ctx.get('storageDomain'))
    if (!mounted || !facility) return undefined
    if (open?.facility === facility) return open.handle
    const old = open
    const handle = (async () => {
      await (await old?.handle)?.close()
      const { defineDomain, domainTable } = await import('@deepseek-ai/dsh-storage-domain')
      if (!mounted) return undefined
      return facility.open(defineDomain({ ...specification, tables: { calls: domainTable(schema) } }))
    })().catch(() => undefined)
    open = { facility, handle }
    const result = await handle
    if (!result && open?.handle === handle) open = undefined
    return result
  }

  const disposers = [
    ctx.on(
      'tools/execute',
      async (exec, next) => {
        const agent = exec.agent
        if (!agent || exec.name !== questionToolName || exec.signal.aborted) return next()
        const subject = owner(agent.session)
        if (subject?.agent !== agent) return next()
        let observed: ObservedTool | undefined
        try {
          const timed = mode(exec, subject)
          const items = readQuestions(exec.arguments)
          if (timed !== undefined && items) {
            observed = { exec, owner: subject, timed, questions: items, requests: 0 }
            executions.set(exec, observed)
          }
        } catch {
          // A missing registration witness leaves this tool unchanged.
        }
        if (!observed) return next()
        const output = await current.run(observed, next)
        observed.output = output
        return output
      },
      { prepend: true }
    ),
    ctx.on(
      'user-questions/request',
      async (request, next) => {
        const observed = current.getStore()
        const valid =
          observed &&
          request.agent === observed.exec.agent &&
          (!request.wait || request.wait.callId === observed.exec.callId) &&
          isDeepStrictEqual(request.questions, observed.questions)
        if (valid) observed.requests++
        const answer = await next()
        if (valid && !request.signal?.aborted) observed.answers = structuredClone(answer.answers)
        return answer
      },
      { prepend: true }
    ),
    ctx.on('tools/result', (exec, result) => {
      const observed = executions.get(exec)
      executions.delete(exec)
      const agent = exec.agent
      if (
        !agent ||
        !observed ||
        observed.requests !== 1 ||
        exec.signal.aborted ||
        result.isError ||
        !observed.output ||
        observed.output.isError ||
        mode(exec, observed.owner) !== observed.timed ||
        owner(agent.session)?.preset !== observed.owner.preset ||
        !isDeepStrictEqual(observed.output, result)
      )
        return undefined
      const pending = results.get(agent.session) ?? new Map()
      if (!pending.has(exec.callId)) pending.set(exec.callId, observed)
      else pending.delete(exec.callId)
      results.set(agent.session, pending)
      return undefined
    }),
    ctx.on('session/event', (session, event) => {
      if (event.type !== 'step/end') return
      const group = results.get(session)
      if (!group?.size) return
      results.delete(session)
      const observed = [...group.values()].filter((entry) => !entry.exec.signal.aborted)
      if (!observed.length) return
      const prior = writes.get(session)
      const work = (prior ?? Promise.resolve()).then(() => sealClosed(session, event.seq, observed)).catch(() => {})
      writes.set(session, work)
      sealing.add(work)
      void work.then(() => {
        sealing.delete(work)
        if (writes.get(session) === work) writes.delete(session)
      })
    }),
  ]

  async function sealClosed(session: Session, closeSeq: number, observed: readonly ObservedTool[]) {
    const currentJournal = journal(session)
    if (!(await currentJournal.throughCurrent())) return
    for (const entry of observed) {
      const pair = currentJournal.pair(entry.exec.callId)
      if (
        !pair ||
        pair.closed.seq !== closeSeq ||
        !isDeepStrictEqual(json(pair.call.data.arguments), entry.exec.arguments) ||
        !isDeepStrictEqual(pair.result.data.message.content, entry.output?.content) ||
        owner(session)?.preset !== entry.owner.preset
      )
        continue
      const declaration = pair.header.data.header.tools?.find((tool) => tool.name === questionToolName)
      if (!declaration || questions.isTimedAskUserQuestionSchema(declaration) !== entry.timed) continue
      const evidence = callEvidence(pair, questions.isTimedAskUserQuestionSchema)
      if (!evidence || evidence.form === 'late') continue
      const text = blockText(pair.result.data.message.content)
      const output = typeof text === 'string' ? json(text) : undefined
      if (evidence.form === 'immediate' && (!entry.answers || !isDeepStrictEqual(output, { answers: entry.answers }))) continue
      const persistence = ctx.get('sessionPersistence')
      const sessions = ctx.get('sessions')
      if (
        !mounted ||
        !persistence ||
        !sessions ||
        !(await sessions.flush(session)) ||
        owner(session)?.preset !== entry.owner.preset ||
        ctx.get('sessionPersistence')?.identity !== persistence.identity
      )
        continue
      const handle = await persistence.open(session.id, 'read')
      const seal = makeSeal(session, pair)
      try {
        if (ownerKey(session, pair.call.seq) !== digest([sessionKeyFromHeader(handle.header, handle.inheritedEventCount), pair.call.seq])) continue
        let match = true
        for (const event of Object.values(pair)) {
          const read = await handle.read(event.seq, 1)
          if (read.events.length !== 1 || digest(read.events[0]) !== digest(event)) {
            match = false
            break
          }
        }
        if (!match) continue
      } finally {
        await handle.close()
      }
      const table = (await domain())?.table('calls')
      if (!table || owner(session)?.preset !== entry.owner.preset) continue
      const key = ownerKey(session, pair.call.seq)
      const existing = table.get(key)
      if (existing === undefined) await table.put(key, seal)
      if (!isDeepStrictEqual(table.get(key), seal)) continue
    }
  }

  async function verifiedCall(session: Session, callId: string, signal?: AbortSignal) {
    if (signal?.aborted || !owner(session)) return undefined
    await writes.get(session)
    const where = journal(session)
    if (!(await where.throughCurrent(signal))) return undefined
    const pair = where.pair(callId)
    if (!pair) return undefined
    const seal = (await domain())?.table('calls').get(ownerKey(session, pair.call.seq))
    if (!seal || !isDeepStrictEqual(seal, makeSeal(session, pair)) || !(await where.throughCurrent(signal)) || where.pair(callId) !== pair || !owner(session))
      return undefined
    const evidence = callEvidence(pair, questions.isTimedAskUserQuestionSchema)
    if (evidence) return { pair, evidence, where }
  }

  return {
    async result(session: Session, event: ToolResult, signal?: AbortSignal): Promise<QuestionEvidence | undefined> {
      const verified = await verifiedCall(session, event.data.message.toolCallId, signal)
      if (verified?.pair.result.seq === event.seq && isDeepStrictEqual(verified.pair.result, event)) return verified.evidence
    },
    async late(session: Session, event: Reply, signal?: AbortSignal): Promise<QuestionEvidence | undefined> {
      const source = event.data.source
      if (source.kind !== lateQuestionKind || event.surfaceOp !== 'append') return undefined
      const verified = await verifiedCall(session, source.callId, signal)
      if (verified?.evidence.form !== 'pending' || verified.where.lateSeq(source.callId) !== event.seq) return undefined
      const text = blockText(event.data.content)
      const row = await readRecallEvent(session, event.seq)
      if (text === undefined || !isDeepStrictEqual(row, event)) return undefined
      const late = readLateResult(verified.evidence, source.callId, text)
      const subject = owner(session)
      if (!late || !subject || !authorized(subject.agent)) return undefined
      if (
        !(await verified.where.throughCurrent(signal)) ||
        verified.where.pair(source.callId) !== verified.pair ||
        verified.where.lateSeq(source.callId) !== event.seq ||
        owner(session)?.preset !== subject.preset
      )
        return undefined
      const projection = ctx.sessionProjections.getProjections(session, ['userQuestions'])
      const state = projection.values.userQuestions
      const settled = state?.settled.filter((entry) => entry.callId === source.callId)
      if (
        !signal?.aborted &&
        projection.asOfSeq === session.seq - 1 &&
        projection.meta.userQuestions?.error === false &&
        !state?.active.some((entry) => entry.callId === source.callId) &&
        settled?.length === 1 &&
        isDeepStrictEqual(settled[0].answers, late.answers)
      )
        return late.evidence
    },
    async dispose() {
      mounted = false
      for (const dispose of disposers) dispose()
      await Promise.allSettled(sealing)
      const handle = await open?.handle
      await handle?.close()
    },
  }
}
