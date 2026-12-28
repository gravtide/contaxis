import { verificationReadPositions } from '../recall/automatic-recall-position'
import { captureRecallSystem } from '../recall/automatic-recall-system'
import { assembleCapacityCut, canSeparateHandoffSources, compileCapacityHandoff } from '../../context/assembly'
import { assessPressure, type PressureDecision } from '../../compaction/pressure'
import type { CompiledHandoff, HandoffSource } from '../../compaction/handoff'
import { canIsolateHandoffSources, crossesQuestionAnchor, type HistoricalHandoff } from '../../compaction/consolidation'
import {
  measureAdmissionFloor,
  measureCapacityBudget,
  resolveCapacityRoute,
  sameRoute,
  type AdmissionPrompt,
  type CapacityBudget,
  type CapacityRoute,
} from './capacity-budget'
import { extractEvidence, extractRetainedUserEvidence, matchesSurface } from '../engine/evidence'
import { formatManualCompactionFailure, noSafeHistoryRefusal, protectedHistoryRefusal } from '../engine/engine-failure'
import { inPlaceHistoryKind, isHostContext, protectedRegion, sameSeqs, type ProtectedRegion } from '../engine/engine-selection'
import { formatConversationBudgetUsage } from './capacity-usage'
import type { CapacityTrigger, EnginePolicy, EngineInput, EngineAdoption, CompactionPlan } from '../engine/engine-policy'
import { localManagementAccess } from '../ownership'
import { symbols, type Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { CommandId, CommandInvocation, CommandResult } from '@deepseek-ai/dsh-commands'
import { ManualCompactionError, toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import type { CompactionResult } from '@deepseek-ai/dsh-compaction'
import { CONTEXT_WINDOW_EXCEEDED_CODE, createUserMessage, LlmError, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, SessionSeq, type EpochHeader, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import type {} from '@deepseek-ai/dsh-user-questions/types'
import { isDeepStrictEqual } from 'node:util'
import { enumerateSafeCuts, surfaceCut, type CutNode, type SafeCut } from '../../compaction/selection'
import { isTokenCount } from '../../context/budget'
import { noOffload, offloadLookup, type OffloadIndexes } from '../../session/offloads'
import { projectionExplained } from '../../session/projection'
import type { RequestKey } from '../../session/requests'
import type { ContaxisObserver } from '../observe/observer'
import { createGrowthTracker } from './growth'
import { readRecallEvent } from '../../recovery/recall'
import { readToolReplacement } from '../local/tool-replacement'
import { frameCheckpoint } from '../engine/engine-checkpoint'
import { readCompactionAdoption } from '../engine/engine-receipt'
import { installOverflowRecovery, type OverflowAttempt } from './overflow'
import type { FirstPageFloor, FirstResultPaging, PageFirstResultsInput } from './paging'
import { hasPresentedPage, verifyPresentedPages } from './page-coverage'
import type { SourceSpan } from '../../session/sources'
import { lateQuestionKind, questionToolName } from '../questions/question-data'
import { stillCurrent, type OwnedAdvance } from '../verified-ledger'

type View = ReturnType<ContaxisObserver['read']>

/** The proof's verified snapshot with the observer's presentation receipts. */
function proofView(ctx: Context, agent: Agent, input: EngineInput): View {
  return { ...ctx.contaxisHost.read(agent.session), snapshot: input.proof.snapshot }
}

export interface CapacityStep extends RequestKey {
  readonly admitted: readonly UserMessage[]
  readonly target: ModelSelection
}

// Includes the pinned DSH checkpoint preamble, opening and closing tags, and block separators.
const checkpointFrameAllowance = 128

export function estimateCapacityHandoff(meter: Pick<TokenMeter, 'estimateMessage'>, text: string): number {
  return meter.estimateMessage(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })) + checkpointFrameAllowance
}

function oldEnough(seq: number, openTurnStart: number | null | undefined) {
  return openTurnStart !== undefined && (openTurnStart === null || seq < openTurnStart)
}

type CapacityNode = NonNullable<View['snapshot']>['visible'][number]

function mayExit(
  node: CapacityNode,
  view: View,
  agent: Agent,
  boundary: number | null | undefined,
  retained: ReadonlySet<number>,
  closed: ReadonlySet<number>
): boolean {
  return (
    node.role !== 'system' &&
    node.role !== 'developer' &&
    node.seq >= agent.session.inheritedEventCount &&
    !retained.has(node.seq) &&
    !node.replaced.some((seq) => retained.has(seq)) &&
    !node.sources.some((seq) => retained.has(seq)) &&
    (oldEnough(node.seq, boundary) ||
      closed.has(node.seq) ||
      (node.role === 'user' && node.replaced.length > 0 && node.replaced.every((seq) => oldEnough(seq, boundary)))) &&
    (node.role !== 'tool' ||
      view.presented.get(node.seq)?.complete === true ||
      hasPresentedPage(agent, view, node.seq) ||
      (node.replaced.length === 1 && node.sources.some((source) => view.presented.get(source)?.complete === true)))
  )
}

/** Synchronous guard reused by compaction policy after every asynchronous input. */
export function canExitCapacityRange(
  ctx: Context,
  agent: Agent,
  view: View,
  range: readonly number[],
  retained: readonly number[],
  closed: ReadonlySet<number> = new Set()
): boolean {
  const { session } = agent
  const seqs = session.surface.nodes
  const start = seqs.indexOf(SessionSeq(range[0]))
  const boundary = ctx.get('agents')?.turnBoundaryOf(session).openTurnStartSeq
  const snapshot = view.snapshot
  if (
    !range.length ||
    !snapshot ||
    snapshot.uncertain ||
    start < 0 ||
    !isDeepStrictEqual(
      snapshot.visible.map(({ seq }) => seq),
      seqs
    )
  )
    return false
  if (!toolPairingBalancedBefore(session, seqs[start]) || !toolPairingBalancedAfter(session, SessionSeq(range[range.length - 1]))) return false
  const locks = new Set(retained)
  return range.every((seq, index) => {
    const node = snapshot.visible[start + index]
    return node?.seq === seq && mayExit(node, view, agent, boundary, locks, closed)
  })
}

type CapacityCut = SafeCut & { readonly closed?: ReadonlySet<number>; readonly isolated?: true }

function historyBoundaries(events: readonly SessionEvent[], openTurn: number, hard: boolean) {
  const userTurns = new Set<number>()
  const toolEnds = new Set<number>()
  const closed = new Set<number>()
  const hostContexts = new Set<number>()
  let firstUser = false
  let group: { readonly request: RequestKey; assistant?: number; readonly results: number[] } | undefined
  for (const event of events) {
    if (event.type === 'step/start') {
      firstUser = event.data.step === 1
      group = hard ? { request: event.data, results: [] } : undefined
    } else if (event.type === 'step/end') {
      if (group?.assistant !== undefined && group.results.length && group.request.turn === event.data.turn && group.request.step === event.data.step) {
        toolEnds.add(group.results.at(-1)!)
        if (group.request.turn === openTurn) {
          closed.add(group.assistant)
          for (const seq of group.results) closed.add(seq)
        }
      }
      firstUser = false
      group = undefined
    } else if (event.type === 'turn/end' || event.type === 'turn/start') {
      firstUser = false
      group = undefined
    } else if (firstUser && event.type === 'user/message' && event.data.source.kind === 'user' && event.surfaceOp === 'append') {
      userTurns.add(event.seq)
      firstUser = false
    } else if (isHostContext(event)) {
      hostContexts.add(event.seq)
    } else if (
      group &&
      event.type === 'assistant/message' &&
      !event.data.interrupted &&
      event.data.message.content.some((block) => block.type === 'tool-call')
    ) {
      group.assistant = event.seq
    } else if (
      group &&
      event.type === 'tool/result' &&
      event.surfaceOp === 'append' &&
      group.request.turn === event.data.turn &&
      group.request.step === event.data.step
    ) {
      group.results.push(event.seq)
    }
  }
  return { userTurns, toolEnds, closed, hostContexts }
}

/** Enumerate single turns and prefixes of disjoint runs after an old blocked turn. */
function isolatedHistoryCuts(session: Session, nodes: readonly CutNode[], events: readonly SessionEvent[], userTurns: ReadonlySet<number>): CapacityCut[] {
  const order = nodes.map(({ seq }) => seq)
  const positions = new Map(order.map((seq, index) => [seq, index]))
  const cuts: CapacityCut[] = []
  let turn: { readonly number: number; readonly seqs: number[]; barrier: boolean } | undefined
  let skipped = false
  let run: { readonly start: number; readonly end: number } | undefined
  for (const event of events) {
    if (event.type === 'turn/start') turn = { number: event.data.turn, seqs: [], barrier: false }
    else if (turn && event.type === 'turn/end') {
      const first = positions.get(turn.seqs[0])
      // A turn already retired by a checkpoint is not an original cut candidate.
      if (first !== undefined) {
        const end = first + turn.seqs.length
        const eligible =
          event.data.turn === turn.number &&
          event.data.reason.kind === 'completed' &&
          !turn.barrier &&
          !nodes[first].unsafeBefore &&
          turn.seqs.every((seq, offset) => nodes[first + offset]?.seq === seq && !nodes[first + offset].protected) &&
          toolPairingBalancedAfter(session, SessionSeq(order[end - 1]))
        if (!eligible) {
          skipped = true
          run = undefined
        } else if (skipped) {
          const previous = run?.end === first ? run.start : first
          cuts.push(Object.assign(surfaceCut(order, first, end, 'user-turn'), { isolated: true as const }))
          if (previous !== first) cuts.push(Object.assign(surfaceCut(order, previous, end, 'user-turn'), { isolated: true as const }))
          run = { start: previous, end }
        }
      } else if (turn.seqs.some((seq) => positions.has(seq))) {
        // A partially retired turn is also a barrier, even if its first user node has left the view.
        skipped = true
        run = undefined
      }
      turn = undefined
    } else if (turn) {
      if (event.type === 'tool/call' && event.data.name === questionToolName) turn.barrier = true
      if (event.type === 'tool/result' && event.data.message.isError !== false && event.surfaceOp === 'append') turn.barrier = true
      if (event.type === 'user/message' && event.data.source.kind === lateQuestionKind) turn.barrier = true
      if (isHostContext(event)) turn.barrier = true
      if (userTurns.has(event.seq) || (turn.seqs.length && event.surfaceOp === 'append')) turn.seqs.push(event.seq)
    }
  }
  return cuts
}

/** Obtain old-turn boundaries from committed step markers and the actual visible positions. */
export async function capacityCuts(
  ctx: Context,
  agent: Agent,
  view: View,
  step: CapacityStep | undefined,
  retained: readonly number[],
  hard: boolean,
  verification?: VerificationLocks,
  manual = false,
  hostContexts?: Set<number>,
  inPlace?: Set<number>
): Promise<CapacityCut[] | undefined> {
  const { session } = agent
  const { snapshot } = view
  if (!snapshot || snapshot.uncertain || !snapshot.visible.length) return []
  const generation = session.surface.contentGeneration
  const boundary = ctx.get('agents')?.turnBoundaryOf(session)
  if (!boundary || (step && (boundary.openTurnStartSeq === null || boundary.lastTurn !== step.turn))) return []
  const { visible } = snapshot
  const seqs = [...session.surface.nodes]
  if (
    !isDeepStrictEqual(
      visible.map(({ seq }) => seq),
      seqs
    )
  )
    return []
  const startIndex = visible.findIndex(({ role }) => role !== 'system' && role !== 'developer')
  if (startIndex < 0) return []
  // Only inspect history when the measured budget calls for a cut.
  const cursor = session.seq
  const earliest = visible.reduce<number>((min, { seq }) => Math.min(min, seq), boundary.openTurnStartSeq ?? cursor)
  const from = Math.max(session.inheritedEventCount, earliest - 256)
  const events = await session.readEvents(SessionLogOffset(from), SessionLogOffset(cursor))
  if (events.length !== cursor - from || events.some((event, index) => event.seq !== from + index)) return []
  const { userTurns, toolEnds, closed, hostContexts: contexts } = historyBoundaries(events, step?.turn ?? -1, hard)
  const locks = new Set(retained)
  await verifyPresentedPages(ctx, agent, view, locks)
  if (generation !== session.surface.contentGeneration || cursor !== session.seq) return []
  for (const seq of contexts) hostContexts?.add(seq)
  const offloaded = offloadLookup(snapshot)
  const locked = new Set<number>(events.filter((event) => inPlaceHistoryKind(session, event, offloaded) === 'in-place-content').map((event) => event.seq))
  for (const seq of locked) inPlace?.add(seq)
  const nodes: CutNode[] = visible.map((node, index) => ({
    seq: node.seq,
    boundary: userTurns.has(node.seq) ? 'user-turn' : toolEnds.has(seqs[index - 1]) ? 'tool-group' : undefined,
    unsafeBefore: !toolPairingBalancedBefore(session, seqs[index]),
    protected: contexts.has(node.seq) || locked.has(node.seq) || !mayExit(node, view, agent, boundary.openTurnStartSeq, locks, closed),
  }))
  // An entering first step owns a new user turn even though its ordinary input is not in the log yet.
  const incoming =
    step?.step === 1 &&
    boundary.openTurnStartSeq !== null &&
    boundary.lastStepBoundary?.kind === 'end' &&
    boundary.lastStepBoundary.seq < boundary.openTurnStartSeq &&
    step.admitted.some((message) => message.source.kind === 'user') &&
    toolPairingBalancedAfter(session, seqs[seqs.length - 1])
  const manualTail = manual && toolPairingBalancedAfter(session, seqs.at(-1)!)
  if (incoming || manualTail) nodes.push({ seq: cursor, boundary: 'user-turn', protected: true })
  const enumerate = () => {
    // A hard limit may also release an already presented, closed tool group.
    const cuts = enumerateSafeCuts(nodes, startIndex, hard)
    if (hard && step !== undefined) {
      const currentGroup = visible.findIndex((node) => closed.has(node.seq) && node.role === 'assistant')
      if (currentGroup > startIndex) cuts.push(...enumerateSafeCuts(nodes, currentGroup, true).filter((cut) => cut.kind === 'tool-group'))
    }
    const ordinary = cuts.map((cut) => ({
      kind: cut.kind,
      startSeq: cut.startSeq,
      endSeq: cut.endSeq,
      removedCount: cut.removedCount,
      closed,
      get removed() {
        return cut.removed
      },
      get retained() {
        return incoming || manualTail ? cut.retained.slice(0, -1) : cut.retained
      },
    }))
    return [...ordinary, ...isolatedHistoryCuts(session, nodes.slice(0, visible.length), events, userTurns)]
  }
  const candidates = enumerate()
  if (!candidates.length || !verification) return candidates
  const verified = await verification()
  if (!verified || generation !== session.surface.contentGeneration || cursor !== session.seq) return undefined
  if (!verified.length) return candidates
  for (const seq of verified) locks.add(seq)
  // Reuse the verified boundaries and log reads. Re-enumeration can discover an
  // isolated run after the newly protected group.
  for (const [index, node] of visible.entries()) {
    if (!nodes[index].protected && !mayExit(node, view, agent, boundary.openTurnStartSeq, locks, closed)) {
      nodes[index] = { ...nodes[index], protected: true }
    }
  }
  return enumerate()
}

/** A retained M2 placeholder must continue to have its proven representative. */
export async function preservesRepresentatives(session: Session, cut: Pick<SafeCut, 'removed' | 'retained'>) {
  const removed = new Set(cut.removed)
  for (const seq of cut.retained) {
    const event = await readRecallEvent(session, seq)
    if (!event) return false
    if (event.type !== 'tool/result' || event.surfaceOp === 'append') continue
    const provenance = await readToolReplacement(session, event)
    if (!provenance || (provenance.representativeSeq !== undefined && removed.has(provenance.representativeSeq))) return false
  }
  return true
}

async function retainedUserEvidence(
  session: Session,
  seqs: readonly number[],
  readSources: (seqs: readonly number[]) => Promise<readonly HandoffSource[] | undefined>,
  current: () => boolean,
  includeCheckpoints = false,
  readRetained?: (seq: number) => Promise<readonly HandoffSource[] | undefined>,
  offloaded: OffloadIndexes = noOffload
) {
  const sources: HandoffSource[] = []
  const byNode = new Map<number, readonly HandoffSource[]>()
  const uncertain: number[] = []
  for (const seq of seqs) {
    if (!current()) return undefined
    const event = await readRecallEvent(session, seq)
    if (!event) {
      uncertain.push(seq)
      continue
    }
    if (event.type !== 'user/message') continue
    const kind = event.data.source.kind
    const checkpoint = includeCheckpoints && event.surfaceOp !== 'append' && kind === 'compact-checkpoint'
    if (!checkpoint && (event.surfaceOp !== 'append' || (kind !== 'user' && kind !== lateQuestionKind))) {
      // A readable injected source stays in place as a lock; it is not user-request evidence.
      if (
        readRetained &&
        event.surfaceOp === 'append' &&
        kind !== lateQuestionKind &&
        !isHostContext(event) &&
        (event.data.role !== 'user' || !projectionExplained(session, event, offloaded(seq)) || !matchesSurface(session, [seq]))
      )
        uncertain.push(seq)
      continue
    }
    const verified = await readSources([seq])
    if (verified?.length) {
      sources.push(...verified)
      byNode.set(seq, verified)
      continue
    }
    if (kind === 'user' && readRetained) {
      const retained = await readRetained(seq)
      if (retained) {
        sources.push(...retained)
        byNode.set(seq, retained)
        continue
      }
    }
    // An ordinary user request stays unconfirmed when neither strict nor retained verification restores its text.
    if (kind === lateQuestionKind || checkpoint || includeCheckpoints || (readRetained && kind === 'user')) uncertain.push(seq)
  }
  if (current()) return { sources, uncertain, byNode }
}

const lockReadBatch = 32

/** Every protected surface node acts as a lock for the commit re-check. */
async function inPlaceLocks(session: Session, signal: AbortSignal, offloaded: OffloadIndexes = noOffload): Promise<number[] | undefined> {
  const locks: number[] = []
  const nodes = [...session.surface.nodes]
  for (let start = 0; start < nodes.length;) {
    signal.throwIfAborted()
    const first = nodes[start]
    let end = start + 1
    while (end < nodes.length && end - start < lockReadBatch && nodes[end] === first + (end - start)) end++
    const events = await session.readEvents(SessionLogOffset(first), SessionLogOffset(first + end - start))
    if (events.length !== end - start || events.some((event, index) => event.seq !== nodes[start + index])) return undefined
    for (const event of events) if (inPlaceHistoryKind(session, event, offloaded)) locks.push(event.seq)
    start = end
  }
  return locks
}

async function compileManualHandoff(
  session: Session,
  cut: SafeCut,
  users: NonNullable<Awaited<ReturnType<typeof retainedUserEvidence>>>,
  order: ReadonlyMap<number, number>,
  readSources: (seqs: readonly number[]) => Promise<readonly HandoffSource[] | undefined>,
  current: () => boolean
) {
  const start = order.get(cut.startSeq)
  const end = order.get(cut.endSeq)
  if (start === undefined || end === undefined || !current() || !(await preservesRepresentatives(session, cut))) return undefined
  const before = (seq: number) => (order.get(seq) ?? -1) < start
  const after = (seq: number) => (order.get(seq) ?? -1) > end
  if (users.uncertain.some((seq) => before(seq) || after(seq))) return undefined
  const sources = await readSources(cut.removed)
  if (!sources || !current()) return undefined
  const surrounding = (within: (seq: number) => boolean) => [...users.byNode].flatMap(([seq, values]) => (within(seq) ? values : []))
  const earlier = surrounding(before)
  const later = surrounding(after)
  if (!canIsolateHandoffSources(earlier, sources, later)) return undefined
  if (crossesQuestionAnchor(sources, [...earlier, ...later], new Set(order.keys()), new Set(cut.removed))) return undefined
  return compileCapacityHandoff(sources)
}

const isolatedTrialLimit = 12

/** Spend fallback reads only on ranges with enough original cost to plausibly fit. */
function isolatedTrials(
  cuts: readonly CapacityCut[],
  visible: readonly CapacityNode[],
  positions: ReadonlyMap<number, number>,
  prices: ReadonlyMap<number, number>,
  minimumSavings: number
): CapacityCut[] {
  const cumulative = [0]
  const unknown = [0]
  for (const { seq } of visible) {
    const cost = prices.get(seq)
    cumulative.push(cumulative.at(-1)! + (isTokenCount(cost) ? cost : 0))
    unknown.push(unknown.at(-1)! + Number(!isTokenCount(cost)))
  }
  const trials = cuts.flatMap((cut) => {
    const start = positions.get(cut.startSeq)
    const end = positions.get(cut.endSeq)
    if (start === undefined || end === undefined || unknown[start] !== unknown[end + 1]) return []
    const price = cumulative[end + 1] - cumulative[start]
    return isTokenCount(price) && price > Math.max(0, minimumSavings) ? [{ cut, price }] : []
  })
  trials.sort((a, b) => a.cut.removedCount! - b.cut.removedCount!)
  if (trials.length <= isolatedTrialLimit) return trials.map(({ cut }) => cut)
  const first = trials.slice(0, isolatedTrialLimit - 1)
  const largest = trials.slice(first.length).reduce((best, trial) => (trial.price > best.price ? trial : best))
  return [...first, largest].map(({ cut }) => cut)
}

type PolicyEngine = Context['compaction'] & {
  bindPolicy(agent: Agent, policy: EnginePolicy): () => void
  compactPlanned(agent: Agent, plan: CompactionPlan, signal: AbortSignal): Promise<CompactionResult>
}

type EngineClass = abstract new (...args: never[]) => PolicyEngine

export interface RecallPlan {
  readonly recallTokens: number
  readonly protectedSeqs: readonly number[]
  readonly required?: readonly SourceSpan[]
  readonly releaseAutomatic?: () => boolean
}

export interface CapacityOptions {
  readonly engine: EngineClass
  protects(agent: Agent, input?: readonly UserMessage[]): boolean
  retainedReadSeqs(agent: Agent): readonly number[]
  /** Original read results still needed for verification. Undefined means their scope is unverified. */
  verificationReads?(agent: Agent, signal: AbortSignal): Promise<readonly number[] | undefined>
  pageFirstResults?(request: PageFirstResultsInput): Promise<FirstResultPaging>
  previewFirstResults?(request: PageFirstResultsInput): Promise<FirstPageFloor | undefined>
  /** A zero reservation represents no missing recall. Undefined means the obligations could not be verified. */
  recallPlan?(agent: Agent, signal: AbortSignal): Promise<RecallPlan | undefined>
}

interface PendingPlan {
  readonly plan: CompactionPlan
  readonly handoff: CompiledHandoff
  readonly step: CapacityStep
  readonly closed?: ReadonlySet<number>
  readonly protectedSeqs: readonly number[]
}

type CapacityWork = {
  readonly kind: 'adopted' | 'kept' | 'no-safe-cut' | 'unverified'
  readonly budget: CapacityBudget
}

function sameSelection(target: ModelSelection, agent: Agent): boolean {
  const current = agent.model.current()
  return sameRoute(target, current) && target.reasoningEffort === current?.reasoningEffort
}

function switchNoticeTokens(agent: Agent, previous: EpochHeader['config'] | undefined, step: CapacityStep): number | undefined {
  if (!previous || sameRoute(previous, step.target) || step.admitted.some(({ source }) => source.kind === 'model-selection')) return undefined
  const meter = agent.ctx.get('tokenMeter')
  if (!meter) return undefined
  // DSH can append the model-selection notice after the preset pre-step returns.
  const from = previous.provider + '/' + previous.model
  const to = step.target.provider + '/' + step.target.model
  const text = '[model changed: assistant turns above this point were generated by ' + from + '; the session continues with ' + to + ']'
  return meter.estimateMessage(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] }))
}

const unresolvedVerification = 'Capacity management blocked: the original reads needed for verification could not be resolved.'
type VerificationLocks = () => Promise<readonly number[] | undefined>

const protectedWindowConflict =
  'Capacity management blocked: the request cannot fit the current model window while required originals must remain visible. Select a larger context window, or split the work into requests that need fewer protected results.'

export function createCapacityManagement(ctx: Context, options: CapacityOptions) {
  const bindings = new Map<Agent, { engine: PolicyEngine; dispose: () => void }>()
  const pending = new WeakMap<Agent, PendingPlan>()
  const adoptions = new WeakMap<Agent, EngineAdoption>()
  const blocked = new WeakMap<Agent, string>()
  const admissionErrors = new WeakMap<Agent, string>()
  const protectionErrors = new WeakMap<Agent, string>()
  const admissionPrompts = new WeakMap<Agent, AdmissionPrompt & { readonly session: Session; readonly signal: AbortSignal }>()
  const manualLocks = new WeakMap<Agent, readonly number[]>()
  const manualBudgets = new Map<CommandId, CapacityBudget | undefined>()
  const growth = createGrowthTracker(ctx, { excludeToolNames: ['contaxis_recall', 'contaxis_request_compaction'] })

  function currentEngine(agent: Agent): PolicyEngine | undefined {
    const engine = localManagementAccess(ctx, agent, true).engine
    if (!(engine instanceof options.engine)) return undefined
    return (engine as PolicyEngine & { [symbols.original]?: PolicyEngine })[symbols.original] ?? engine
  }

  function release(agent: Agent) {
    const binding = bindings.get(agent)
    if (!binding) return
    bindings.delete(agent)
    blocked.delete(agent)
    admissionErrors.delete(agent)
    protectionErrors.delete(agent)
    admissionPrompts.delete(agent)
    pending.delete(agent)
    manualLocks.delete(agent)
    binding.dispose()
  }

  async function resolveVerificationLocks(agent: Agent, signal: AbortSignal): Promise<readonly number[] | undefined> {
    if (!options.verificationReads) return []
    const { session } = agent
    const engine = currentEngine(agent)
    const { contentGeneration: generation } = session.surface
    const revision = session.seq
    const current = () =>
      !signal.aborted &&
      agent.session === session &&
      currentEngine(agent) === engine &&
      session.seq === revision &&
      session.surface.contentGeneration === generation
    if (!engine || !current()) return undefined
    try {
      const originals = await options.verificationReads(agent, signal)
      if (!current()) return undefined
      const positions = originals && (await verificationReadPositions(ctx, agent, originals, signal))
      if (!current()) return undefined
      if (positions) {
        if (blocked.get(agent) === unresolvedVerification) blocked.delete(agent)
        return positions
      }
    } catch {
      // An unavailable source projection leaves the proposed exit unverified.
    }
    if (current()) blocked.set(agent, unresolvedVerification)
  }

  /** Resolve only when a candidate exists, retaining prior locks through retries in this admission. */
  function verificationWindow(agent: Agent, signal: AbortSignal): VerificationLocks | undefined {
    if (!options.verificationReads) return undefined
    const locks = new Set<number>()
    let measured: { revision: number; result: Promise<readonly number[] | undefined> } | undefined
    return () => {
      const revision = agent.session.seq
      if (measured?.revision === revision) return measured.result
      const result = resolveVerificationLocks(agent, signal).then((positions) => {
        if (!positions) return undefined
        for (const seq of positions) locks.add(seq)
        return [...locks]
      })
      measured = { revision, result }
      return result
    }
  }

  function hasPageCandidate(agent: Agent, { turn, step }: CapacityStep) {
    const { session } = agent
    const boundary = ctx.get('agents')?.turnBoundaryOf(session)
    const start = boundary?.lastStepStartSeq
    const end = boundary?.lastStepBoundary
    const view = ctx.contaxisHost.read(session)
    return (
      start != null &&
      end?.kind === 'end' &&
      view.latest?.outcome === 'returned' &&
      view.latest.turn === turn &&
      view.latest.step === step - 1 &&
      view.snapshot?.visible.some((node) => node.role === 'tool' && node.seq > start && node.seq < end.seq && !view.presented.has(node.seq))
    )
  }

  async function selectManual(agent: Agent, signal: AbortSignal): Promise<readonly SessionSeq[] | undefined> {
    const { session } = agent
    const meter = agent.ctx.get('tokenMeter')
    const engine = currentEngine(agent)
    if (!meter || !engine || options.protects(agent, [])) return undefined
    const generation = session.surface.contentGeneration
    const revision = session.seq
    const current = () =>
      !signal.aborted &&
      agent.session === session &&
      session.seq === revision &&
      session.surface.contentGeneration === generation &&
      currentEngine(agent) === engine &&
      !options.protects(agent, [])
    const snapshot = ctx.contaxisHost.readProjected(session).snapshot
    if (!snapshot || snapshot.uncertain || !current()) return undefined
    const offloaded = offloadLookup(snapshot)
    const head = snapshot.visible.findIndex(({ role }) => role !== 'system' && role !== 'developer')
    if (head < 0) return undefined
    const verified = await resolveVerificationLocks(agent, signal)
    if (!verified || !current()) return undefined
    // DSH's native manual call keeps at least the last priced message, then
    // moves its boundary backwards to the beginning of a complete tool group.
    const surface = session.surface.nodes
    let boundary = surface.length - 1
    while (boundary > head && !toolPairingBalancedBefore(session, surface[boundary])) boundary--
    const nativePrefix = new Set<number>(surface.slice(head, boundary))

    const recall = await options.recallPlan?.(agent, signal)
    if ((options.recallPlan && !recall) || !current()) return undefined
    const retained = [...options.retainedReadSeqs(agent), ...(recall?.protectedSeqs ?? []), ...verified]
    const host = ctx.contaxisHost
    let view = host.readProjected(session)
    const locks = new Set(retained)
    const presenting = new Set(host.presenting(session))
    if (
      snapshot.visible.some(({ role, seq }) => {
        const receipt = view.presented.get(seq)
        return role === 'tool' && !locks.has(seq) && (presenting.has(seq) || (receipt !== undefined && !receipt.complete))
      })
    ) {
      if (!(await host.waitForPresentation(session, signal)) || !current()) return undefined
      view = host.readProjected(session)
    }
    const hostContexts = new Set<number>()
    const inPlaceNodes = new Set<number>()
    const cuts = await capacityCuts(ctx, agent, view, undefined, retained, true, undefined, true, hostContexts, inPlaceNodes)
    if (!cuts || !current()) return undefined
    const hostContextInPrefix = [...hostContexts].some((seq) => nativePrefix.has(seq))
    const inPlaceInPrefix = [...inPlaceNodes].some((seq) => nativePrefix.has(seq))
    if (!hostContextInPrefix && !inPlaceInPrefix && !verified.some((seq) => nativePrefix.has(seq))) return undefined

    const measured = meter.measure(session)
    if (!cuts.length) {
      // An empty selection alone is inconclusive. Only skip Basic when the
      // verified history also proves that its prefix crosses host context.
      if (
        hostContextInPrefix &&
        sameSeqs(
          measured.nodes.map(({ seq }) => seq),
          surface
        )
      ) {
        throw noSafeHistoryRefusal()
      }
      return undefined
    }
    const costs = new Map<number, number>(measured.nodes.map(({ seq, tokens }) => [seq, tokens]))
    const prefixSeq = snapshot.visible[head].seq
    const userSeqs = snapshot.visible.filter(({ role }) => role === 'user').map(({ seq }) => seq)
    const readSources = (seqs: readonly number[]) => extractEvidence(session, seqs, signal)
    const readRetained = (seq: number) => extractRetainedUserEvidence(session, seq, signal)
    const users = await retainedUserEvidence(session, userSeqs, readSources, current, true, readRetained, offloaded)
    if (!users) return undefined
    const order = new Map<number, number>(snapshot.visible.map(({ seq }, index) => [seq, index]))
    const ranked = cuts
      .map((cut) => ({
        cut,
        tokens: cut.removed.reduce((sum, seq) => sum + (costs.get(seq) ?? 0), 0),
      }))
      .sort((left, right) => Number(right.cut.startSeq === prefixSeq) - Number(left.cut.startSeq === prefixSeq) || right.tokens - left.tokens)
    for (const { cut, tokens } of ranked) {
      if (!current()) return undefined
      if (!isTokenCount(tokens) || tokens === 0 || !canExitCapacityRange(ctx, agent, view, cut.removed, retained)) continue
      const handoff = await compileManualHandoff(session, cut, users, order, readSources, current)
      if (!handoff || !current()) continue
      const content = frameCheckpoint([{ type: 'text', text: handoff.text }])
      const price = meter.estimateMessage(createUserMessage({ source: { kind: 'user' }, content }))
      if (isTokenCount(price) && price < tokens && current()) return cut.removed.map(SessionSeq)
    }
    return undefined
  }

  function bind(agent: Agent): PolicyEngine | undefined {
    const engine = currentEngine(agent)
    const previous = bindings.get(agent)
    if (previous?.engine === engine) return engine
    release(agent)
    if (!engine) return undefined

    function canCommit(input: EngineInput, verified: readonly number[] = [], advance?: OwnedAdvance): boolean {
      if (input.agent !== agent || input.session !== agent.session || input.signal.aborted || currentEngine(agent) !== engine) return false
      if (!stillCurrent(input.proof, input.session, advance)) return false
      if (input.contentGeneration !== agent.session.surface.contentGeneration || !isDeepStrictEqual(input.surfaceSeqs, agent.session.surface.nodes))
        return false
      const proposal = pending.get(agent)
      if (
        input.trigger !== 'manual' &&
        (!proposal ||
          proposal.plan.trigger !== input.trigger ||
          proposal.plan.contentGeneration !== input.contentGeneration ||
          !isDeepStrictEqual(proposal.plan.shadowedSeqs, input.shadowedSeqs) ||
          !sameSelection(proposal.step.target, agent))
      )
        return false
      if (options.protects(agent, input.trigger === 'manual' ? [] : proposal?.step.admitted)) return false
      if (protectedRegion in input) {
        const region = (input as EngineInput & { readonly [protectedRegion]?: ProtectedRegion })[protectedRegion]
        const refusal = region && protectedHistoryRefusal(region.hostContext, region.inPlace)
        if (refusal) throw refusal
      }
      const locks = input.trigger === 'manual' ? manualLocks.get(agent) : proposal?.protectedSeqs
      if (
        !canExitCapacityRange(
          ctx,
          agent,
          proofView(ctx, agent, input),
          input.shadowedSeqs,
          [...options.retainedReadSeqs(agent), ...(locks ?? []), ...verified],
          proposal?.closed
        )
      )
        return false
      return true
    }

    const dispose = engine.bindPolicy(agent, {
      ...(options.verificationReads && { selectManual }),
      async prepareManual(input) {
        const recall = await options.recallPlan?.(agent, input.signal)
        if (options.recallPlan && !recall) throw new ManualCompactionError('changed', 'Contaxis could not verify the protected recall ranges')
        const verified = options.verificationReads ? await resolveVerificationLocks(agent, input.signal) : []
        if (!verified) throw new ManualCompactionError('changed', unresolvedVerification)
        const locks = [...(recall?.protectedSeqs ?? []), ...verified]
        const view = ctx.contaxisHost.readProjected(input.session)
        await verifyPresentedPages(ctx, agent, view, new Set([...options.retainedReadSeqs(agent), ...locks]))
        const inPlace = await inPlaceLocks(input.session, input.signal, offloadLookup(input.proof.snapshot))
        if (!inPlace) throw new ManualCompactionError('changed', 'Contaxis could not verify the in-place history locks')
        manualLocks.set(agent, [...locks, ...inPlace])
        // Measure the command's before state under the same maintenance
        // reservation as its matched candidate.
        const commandId = input.sourceCommandId
        if (commandId !== undefined && manualBudgets.has(commandId) && !(protectedRegion in input)) {
          manualBudgets.set(commandId, await measureUsage(agent, input.signal))
        }
      },
      canCommit,
      async compile(input, advance) {
        const current = () => advance?.()
        if (!canCommit(input, [], current())) return undefined
        let handoff = input.trigger === 'manual' ? undefined : pending.get(agent)?.handoff
        if (!handoff) {
          const order = new Map<number, number>(input.surfaceSeqs.map((seq, index) => [seq, index]))
          const start = order.get(input.shadowedSeqs[0])!
          const end = order.get(input.shadowedSeqs.at(-1)!)!
          const cut = surfaceCut(input.surfaceSeqs, start, end + 1, 'user-turn')
          const readSources = (seqs: readonly number[]) => extractEvidence(input.session, seqs, input.signal)
          const isCurrent = () => canCommit(input, [], current())
          const readRetained = (seq: number) => extractRetainedUserEvidence(input.session, seq, input.signal)
          const users = await retainedUserEvidence(input.session, cut.retained, readSources, isCurrent, true, readRetained, offloadLookup(input.proof.snapshot))
          if (!users) return undefined
          handoff = await compileManualHandoff(input.session, cut, users, order, readSources, isCurrent)
        }
        if (!handoff || !canCommit(input, [], current()) || !(await ctx.get('sessions')?.flush(input.session)) || !canCommit(input, [], current()))
          return undefined
        if (options.verificationReads) {
          const verified = await resolveVerificationLocks(agent, input.signal)
          if (!verified || !canCommit(input, verified, current())) {
            throw new ManualCompactionError('changed', 'Contaxis could not verify that the cut preserves the reads needed for verification')
          }
          if (input.trigger === 'manual') manualLocks.set(agent, [...(manualLocks.get(agent) ?? []), ...verified])
        }
        return { summary: [{ type: 'text', text: handoff.text }], rawOutput: handoff.rawOutput }
      },
      onAdopt(receipt) {
        manualLocks.delete(agent)
        adoptions.set(agent, receipt)
        if (receipt.durability === 'confirmed') blocked.delete(agent)
      },
      onFailure(failure) {
        if (failure.trigger === 'manual') manualLocks.delete(agent)
        if (failure.kind === 'unknown') blocked.set(agent, 'The last compaction outcome is unverified.')
        if (failure.kind === 'adopted-pending') blocked.set(agent, 'The last checkpoint is visible and still needs a durability check.')
      },
    })
    bindings.set(agent, { engine, dispose })
    return engine
  }

  ctx.effect(() => () => {
    for (const agent of bindings.keys()) release(agent)
  })
  ctx.on('agent/created', ({ agent }) => {
    bind(agent)
  })
  ctx.on('agent/disposed', ({ agent }) => release(agent))
  ctx.on(
    'system-prompt/assemble',
    async (input, assembly, next) => {
      const { agent, session, signal, toolStep } = assembly
      const complete = input.sections.find((section) => section.complete === true)
      const fixed = complete && { ...complete }
      const result = await next()
      if (agent && toolStep?.agent === agent && session === agent.session && signal && !signal.aborted && bindings.has(agent)) {
        // The host restores a registered complete section after middleware. Use one known
        // literal active section, without charging superseded journal system text.
        const sections = fixed ? [fixed] : result.sections
        captureRecallSystem(agent, signal, sections, result.variables)
        let systemText = ''
        for (const section of sections) {
          if (section.retire || (section.interpolate !== false && section.text.includes('{{'))) continue
          const text = section.text.trim()
          if (text.length > systemText.length) systemText = text
        }
        admissionPrompts.set(agent, { session, signal, systemText, tools: toolStep.declarations })
      }
      return result
    },
    { prepend: true }
  )
  ctx.on('session/event', (session, event) => {
    const agent = ctx.get('agents')?.get(session.id)
    if (!agent || agent.session !== session) return
    if (event.type === 'agent-preset/selected') bind(agent)
  })

  async function selectHistory(
    agent: Agent,
    step: CapacityStep | undefined,
    signal: AbortSignal,
    retained: readonly number[],
    budget: CapacityBudget,
    pressure: Extract<PressureDecision, { kind: 'evaluate' }>,
    current: () => boolean,
    verification?: VerificationLocks
  ) {
    const { session } = agent
    const view = ctx.contaxisHost.readProjected(session)
    let verificationSeqs: readonly number[] = []
    const verify =
      verification &&
      (async () => {
        const verified = await verification()
        if (verified) verificationSeqs = verified
        return verified
      })
    const inPlaceSeqs = new Set<number>()
    const cuts = await capacityCuts(ctx, agent, view, step, retained, pressure.hard, verify, false, undefined, inPlaceSeqs)
    if (!cuts || !current()) return undefined
    retained = [...retained, ...verificationSeqs]
    const meter = agent.ctx.get('tokenMeter')
    if (!meter || !view.snapshot) return undefined
    const { visible } = view.snapshot
    const offloaded = offloadLookup(view.snapshot)
    const positions = new Map<number, number>(visible.map(({ seq }, index) => [seq, index]))
    const prices = new Map(budget.measurement.nodes.map(({ seq, tokens }) => [seq, tokens]))
    const prefixStart = visible.find(({ role }) => role !== 'system' && role !== 'developer')?.seq
    const closed = cuts[0]?.closed
    const ordinary = cuts.filter((cut) => !cut.isolated)
    const prefix = ordinary.filter((cut) => cut.startSeq === prefixStart)
    const interior = ordinary.filter((cut) => cut.startSeq !== prefixStart)
    const sources = new Map<string, Promise<readonly HandoffSource[] | undefined>>()
    const readSources = (seqs: readonly number[]) => {
      const key = seqs.join(',')
      const cached = sources.get(key)
      if (cached) return cached
      const resolved = extractEvidence(session, seqs, signal)
      sources.set(key, resolved)
      return resolved
    }
    const retainedReads = new Map<number, Promise<readonly HandoffSource[] | undefined>>()
    const readRetained = (seq: number) => {
      const cached = retainedReads.get(seq)
      if (cached) return cached
      const resolved = extractRetainedUserEvidence(session, seq, signal)
      retainedReads.set(seq, resolved)
      return resolved
    }
    const surfaceSeqs = new Set(positions.keys())
    let surrounding: NonNullable<Awaited<ReturnType<typeof retainedUserEvidence>>> | undefined
    const around = async () => {
      if (!surrounding) {
        const read = await retainedUserEvidence(
          session,
          visible.filter(({ role }) => role === 'user').map(({ seq }) => seq),
          readSources,
          current,
          true,
          readRetained,
          offloaded
        )
        if (!read) return undefined
        surrounding = read
      }
      return surrounding
    }
    const history: HistoricalHandoff[] = []
    const possibleTail = ordinary.reduce((min, cut) => Math.min(min, positions.get(cut.endSeq) ?? visible.length), visible.length)
    const retainedUsers = await retainedUserEvidence(
      session,
      visible
        .slice(possibleTail + 1)
        .filter(({ role }) => role === 'user')
        .map(({ seq }) => seq),
      readSources,
      current,
      false,
      readRetained,
      offloaded
    )
    if (!retainedUsers) return undefined
    const { sources: userSources, uncertain } = retainedUsers
    const validateCut = async (cut: SafeCut) => {
      if (!current() || !canExitCapacityRange(ctx, agent, view, cut.removed, retained, closed) || !(await preservesRepresentatives(session, cut))) return false
      const after = positions.get(cut.endSeq)
      if (after === undefined || uncertain.some((seq) => (positions.get(seq) ?? -1) > after)) return false
      const tail = userSources.filter(({ seq }) => (positions.get(seq) ?? -1) > after)
      const nodes = new Set(cut.removed)
      const prior = history.filter((segment) => nodes.has(segment.seq))
      const priorSeqs = new Set(prior.map(({ seq }) => seq))
      const suffix = cut.removed.filter((seq) => !priorSeqs.has(seq))
      const fresh = suffix.length ? await readSources(suffix) : []
      if (!fresh || !current()) return false
      const exiting = [...prior.flatMap((segment) => segment.sources), ...fresh]
      if (crossesQuestionAnchor(exiting, tail, surfaceSeqs, nodes)) return false
      if (!tail.length) return current()
      return canSeparateHandoffSources(exiting, tail)
    }
    const validateInterior = async (cut: SafeCut) => {
      if (!current() || !canExitCapacityRange(ctx, agent, view, cut.removed, retained, closed) || !(await preservesRepresentatives(session, cut))) return false
      const aroundEvidence = await around()
      if (!aroundEvidence || !current()) return false
      const start = positions.get(cut.startSeq)!
      const end = positions.get(cut.endSeq)!
      const outside = (seq: number) => (positions.get(seq) ?? -1) < start || (positions.get(seq) ?? -1) > end
      if (aroundEvidence.uncertain.some(outside)) return false
      const nodes = new Set(cut.removed)
      if (visible.some((node) => node.sources.some((seq) => surfaceSeqs.has(seq) && nodes.has(seq) !== nodes.has(node.seq)))) return false
      const original = await readSources(cut.removed)
      if (!original || !current()) return false
      const sourcesAt = (batch: readonly CapacityNode[]) => batch.flatMap(({ seq }) => aroundEvidence.byNode.get(seq) ?? [])
      const earlier = sourcesAt(visible.slice(0, start))
      const later = sourcesAt(visible.slice(end + 1))
      return canIsolateHandoffSources(earlier, original, later) && !crossesQuestionAnchor(original, [...earlier, ...later], surfaceSeqs, nodes)
    }
    const assemble = (cuts: readonly CapacityCut[], history?: readonly HistoricalHandoff[], validate: (cut: SafeCut) => Promise<boolean> = validateCut) => {
      const latestEnd = cuts.reduce((max, cut) => Math.max(max, positions.get(cut.endSeq) ?? visible.length), -1)
      return assembleCapacityCut({
        budget,
        pressure,
        cuts,
        history,
        prices,
        signal,
        validateCut: validate,
        retainedSources: userSources.filter(({ seq }) => (positions.get(seq) ?? -1) > latestEnd),
        readSources: (cut) => readSources(cut.removed),
        priceHandoff: (text) => estimateCapacityHandoff(meter, text),
        isCurrent: current,
      })
    }
    if (prefix.length && prefixStart !== undefined) {
      const start = positions.get(prefixStart)!
      for (const node of visible.slice(start)) {
        if (node.role !== 'user' || node.replaced.length === 0) break
        const event = await readRecallEvent(session, node.seq)
        if (event?.type !== 'user/message' || event.data.source.kind !== 'compact-checkpoint') break
        const adopted = await readCompactionAdoption(session, node.seq)
        const source = await readSources([node.seq])
        const block = adopted?.summary.data.summary[0]
        if (!current() || !adopted?.end || adopted.end.data.error || adopted.summary.data.summary.length !== 1 || block?.type !== 'text' || !source)
          return undefined
        history.push({ seq: node.seq, text: block.text, rawOutput: adopted.summary.data.rawOutput, sources: source })
      }
    }
    const first = await assemble(prefix, history)
    const protectedSeqs = [...inPlaceSeqs]
    if (first.kind === 'selected') return { ...first, closed, verificationSeqs, inPlaceSeqs: protectedSeqs }
    if (first.kind === 'cancelled' || !current()) return first
    const later = interior.length ? await assemble(interior, undefined, validateInterior) : first
    if (later.kind === 'selected') return { ...later, closed, verificationSeqs, inPlaceSeqs: protectedSeqs }
    if (later.kind === 'cancelled' || !current()) return later

    const trials = isolatedTrials(
      cuts.filter((cut) => cut.isolated),
      visible,
      positions,
      prices,
      budget.U - Math.max(...pressure.limits)
    )
    if (!trials.length) return later
    const surroundingEvidence = await around()
    if (!surroundingEvidence) return undefined
    const isolated = await assembleCapacityCut({
      budget,
      pressure,
      cuts: trials,
      prices,
      signal,
      readSources: (cut) => readSources(cut.removed),
      priceHandoff: (text) => estimateCapacityHandoff(meter, text),
      isCurrent: current,
      async validateCut(cut) {
        const start = positions.get(cut.startSeq)!
        const end = positions.get(cut.endSeq)!
        const outside = (seq: number) => (positions.get(seq) ?? -1) < start || (positions.get(seq) ?? -1) > end
        if (surroundingEvidence.uncertain.some(outside) || !current() || !canExitCapacityRange(ctx, agent, view, cut.removed, retained)) return false
        const removed = new Set(cut.removed)
        if (visible.some((node) => node.sources.some((seq) => surfaceSeqs.has(seq) && removed.has(seq) !== removed.has(node.seq)))) return false
        if (!(await preservesRepresentatives(session, cut))) return false
        const original = await readSources(cut.removed)
        if (!original || !current()) return false
        const sourcesAt = (batch: readonly CapacityNode[]) => batch.flatMap(({ seq }) => surroundingEvidence.byNode.get(seq) ?? [])
        const earlier = sourcesAt(visible.slice(0, start))
        const later = sourcesAt(visible.slice(end + 1))
        return canIsolateHandoffSources(earlier, original, later) && !crossesQuestionAnchor(original, [...earlier, ...later], surfaceSeqs, removed)
      },
    })
    return isolated.kind === 'selected' ? { ...isolated, closed: undefined, verificationSeqs, inPlaceSeqs: protectedSeqs } : isolated
  }

  async function manageHistory(
    agent: Agent,
    step: CapacityStep,
    signal: AbortSignal,
    engine: PolicyEngine,
    budget: CapacityBudget,
    pressure: PressureDecision,
    trigger: CapacityTrigger,
    measure: () => Promise<CapacityBudget | undefined>,
    recall?: RecallPlan,
    verification?: VerificationLocks
  ): Promise<CapacityWork> {
    const { session } = agent
    const generation = session.surface.contentGeneration
    const owns = () =>
      !signal.aborted &&
      agent.session === session &&
      currentEngine(agent) === engine &&
      sameSelection(step.target, agent) &&
      !options.protects(agent, step.admitted)
    const current = () => owns() && session.seq === budget.measurement.logRevision && generation === session.surface.contentGeneration
    if (pressure.kind === 'keep') return { kind: 'kept', budget }
    if (pressure.kind !== 'evaluate' || !current()) return { kind: 'unverified', budget }
    const protectedSeqs = recall?.protectedSeqs ?? []
    const retained = [...options.retainedReadSeqs(agent), ...protectedSeqs]
    let selected = await selectHistory(agent, step, signal, retained, budget, pressure, current, verification)
    if (!selected || !current()) return { kind: 'unverified', budget }

    let floor: FirstPageFloor | undefined
    if (
      selected.kind === 'fallback' &&
      pressure.hard &&
      step.step > 1 &&
      trigger !== 'context-overflow' &&
      options.pageFirstResults &&
      options.previewFirstResults &&
      (!verification || hasPageCandidate(agent, step))
    ) {
      const verified = verification ? await verification() : []
      if (!verified || !current()) return { kind: 'unverified', budget }
      const pageLocks = [...retained, ...verified]
      floor = await options.previewFirstResults({
        agent,
        signal,
        budget,
        turn: step.turn,
        step: step.step,
        oldHistoryExhausted: true,
        canCommit: current,
        protectedSeqs: pageLocks,
        required: recall?.required,
      })
      if (!current()) return { kind: 'unverified', budget }
      // Paging alone takes precedence over a joint plan that would discard additional history.
      if (floor && budget.U - floor.savedTokens > budget.B) {
        const { savedTokens } = floor
        const limits = pressure.limits.map((limit) => limit + savedTokens)
        const jointPressure = { ...pressure, limits }
        selected = await selectHistory(agent, step, signal, [...pageLocks, ...floor.protectedSeqs], budget, jointPressure, current, verification)
        if (!selected || !current()) return { kind: 'unverified', budget }
        if (selected.kind === 'selected' && (!(await floor.confirm()) || !current())) return { kind: 'unverified', budget }
      }
    }
    if (selected.kind !== 'selected') return { kind: 'no-safe-cut', budget }
    const plan: CompactionPlan = {
      trigger,
      shadowedSeqs: selected.cut.removed,
      contentGeneration: generation,
      basis: JSON.stringify([step.turn, step.step, budget.pricingKey, pressure.limits, floor?.savedTokens]),
    }
    const proposal = {
      plan,
      handoff: selected.candidate.value,
      step,
      closed: selected.closed,
      protectedSeqs: [...protectedSeqs, ...selected.verificationSeqs, ...(floor?.protectedSeqs ?? []), ...selected.inPlaceSeqs],
    }
    pending.set(agent, proposal)
    try {
      const result = await engine.compactPlanned(agent, plan, signal)
      const adopted = adoptions.get(agent)
      if (!adopted || adopted.compactionId !== result.compactionId || adopted.durability !== 'confirmed' || !owns()) return { kind: 'unverified', budget }
      const after = await measure()
      const nodes = session.surface.nodes
      if (
        !after ||
        !owns() ||
        after.pricingKey !== budget.pricingKey ||
        session.seq !== after.measurement.logRevision ||
        session.surface.contentGeneration !== generation + 1 ||
        !nodes.includes(adopted.checkpointSeq) ||
        adopted.shadowedSeqs.some((seq) => nodes.includes(seq)) ||
        after.inputTokens >= budget.inputTokens
      ) {
        return { kind: 'unverified', budget: after ?? budget }
      }
      return { kind: 'adopted', budget: after }
    } catch {
      // A failed or partially applied operation never authorizes paging or retry.
      return { kind: 'unverified', budget }
    } finally {
      if (pending.get(agent) === proposal) pending.delete(agent)
    }
  }

  async function onStep(agent: Agent, step: CapacityStep, signal: AbortSignal) {
    if (signal.aborted) return
    const { session } = agent
    let conflict: LlmError | undefined
    let owns: (() => boolean) | undefined
    try {
      const engine = bind(agent)
      if (!engine) return
      owns = () => agent.session === session && currentEngine(agent) === engine && sameSelection(step.target, agent)
      const previous = session.requestHeader()?.config
      const switching = previous !== undefined && !sameRoute(previous, step.target)
      const refusal = (message: string) =>
        new LlmError(
          switching ? 'Cannot switch to ' + step.target.provider + '/' + step.target.model + ': ' + message : message,
          switching ? 'MODEL_SWITCH_COMPACTION_FAILED' : CONTEXT_WINDOW_EXCEEDED_CODE
        )
      const prompt = admissionPrompts.get(agent)
      admissionPrompts.delete(agent)
      const route = await resolveCapacityRoute(agent, signal, step.target, true)
      if (!route || signal.aborted || !owns()) return
      const floor = await measureAdmissionFloor(agent, route, step.admitted, prompt?.session === session && prompt.signal === signal ? prompt : undefined)
      if (signal.aborted || !owns()) return
      if (floor.fixed > route.window) {
        throw refusal(
          'The fixed request costs do not fit the selected context window. Select a larger model, reduce the output token limit, or reduce prompt and tool requirements.'
        )
      }
      if (floor.fixed + floor.largest > route.window) {
        throw refusal(
          'The user input does not fit the selected context window with required request costs. Shorten or split the input, or select a model with a larger context window.'
        )
      }
      const estimate = (recallTokens?: number, resolved?: CapacityRoute) =>
        measureCapacityBudget(
          {
            agent,
            signal,
            admitted: step.admitted,
            target: step.target,
            systemRebuildTokens: switchNoticeTokens(agent, previous, step),
            recallTokens,
          },
          resolved
        )
      const base = await estimate(undefined, route)
      if (!base || signal.aborted || !owns()) {
        if (!signal.aborted && owns()) admissionErrors.delete(agent)
        return
      }
      let recall = await options.recallPlan?.(agent, signal)
      if (options.recallPlan && !recall) {
        blocked.set(agent, 'Capacity planning could not verify the recall budget and its protected sources.')
      }
      const measure = () => estimate(recall?.recallTokens)
      const before = recall?.recallTokens ? await measure() : base
      if (!before || signal.aborted || !owns()) return
      const hard = before.U > before.B
      if (hard && step.step > 1 && options.protects(agent, step.admitted)) protectionErrors.set(agent, protectedWindowConflict)
      else protectionErrors.delete(agent)
      const noFit = () =>
        refusal(
          protectionErrors.get(agent) ??
            'The input and required history do not fit the selected context window, and no safe reduction is available. Shorten or split the input, or select a model with a larger context window.'
        )
      if (switching && hard) conflict = noFit()
      const samples = await growth.preview(agent, signal, step, base, step.admitted)
      // An explicit recall reserves space. Automatic recall locks its source while
      // selecting history and can spend only the headroom left by this admission.
      if (!options.recallPlan || recall) {
        const verification = verificationWindow(agent, signal)
        const recover = async (budget: CapacityBudget) => {
          const pressure = assessPressure(budget, samples)
          const result = await manageHistory(
            agent,
            step,
            signal,
            engine,
            budget,
            pressure,
            switching ? 'model-switch' : 'pressure',
            measure,
            recall,
            verification
          )
          let after = result.budget
          if (pressure.kind === 'evaluate' && pressure.hard && (result.kind === 'no-safe-cut' || (result.kind === 'adopted' && after.U > after.B))) {
            after = (await pageFirstResults(agent, step, signal, engine, after, measure, recall, verification)) ?? after
          }
          return { ...result, budget: after }
        }
        const { kind, budget: protectedBudget } = await recover(before)
        let budget = protectedBudget
        if (
          hard &&
          budget.U > budget.B &&
          kind !== 'unverified' &&
          !signal.aborted &&
          owns() &&
          session.seq === budget.measurement.logRevision &&
          recall?.releaseAutomatic?.()
        ) {
          recall = await options.recallPlan?.(agent, signal)
          if (recall) {
            const afterRelease = await measure()
            if (afterRelease && !signal.aborted && owns()) {
              budget = (await recover(afterRelease)).budget
            }
          }
        }
        if (budget.U <= budget.B) {
          conflict = undefined
          protectionErrors.delete(agent)
        }
      }
      if (hard && !conflict && owns() && floor.retained() > route.window) conflict = noFit()
    } catch (error) {
      if (error instanceof LlmError && (error.code === CONTEXT_WINDOW_EXCEEDED_CODE || error.code === 'MODEL_SWITCH_COMPACTION_FAILED')) conflict = error
      // An uncertain estimate does not become an admission veto.
    }
    signal.throwIfAborted()
    if (conflict && owns?.()) {
      admissionErrors.set(agent, conflict.message)
      // DSH returns the claimed messages when pre-step throws before step/start.
      throw conflict
    }
    admissionErrors.delete(agent)
  }

  async function pageFirstResults(
    agent: Agent,
    step: CapacityStep,
    signal: AbortSignal,
    engine: PolicyEngine,
    budget: CapacityBudget,
    measure: () => Promise<CapacityBudget | undefined>,
    recall?: RecallPlan,
    verification?: VerificationLocks
  ): Promise<CapacityBudget | undefined> {
    if (step.step <= 1 || !options.pageFirstResults || (verification && !hasPageCandidate(agent, step))) return undefined
    const { session } = agent
    const generation = session.surface.contentGeneration
    const canCommit = () =>
      !signal.aborted &&
      agent.session === session &&
      currentEngine(agent) === engine &&
      sameSelection(step.target, agent) &&
      !options.protects(agent, step.admitted) &&
      session.seq === budget.measurement.logRevision &&
      session.surface.contentGeneration === generation
    if (!canCommit()) return undefined
    const verified = verification ? await verification() : []
    if (!verified || !canCommit()) return undefined
    const result = await options.pageFirstResults({
      agent,
      signal,
      budget,
      turn: step.turn,
      step: step.step,
      oldHistoryExhausted: true,
      canCommit,
      protectedSeqs: [...options.retainedReadSeqs(agent), ...(recall?.protectedSeqs ?? []), ...verified],
      required: recall?.required,
    })
    if (result.kind === 'blocked') {
      if (result.reason === 'protected') protectionErrors.set(agent, protectedWindowConflict)
      else blocked.set(agent, 'First-result paging could not proceed (' + result.reason + ').')
    }
    if (result.kind !== 'paged') return undefined
    if (!result.durable) {
      blocked.set(agent, 'First-result pages are visible but their durability is unverified.')
      return undefined
    }
    const after = await measure()
    if (!signal.aborted && currentEngine(agent) === engine && after?.pricingKey === budget.pricingKey && after.inputTokens < budget.inputTokens) return after
  }

  async function canFitRecall(agent: Agent, recallTokens: number, protectedSeqs: readonly number[], signal: AbortSignal): Promise<boolean> {
    try {
      const engine = currentEngine(agent)
      const { session } = agent
      const selection = agent.model.current()
      if (!engine || !selection || signal.aborted) return false
      const budget = await measureCapacityBudget({ agent, signal, admitted: [], target: selection, recallTokens })
      const generation = session.surface.contentGeneration
      const current = () =>
        !signal.aborted &&
        agent.session === session &&
        currentEngine(agent) === engine &&
        sameSelection(selection, agent) &&
        session.seq === budget?.measurement.logRevision &&
        session.surface.contentGeneration === generation
      if (!budget || !current()) return false
      if (budget.U <= budget.B) return true
      const pressure = assessPressure(budget, [])
      if (pressure.kind !== 'evaluate' || options.protects(agent, [])) return false
      const locks = [...options.retainedReadSeqs(agent), ...protectedSeqs]
      const result = await selectHistory(agent, undefined, signal, locks, budget, pressure, current, verificationWindow(agent, signal))
      return result?.kind === 'selected' && current()
    } catch {
      return false
    }
  }

  async function recoverOverflow({ agent, session, signal, turn, step, header, attemptSeq }: OverflowAttempt): Promise<boolean> {
    const engine = bindings.get(agent)?.engine
    if (!engine || session.seq !== attemptSeq + 1 || currentEngine(agent) !== engine) return false
    if (step > 1 && options.protects(agent, [])) {
      protectionErrors.set(agent, protectedWindowConflict)
      return false
    }
    const position = { turn, step, admitted: [], target: header.config }
    const recall = await options.recallPlan?.(agent, signal)
    if (options.recallPlan && !recall) return false
    const measure = () => measureCapacityBudget({ agent, signal, admitted: [], target: header.config, tools: header.tools ?? [], phase: 'request-error' })
    const before = await measure()
    if (!before || session.seq !== attemptSeq + 1 || currentEngine(agent) !== engine) return false
    const pressure = assessPressure(before, [], 'overflow')
    const result = await manageHistory(
      agent,
      position,
      signal,
      engine,
      before,
      pressure,
      'context-overflow',
      measure,
      recall,
      verificationWindow(agent, signal)
    )
    return result.kind === 'adopted' && result.budget.U <= result.budget.B
  }

  installOverflowRecovery(ctx, (agent) => bindings.get(agent)?.engine === currentEngine(agent) && bindings.has(agent), recoverOverflow)

  async function compact({ agent, signal, commandId }: CommandInvocation): Promise<CommandResult> {
    try {
      const engine = bind(agent)
      if (!engine) return { kind: 'error', text: 'Capacity management is unavailable in this preset.' }
      manualBudgets.set(commandId, undefined)
      const result = await engine.compactNow(agent, signal, commandId)
      if (!result) return { kind: 'success', text: 'No compactable history yet.' }
      const summary = 'Compacted ' + result.shadowedSeqs.length + ' history items (~' + result.shadowedTokenCount + ' tokens).'
      const adoption = adoptions.get(agent)
      const before = manualBudgets.get(commandId)
      if (!before || !adoption || adoption.compactionId !== result.compactionId) return { kind: 'success', text: summary }
      const expected = before.measurement.nodes.map(({ seq }) => seq)
      const start = expected.indexOf(result.shadowedSeqs[0])
      if (start < 0 || !sameSeqs(expected.slice(start, start + result.shadowedSeqs.length), result.shadowedSeqs)) return { kind: 'success', text: summary }
      expected.splice(start, result.shadowedSeqs.length, SessionSeq(adoption.checkpointSeq))
      const after = await measureUsage(agent, signal)
      const comparable =
        after &&
        before.pricingKey === after.pricingKey &&
        before.B === after.B &&
        sameSeqs(
          after.measurement.nodes.map(({ seq }) => seq),
          expected
        )
      return {
        kind: 'success',
        text: comparable ? summary + '\n' + formatConversationBudgetUsage({ used: after.U, limit: after.B }, { used: before.U, limit: before.B }) : summary,
      }
    } catch (error) {
      if (signal.aborted) return { kind: 'error', text: 'Compaction cancelled.' }
      if (error instanceof ManualCompactionError) return { kind: 'error', text: formatManualCompactionFailure(error) }
      throw error
    } finally {
      manualBudgets.delete(commandId)
    }
  }

  async function measureUsage(agent: Agent, signal: AbortSignal): Promise<CapacityBudget | undefined> {
    try {
      if (!currentEngine(agent) || signal.aborted) return undefined
      const selection = agent.model.current()
      if (!selection) return undefined
      const budget = await measureCapacityBudget({ agent, signal, admitted: [], target: selection, systemRebuildTokens: 0 })
      if (!budget || budget.B <= 0) return undefined
      return budget
    } catch {
      return undefined
    }
  }

  return {
    onStep,
    canFitRecall,
    compact,
    async usage(agent: Agent, signal: AbortSignal): Promise<{ used: number; limit: number } | undefined> {
      const budget = await measureUsage(agent, signal)
      if (budget) return { used: budget.U, limit: budget.B }
    },
    status(agent: Agent) {
      if (!currentEngine(agent)) return 'Capacity management blocked: controlled engine unavailable.'
      const adopted = adoptions.get(agent)
      const issue = admissionErrors.get(agent) ?? protectionErrors.get(agent) ?? blocked.get(agent)
      if (issue) return issue
      return adopted
        ? 'Capacity management ready. Latest checkpoint #' + adopted.checkpointSeq + ' (' + adopted.durability + ').'
        : 'Capacity management ready.'
    },
  }
}
