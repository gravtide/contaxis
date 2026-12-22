import { symbols, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import { SessionLogOffset, type SessionEvent } from '@deepseek-ai/dsh-session'
import { isDeepStrictEqual } from 'node:util'
import { isTokenCount } from '../../context/budget'
import { estimatePageSavings, planResultPages, type ResultPage } from '../../context/paging'
import { readRecallEvent } from '../../recovery/recall'
import type { RequestKey } from '../../session/requests'
import { sessionKeyFromHeader } from '../../session/session-log'
import { sameSessionKey, type SourceSpan } from '../../session/sources'
import { capacityHeader, resolveCapacityRoute, sameRoute, type CapacityBudget } from './capacity-budget'
import { localManagementAccess } from '../ownership'
import { loadReadIdentity } from '../local/read-identity'
import { createReadObserver, type CompleteRead } from '../local/read-observation'
import { matchesToolReplacementPrice, readToolReplacement, replaceToolResults } from '../local/tool-replacement'

type ToolResult = SessionEvent<'tool/result'>

export interface PageFirstResultsInput extends RequestKey {
  readonly agent: Agent
  readonly signal: AbortSignal
  /** Latest pre-step capacity snapshot, after any adopted old-history changes. */
  readonly budget: CapacityBudget
  readonly oldHistoryExhausted: true
  /** Recheck the caller's retained preset and current request/protection cut. */
  readonly canCommit: () => boolean
  readonly protectedSeqs?: readonly number[]
  readonly required?: readonly SourceSpan[]
}

export type FirstResultPaging =
  | { readonly kind: 'paged'; readonly savedTokens: number; readonly durable: boolean; readonly results: readonly PageReceipt[] }
  | { readonly kind: 'keep' | 'blocked'; readonly reason: PagingReason }

export interface FirstPageFloor {
  readonly kind: 'floor'
  readonly savedTokens: number
  /** The first-use tool group that must survive the proposed history cut. */
  readonly protectedSeqs: readonly number[]
  /** Recheck the originals in durable storage before adopting a joint cut. */
  confirm(): Promise<boolean>
}

type FirstResultPager = ((input: PageFirstResultsInput) => Promise<FirstResultPaging>) & {
  preview(input: PageFirstResultsInput): Promise<FirstPageFloor | undefined>
}

interface PageReceipt {
  readonly originalSeq: number
  readonly replacementSeq: number
  readonly retained: readonly SourceSpan[]
  readonly omitted: readonly SourceSpan[]
}

type PagingReason =
  | 'fits'
  | 'history-available'
  | 'no-first-group'
  | 'unverified-group'
  | 'protected'
  | 'fixed-cost'
  | 'required-cost'
  | 'invalid'
  | 'no-saving'
  | 'cancelled'
  | 'stale'
  | 'unverified-originals'
  | 'commit-failed'

function serviceIdentity<T extends object>(service: T | undefined): T | undefined {
  return (service as (T & { [symbols.original]?: T }) | undefined)?.[symbols.original] ?? service
}

function sameRequest(a: RequestKey, b: RequestKey): boolean {
  return a.turn === b.turn && a.step === b.step
}

/** Require a single admitted reply and one original terminal result for every direct call in its declared order. */
function orderedResults(events: readonly SessionEvent[], request: RequestKey): ToolResult[] | undefined {
  const start = events[0]
  const end = events.at(-1)
  if (start?.type !== 'step/start' || end?.type !== 'step/end' || !sameRequest(start.data, request) || !sameRequest(end.data, request)) return undefined
  const replies = events.filter((event) => event.type === 'assistant/message')
  if (replies.length !== 1) return undefined
  const reply = replies[0]
  if (!sameRequest(reply.data, request) || reply.surfaceOp !== 'append' || reply.data.interrupted) return undefined
  const blocks = reply.data.message.content.filter((block) => block.type === 'tool-call')
  const calls = events.filter((event) => event.type === 'tool/call')
  const results = events.filter((event) => event.type === 'tool/result')
  if (!blocks.length || calls.length !== blocks.length || results.length !== blocks.length || new Set(blocks.map(({ id }) => id)).size !== blocks.length) {
    return undefined
  }

  const byCall = new Map(calls.map((call) => [call.data.callId, call]))
  const byResult = new Map(results.map((result) => [result.data.message.toolCallId, result]))
  const ordered: ToolResult[] = []
  for (const block of blocks) {
    const call = byCall.get(block.id)
    const result = byResult.get(block.id)
    if (
      !call ||
      !result ||
      !sameRequest(call.data, request) ||
      !sameRequest(result.data, request) ||
      call.seq <= reply.seq ||
      result.seq <= call.seq ||
      result.surfaceOp !== 'append' ||
      call.data.name !== block.name ||
      call.data.arguments !== block.arguments ||
      result.data.message.source.callId !== block.id ||
      result.sourceEventSeqs?.length !== 1 ||
      result.sourceEventSeqs[0] !== call.seq
    )
      return undefined
    ordered.push(result)
  }
  return ordered
}

/** Install before the first tool execution, in the managed preset owning the capacity plan. */
export async function createFirstResultPager(ctx: Context): Promise<FirstResultPager> {
  const resolveRead = await loadReadIdentity()
  let active = true
  const files = serviceIdentity(ctx.get('fs') as FileSystem | undefined)
  const reader = createReadObserver((agent) => {
    if (
      !active ||
      !files ||
      serviceIdentity(ctx.get('fs') as FileSystem | undefined) !== files ||
      serviceIdentity(agent.ctx.get('fs') as FileSystem | undefined) !== files ||
      localManagementAccess(ctx, agent, true).status !== 'ready'
    )
      return undefined
    const readDefinition = resolveRead?.(ctx, agent)
    if (readDefinition) return { readDefinition, presetRevision: 'first-result-paging', fileSystem: 'local-read' }
  })
  ctx.effect(() => () => {
    active = false
    reader.dispose()
  })
  ctx.on('tools/execute', reader.observeDispatch)
  ctx.on('tools/result', (exec, result) => {
    reader.onToolResult(exec, result)
    return undefined
  })
  ctx.on('fs/observed', reader.onFileObservation)
  ctx.on('fs/write-intent', (_target, _actor, next) => {
    reader.invalidateFileSystem('local-read')
    return Promise.resolve(next())
  })
  ctx.on('fs/edit-intent', (_target, _actor, next) => {
    reader.invalidateFileSystem('local-read')
    return Promise.resolve(next())
  })
  ctx.on('fs/delete-intent', (_target, _actor, next) => {
    reader.invalidateFileSystem('local-read')
    return Promise.resolve(next())
  })
  ctx.on('session/event', (session, event) => {
    const agent = ctx.get('agents')?.get(session.id)
    if (agent?.session === session) reader.onEvent(agent, session, event)
  })
  ctx.on('session/disposed', reader.release)

  async function evaluate(input: PageFirstResultsInput, mode: 'apply'): Promise<FirstResultPaging>
  async function evaluate(input: PageFirstResultsInput, mode: 'preview'): Promise<FirstResultPaging | FirstPageFloor>
  async function evaluate(input: PageFirstResultsInput, mode: 'apply' | 'preview'): Promise<FirstResultPaging | FirstPageFloor> {
    const { agent, signal, budget, turn, step, canCommit, protectedSeqs = [], required = [] } = input
    if (signal.aborted) return { kind: 'blocked', reason: 'cancelled' }
    if (!input.oldHistoryExhausted) return { kind: 'keep', reason: 'history-available' }
    if (budget.U <= budget.B) return { kind: 'keep', reason: 'fits' }
    if (budget.B < 0) return { kind: 'blocked', reason: 'fixed-cost' }
    if (step < 2) return { kind: 'keep', reason: 'no-first-group' }

    const { session } = agent
    const generation = session.surface.contentGeneration
    const seq = session.seq
    const services = ctx.get('sessions')
    const persistence = ctx.get('sessionPersistence')
    const meter = agent.ctx.get('tokenMeter')
    const agents = ctx.get('agents')
    const context = ctx.get('contaxisHost')
    const initialAccess = localManagementAccess(ctx, agent, true)
    const selection = agent.model.current()
    const valid = () =>
      active &&
      !signal.aborted &&
      agent.session === session &&
      agents?.get(session.id) === agent &&
      session.seq === seq &&
      budget.measurement.logRevision === seq &&
      generation === session.surface.contentGeneration &&
      ctx.get('sessionPersistence')?.identity === persistence?.identity &&
      sameRoute(budget.route.config, agent.model.current()) &&
      agent.model.current()?.reasoningEffort === selection?.reasoningEffort &&
      serviceIdentity(localManagementAccess(ctx, agent, true).engine) === serviceIdentity(initialAccess.engine) &&
      canCommit()
    const blocked = (reason: PagingReason): FirstResultPaging => ({ kind: 'blocked', reason: signal.aborted ? 'cancelled' : reason })
    try {
      if (!services || !persistence || !meter || !agents || !context || initialAccess.status !== 'ready' || !valid()) return blocked('stale')
      const header = capacityHeader(agent, budget.route)
      if (!header) return blocked('stale')
      const boundary = agents.turnBoundaryOf(session)
      const start = boundary.lastStepStartSeq
      const end = boundary.lastStepBoundary
      if (
        boundary.lastTurn !== turn ||
        start === null ||
        boundary.openTurnStartSeq === null ||
        start <= boundary.openTurnStartSeq ||
        end?.kind !== 'end' ||
        end.seq - start > 4096
      )
        return blocked('unverified-group')
      const previous = { turn, step: step - 1 }
      const events = await session.readEvents(SessionLogOffset(start), SessionLogOffset(end.seq + 1))
      const results = events.length === end.seq + 1 - start && orderedResults(events, previous)
      if (!results || !valid()) return blocked('unverified-group')
      const view = context.read(session)
      const { snapshot, latest } = view
      if (!snapshot || snapshot.uncertain || !latest || latest.outcome !== 'returned' || !sameRequest(latest, previous)) return blocked('unverified-group')
      const nodes = new Map(snapshot.visible.map((node) => [node.seq, node]))
      const reply = events.find((event) => event.type === 'assistant/message')
      if (
        !reply ||
        nodes.get(reply.seq)?.role !== 'assistant' ||
        results.some((event) => nodes.get(event.seq)?.role !== 'tool' || view.presented.has(event.seq))
      ) {
        return blocked('unverified-group')
      }

      // A visible duplicate may still cite a first result as its full representative.
      const protectedNodes = new Set(protectedSeqs)
      for (const node of snapshot.visible) {
        if (!valid()) return blocked('stale')
        if (node.role !== 'tool' || node.replaced.length !== 1) continue
        const event = await readRecallEvent(session, node.seq)
        if (event?.type !== 'tool/result') return blocked('unverified-group')
        const source = await readToolReplacement(session, event)
        if (source?.representativeSeq !== undefined) protectedNodes.add(source.representativeSeq)
        if (!source) {
          const price = await readRecallEvent(session, node.seq - 1)
          if (!matchesToolReplacementPrice(event, price) || 'contaxisReplacement' in price.data) return blocked('unverified-group')
        }
      }
      if (!valid()) return blocked('stale')
      const attested = new Map(
        reader
          .read(agent)
          .filter((read): read is CompleteRead => read.kind === 'complete' && sameRequest(read, previous))
          .map((read) => [read.seq, read])
      )
      if (!attested.size) return blocked('unverified-group')
      const priced = new Map(budget.measurement.nodes.map(({ seq, tokens }) => [seq, tokens]))
      let fixedTokens = budget.U
      const candidates = results.flatMap((event) => {
        const observation = attested.get(event.seq)
        const message = session.deriveEventMessage(event)
        if (
          !observation ||
          !sameSessionKey(snapshot.key, observation.session) ||
          protectedNodes.has(event.seq) ||
          message?.role !== 'tool' ||
          message !== event.data.message ||
          message.isError !== false ||
          message.content.length !== 1 ||
          message.content[0].type !== 'text'
        )
          return []
        const { text } = message.content[0]
        if (
          meter.estimateMessage(message) !== priced.get(event.seq) ||
          observation.callId !== message.toolCallId ||
          observation.callSeq !== event.sourceEventSeqs?.[0] ||
          observation.source.span.end !== Array.from(text).length
        )
          return []
        fixedTokens -= meter.estimateMessage(message)
        return [
          {
            seq: event.seq,
            event,
            text,
            required: required.filter(({ seq }) => seq === event.seq),
            estimate: (text: string) => meter.estimateMessage({ ...message, content: [{ type: 'text', text }] }),
          },
        ]
      })
      if (!candidates.length) return blocked(results.some(({ seq }) => protectedNodes.has(seq)) ? 'protected' : 'unverified-group')
      if (!isTokenCount(fixedTokens)) return blocked('invalid')
      const stableRoute = async (originals: readonly ToolResult[]) => {
        const route = await resolveCapacityRoute(agent, signal, budget.route.config)
        if (
          !route ||
          route.window !== budget.route.window ||
          route.outputTokens !== budget.route.outputTokens ||
          !isDeepStrictEqual(route.config, budget.route.config) ||
          !isDeepStrictEqual(capacityHeader(agent, route), header) ||
          !valid()
        )
          return false
        const observations = new Set(reader.read(agent))
        return originals.every(({ seq }) => observations.has(attested.get(seq)!))
      }
      const verifyStoredOriginals = async (originals: readonly ToolResult[]) => {
        if (!valid() || !(await services.flush(session)) || !valid()) return false
        const handle = await persistence.open(session.id, 'read', { signal })
        try {
          if (!sameSessionKey(snapshot.key, sessionKeyFromHeader(handle.header, handle.inheritedEventCount))) return false
          for (const event of originals) {
            const stored = await handle.read(event.seq, 1, { signal })
            if (!valid() || stored.events.length !== 1 || !isDeepStrictEqual(stored.events[0], event)) return false
          }
        } finally {
          await handle.close()
        }
        return valid()
      }
      if (mode === 'preview') {
        const savedTokens = estimatePageSavings(candidates, signal)
        if (!savedTokens || !valid()) return blocked('no-saving')
        const originals = candidates.map(({ event }) => event)
        return {
          kind: 'floor',
          savedTokens,
          protectedSeqs: [reply.seq, ...results.map(({ seq }) => seq)],
          confirm: async () => {
            try {
              return (await verifyStoredOriginals(originals)) && (await stableRoute(originals))
            } catch {
              return false
            }
          },
        }
      }

      const plan = planResultPages(budget.B, fixedTokens, candidates, signal)
      if (plan.kind !== 'paged') return plan
      const bySeq = new Map<number, ToolResult>(candidates.map(({ seq, event }) => [seq, event]))
      const changed = plan.pages.filter(({ omitted }) => omitted.length > 0).map((page) => ({ page, event: bySeq.get(page.seq)! }))
      const originals = changed.map(({ event }) => event)
      if (!(await verifyStoredOriginals(originals))) return blocked('unverified-originals')
      if (!(await stableRoute(originals))) return blocked('stale')
      const adopted = replaceToolResults(
        session,
        meter,
        changed.map(({ page, event }) => ({
          current: event,
          expectedGeneration: generation,
          originalSeq: event.seq,
          retained: page.retained,
          content: [{ type: 'text', text: page.text }],
        }))
      )
      if (!adopted || adopted.length !== changed.length) return blocked('commit-failed')
      let durable = false
      try {
        durable = await services.flush(session)
      } catch {
        // The completed batch remains applied; durability is reported separately.
      }
      return { kind: 'paged', savedTokens: plan.savedTokens, durable, results: changed.map(({ page }, index) => receipt(page, adopted[index])) }
    } catch {
      return blocked('unverified-originals')
    }
  }

  return Object.assign((input: PageFirstResultsInput) => evaluate(input, 'apply'), {
    async preview(input: PageFirstResultsInput) {
      const result = await evaluate(input, 'preview')
      if (result.kind === 'floor') return result
    },
  })
}

function receipt(page: ResultPage, result: ToolResult): PageReceipt {
  return { originalSeq: page.seq, replacementSeq: result.seq, retained: page.retained, omitted: page.omitted }
}
