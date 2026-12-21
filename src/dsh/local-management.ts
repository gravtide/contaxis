import { symbols, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { FileSystem } from '@deepseek-ai/dsh-fs'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { planDuplicate, planLogExcerpt, type ReadCandidate } from '../context/pruning'
import { requestsOriginalRetention } from '../context/retention'
import type { SessionSnapshot } from '../session/projection'
import type { RequestKey } from '../session/requests'
import { sessionKeyFromHeader } from '../session/session-log'
import { readSourceSpan, sameSessionKey, type SourceSpan } from '../session/sources'
import type { ContaxisObserver } from './observer'
import { loadReadIdentity } from './read-identity'
import { createReadObserver, type CompleteRead, type ReadBinding, type ReadObservation } from './read-observation'
import { restoreReadRetention, type RestoredReadRetention } from './read-retention'
import { matchesToolReplacementPrice, readToolReplacement, replaceToolResult } from './tool-replacement'

type ToolResult = SessionEvent<'tool/result'>
type View = ReturnType<ContaxisObserver['read']>

interface ManagedSession {
  readonly agent: Agent
  readonly fs: FileSystem
  readonly binding: ReadBinding
  readonly representativeBySeq: Map<number, number | null>
  readonly retainedReads: Set<number>
  retainingTurn?: number
  pendingRetention?: RequestKey & { readonly ids: ReadonlySet<UserMessage['id']>; entered: boolean }
  processed?: number
  evaluated?: { readonly readSeq: number; readonly generation: number; readonly writeEpoch: number }
}

interface AdmittedStep extends RequestKey {
  readonly messages: readonly UserMessage[]
}

interface ProposedReplacement {
  readonly current: ToolResult
  readonly representative?: ToolResult
  readonly retained: readonly SourceSpan[]
  readonly text: string
}

async function toolEvent(session: Session, seq: number): Promise<ToolResult | undefined> {
  const events = await session.readEvents(SessionLogOffset(seq), SessionLogOffset(seq + 1))
  const [event] = events
  if (events.length === 1 && event?.type === 'tool/result' && event.seq === seq) return event
}

function fileSystemOf(ctx: Context): FileSystem | undefined {
  const fs = ctx.get('fs') as (FileSystem & { readonly [symbols.original]?: FileSystem }) | undefined
  return fs?.[symbols.original] ?? fs
}

function estimateResult(meter: TokenMeter, event: ToolResult): (text: string) => number {
  return (text) => meter.estimateMessage({ ...event.data.message, content: [{ type: 'text', text }] })
}

function scope(read: CompleteRead): string {
  return JSON.stringify([read.scope.presetRevision, read.scope.fileSystem, read.writeEpoch])
}

function sameRead(left: CompleteRead, right: CompleteRead): boolean {
  return (
    left.targetKey === right.targetKey &&
    left.version === right.version &&
    left.writeEpoch === right.writeEpoch &&
    left.scope.presetRevision === right.scope.presetRevision &&
    left.scope.fileSystem === right.scope.fileSystem &&
    isDeepStrictEqual(left.arguments, right.arguments)
  )
}

function retainPreviousBatch(member: ManagedSession, records: readonly ReadObservation[]): void {
  const latest = records.at(-1)
  if (latest?.kind !== 'complete') return
  for (let i = records.length - 1; i >= 0; i--) {
    const read = records[i]
    if (read.kind !== 'complete' || read.targetKey !== latest.targetKey || !isDeepStrictEqual(read.scope, latest.scope)) break
    member.retainedReads.add(read.seq)
  }
}

function pendingRetention(agent: Agent): boolean {
  return agent.inbox.nextStep.some(requestsOriginalRetention) || agent.inbox.nextTurn.some(requestsOriginalRetention)
}

function presented(view: View, read: CompleteRead): boolean {
  const receipt = view.presented.get(read.seq)
  return receipt?.complete === true && receipt.original.some(({ span }) => isDeepStrictEqual(span, read.source.span))
}

async function original(session: Session, snapshot: SessionSnapshot, read: CompleteRead): Promise<ToolResult | undefined> {
  if (read.seq < session.inheritedEventCount || !sameSessionKey(read.session, snapshot.key) || !sameSessionKey(read.source.session, snapshot.key))
    return undefined
  const node = snapshot.visible.find(({ seq }) => seq === read.seq)
  if (node?.role !== 'tool' || node.empty || node.replaced.length) return undefined
  const event = await toolEvent(session, read.seq)
  if (
    !event ||
    event.surfaceOp !== 'append' ||
    event.data.message.source.callId !== read.callId ||
    event.data.message.id !== node.messageId ||
    event.data.message.isError ||
    event.data.error ||
    event.sourceEventSeqs?.length !== 1 ||
    event.sourceEventSeqs[0] !== read.callSeq
  )
    return undefined
  const { span } = read.source
  const block = event.data.message.content[0]
  if (
    event.data.message.content.length !== 1 ||
    block?.type !== 'text' ||
    span.seq !== event.seq ||
    span.block !== 0 ||
    span.start !== 0 ||
    readSourceSpan({ session: snapshot.key, seq: event.seq, block: 0, text: block.text }, read.source) !== block.text
  )
    return undefined
  return event
}

function candidate(event: ToolResult, read: CompleteRead, view: View): ReadCandidate | undefined {
  const block = event.data.message.content[0]
  if (block?.type !== 'text') return undefined
  return {
    seq: read.seq,
    callId: read.callId,
    scope: scope(read),
    targetKey: read.targetKey,
    version: read.version,
    argumentsKey: JSON.stringify(read.arguments),
    text: block.text,
    presented: presented(view, read),
    protected: false,
  }
}

async function visibleRepresentatives(
  session: Session,
  snapshot: SessionSnapshot,
  cache: ManagedSession['representativeBySeq']
): Promise<ReadonlySet<number> | undefined> {
  const protectedNodes = new Set<number>()
  for (const node of snapshot.visible) {
    if (node.role !== 'tool' || !node.replaced.length) continue
    if (!cache.has(node.seq)) {
      const event = await toolEvent(session, node.seq)
      if (!event) return undefined
      const source = await readToolReplacement(session, event)
      if (!source) {
        // Foreign native prices need no Contaxis representative. An unreadable Contaxis price is ambiguous.
        const [price] = await session.readEvents(SessionLogOffset(event.seq - 1), SessionLogOffset(event.seq))
        if (!matchesToolReplacementPrice(event, price) || 'contaxisReplacement' in price.data) return undefined
      }
      cache.set(node.seq, source?.representativeSeq ?? null)
    }
    const representative = cache.get(node.seq)
    if (representative != null) protectedNodes.add(representative)
  }
  return protectedNodes
}

async function propose(
  session: Session,
  view: View,
  snapshot: SessionSnapshot,
  records: readonly ReadObservation[],
  latest: CompleteRead,
  protectedNodes: ReadonlySet<number>,
  meter: TokenMeter
): Promise<ProposedReplacement | 'settled' | undefined> {
  if (!snapshot.visible.some(({ seq }) => seq === latest.seq)) return 'settled'
  const latestEvent = await original(session, snapshot, latest)
  const newest = latestEvent && candidate(latestEvent, latest, view)
  if (!latestEvent || !newest) return undefined
  let pendingPresentation = !newest.presented

  // A barrier or any change of object, version, arguments or write epoch ends this run.
  for (let index = records.length - 2; index >= 0; index--) {
    const earlier = records[index]
    if (earlier.kind !== 'complete' || !sameRead(earlier, latest)) break
    if (!snapshot.visible.some(({ seq }) => seq === earlier.seq)) break
    const current = await original(session, snapshot, earlier)
    const older = current && candidate(current, earlier, view)
    if (!current || !older) return undefined
    if (older.text !== newest.text) break
    if (protectedNodes.has(earlier.seq)) continue
    if (!older.presented) {
      pendingPresentation = true
      continue
    }
    const result = planDuplicate(older, newest, estimateResult(meter, current))
    if (result) return { current, representative: latestEvent, retained: [], text: result.text }
  }
  const excerpt = !protectedNodes.has(latest.seq) && planLogExcerpt(newest, estimateResult(meter, latestEvent))
  if (excerpt) return { current: latestEvent, retained: excerpt.retained, text: excerpt.text }
  if (!pendingPresentation) return 'settled'
}

/** Install once in the managed preset; the caller runs it only for an admitted pre-step. */
export function createLocalManagement(ctx: Context, canManage: (agent: Agent) => boolean, canObserve: (agent: Agent) => boolean = canManage) {
  const presetRevision = randomUUID()
  const fileSystem = randomUUID()
  const members = new WeakMap<Session, ManagedSession>()
  const restored = new WeakMap<Session, RestoredReadRetention>()
  const replays = new WeakMap<Session, Promise<void>>()
  const windows = new WeakMap<Session, number>()
  const writing = new WeakSet<Session>()
  const suspended = new WeakSet<Session>()
  const mutations = new WeakSet<object>()
  const readIdentity = loadReadIdentity()
  let resolveRead: Awaited<typeof readIdentity>
  let active = true
  let readDefinition: ToolDefinition | undefined
  let files: FileSystem | undefined

  function ownership(agent: Agent): boolean {
    return active && ctx.get('agents')?.get(agent.session.id) === agent && canObserve(agent)
  }

  function restore(agent: Agent, signal?: AbortSignal): Promise<void> | undefined {
    const { session } = agent
    if (!session.firstLifecycleSeq || restored.has(session) || !ownership(agent)) return undefined
    const existing = replays.get(session)
    if (existing) return existing
    const replay = restoreReadRetention(session, signal)
      .then((state) => {
        if (state && agent.session === session && ownership(agent)) restored.set(session, state)
      })
      .finally(() => replays.delete(session))
    replays.set(session, replay)
    return replay
  }

  function bindingOf(agent: Agent): ReadBinding | undefined {
    const member = members.get(agent.session)
    if (member?.agent !== agent || !ownership(agent) || fileSystemOf(ctx) !== member.fs || fileSystemOf(agent.ctx) !== member.fs) return undefined
    if (resolveRead?.(ctx, agent) === member.binding.readDefinition) return member.binding
  }

  const reader = createReadObserver(bindingOf)
  ctx.effect(() => () => {
    active = false
    reader.dispose()
  })
  // DSH awaits created listeners before exposing a resumed Agent to commands or the driver.
  ctx.on('agent/created', async ({ agent, signal }) => {
    await restore(agent, signal)
    return undefined
  })
  ctx.on('tools/execute', reader.observeDispatch)
  ctx.on('tools/result', (exec, result) => {
    reader.onToolResult(exec, result)
    if (mutations.delete(exec)) reader.invalidateFileSystem(fileSystem)
    return undefined
  })
  ctx.on('fs/observed', (target, observation, actor) => {
    if (actor && mutations.has(actor)) reader.invalidateFileSystem(fileSystem)
    reader.onFileObservation(target, observation, actor)
  })
  // File tools emit intent before attempting a mutation. Observe without changing its decision.
  function mutationIntent<T>(_target: unknown, actor: object | undefined, next: () => T): Promise<Awaited<T>> {
    if (actor) mutations.add(actor)
    reader.invalidateFileSystem(fileSystem)
    return Promise.resolve(next())
  }
  ctx.on('fs/write-intent', mutationIntent)
  ctx.on('fs/edit-intent', mutationIntent)
  ctx.on('fs/delete-intent', mutationIntent)
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start' || event.type === 'step/end') windows.set(session, event.seq)
    if (event.type === 'turn/end') windows.delete(session)
    const member = members.get(session)
    if (!member) return
    reader.onEvent(member.agent, session, event)

    const staged = member.pendingRetention
    if (event.type === 'step/start' && staged && staged.turn === event.data.turn && staged.step === event.data.step) staged.entered = true
    if (
      event.type === 'user/message' &&
      event.surfaceOp === 'append' &&
      staged?.entered &&
      staged.ids.has(event.data.id) &&
      requestsOriginalRetention(event.data)
    ) {
      const records = reader.read(member.agent)
      if (records.length) retainPreviousBatch(member, records)
      else for (const seq of restored.get(session)?.previousBatch ?? []) member.retainedReads.add(seq)
      member.retainingTurn = staged.turn
      member.pendingRetention = undefined
    }
    if (event.type === 'step/end' && member.retainingTurn === event.data.turn) {
      // The read observer has already closed this group. Pin only its exact result events.
      const records = reader.read(member.agent)
      for (let i = records.length - 1; i >= 0; i--) {
        const read = records[i]
        if (read.turn !== event.data.turn || read.step !== event.data.step) break
        if (read.kind === 'complete') member.retainedReads.add(read.seq)
      }
    }
    if (event.type === 'turn/end') {
      member.retainingTurn = undefined
      member.pendingRetention = undefined
    }
  })
  ctx.on('session/disposed', (session) => {
    members.delete(session)
    restored.delete(session)
    replays.delete(session)
    windows.delete(session)
    reader.release(session)
  })

  function protects(agent: Agent, input: readonly UserMessage[] = []): boolean {
    const member = members.get(agent.session)
    return (
      (agent.session.firstLifecycleSeq > 0 && !restored.has(agent.session) && ownership(agent)) ||
      (member?.agent === agent && member.retainingTurn !== undefined) ||
      pendingRetention(agent) ||
      input.some(requestsOriginalRetention)
    )
  }

  function retainedReadSeqs(agent: Agent): readonly number[] {
    const member = members.get(agent.session)
    const saved = restored.get(agent.session)?.protectedSeqs ?? []
    return member?.agent === agent ? [...saved, ...member.retainedReads] : saved
  }

  async function manage(agent: Agent, signal: AbortSignal, step?: AdmittedStep): Promise<void> {
    const { session } = agent
    if (signal.aborted || writing.has(session) || suspended.has(session)) return
    const window = windows.get(session)
    if (window === undefined) return
    let adoptionStarted = false
    try {
      const replay = restore(agent, signal)
      if (replay) await replay
      if (!resolveRead) resolveRead = await readIdentity
      if (!resolveRead || signal.aborted || windows.get(session) !== window || writing.has(session) || suspended.has(session) || !ownership(agent)) return
      const fs = fileSystemOf(ctx)
      const definition = resolveRead(ctx, agent)
      if (!fs || !definition) return
      files ??= fs
      readDefinition ??= definition
      if (fs !== files || definition !== readDefinition) return
      let member = members.get(session)
      if (!member) {
        member = { agent, fs, binding: { presetRevision, fileSystem, readDefinition }, representativeBySeq: new Map(), retainedReads: new Set() }
        members.set(session, member)
      }
      const binding = bindingOf(agent)
      if (!binding) return
      if (step && member.retainingTurn !== step.turn) {
        const ids = new Set(step.messages.filter(requestsOriginalRetention).map(({ id }) => id))
        if (ids.size > 0) {
          member.pendingRetention = { turn: step.turn, step: step.step, ids, entered: false }
          return
        }
      }
      if (protects(agent) || !canManage(agent) || member.processed === window) return
      member.processed = window
      writing.add(session)

      const latest = reader.latest(agent)
      const writeEpoch = reader.currentWriteEpoch(agent)
      if (latest?.kind !== 'complete' || latest.writeEpoch !== writeEpoch) return
      const generation = session.surface.contentGeneration
      const evaluation = { readSeq: latest.seq, generation, writeEpoch }
      if (isDeepStrictEqual(member.evaluated, evaluation)) return

      const meter = ctx.get('tokenMeter')
      const sessions = ctx.get('sessions')
      const persistence = ctx.get('sessionPersistence')
      const host = ctx.get('contaxisHost')
      if (
        !meter ||
        !sessions ||
        !persistence ||
        !host ||
        sessions.get(session.id) !== session ||
        agent.ctx.get('sessionPersistence')?.identity !== persistence.identity
      )
        return
      const view = host.read(session)
      const { snapshot } = view
      if (!snapshot || snapshot.uncertain) return
      const seq = session.seq
      const valid = () =>
        !signal.aborted &&
        agent.session === session &&
        windows.get(session) === window &&
        bindingOf(agent) === binding &&
        canManage(agent) &&
        !protects(agent) &&
        session.seq === seq &&
        session.surface.contentGeneration === generation &&
        reader.currentWriteEpoch(agent) === writeEpoch &&
        ctx.get('sessionPersistence')?.identity === persistence.identity

      const representatives = await visibleRepresentatives(session, snapshot, member.representativeBySeq)
      if (!representatives || !valid()) return
      const protectedReads = new Set([...representatives, ...retainedReadSeqs(agent)])
      const proposal = await propose(session, view, snapshot, reader.read(agent), latest, protectedReads, meter)
      if (proposal === 'settled') {
        if (valid()) member.evaluated = evaluation
        return
      }
      if (!proposal || !valid() || !(await sessions.flush(session)) || !valid()) return
      // Verify the exact originals on a read handle after the live writer's durability barrier.
      const readerHandle = await persistence.open(session.id, 'read', { signal })
      try {
        if (!sameSessionKey(snapshot.key, sessionKeyFromHeader(readerHandle.header, readerHandle.inheritedEventCount))) return
        for (const event of [proposal.current, proposal.representative]) {
          if (!event) continue
          const stored = await readerHandle.read(event.seq, 1, { signal })
          if (stored.events.length !== 1 || !isDeepStrictEqual(stored.events[0], event)) return
        }
      } finally {
        await readerHandle.close()
      }
      const currentSnapshot = host.read(session).snapshot
      if (
        !currentSnapshot ||
        currentSnapshot.uncertain ||
        currentSnapshot.revision !== snapshot.revision ||
        !sameSessionKey(currentSnapshot.key, snapshot.key) ||
        !currentSnapshot.visible.some((node) => node.seq === proposal.current.seq) ||
        (proposal.representative && !currentSnapshot.visible.some((node) => node.seq === proposal.representative?.seq)) ||
        !valid()
      )
        return

      adoptionStarted = true
      const result = replaceToolResult(session, meter, {
        current: proposal.current,
        content: [{ type: 'text', text: proposal.text }],
        expectedGeneration: generation,
        originalSeq: proposal.current.seq,
        representativeSeq: proposal.representative?.seq,
        retained: proposal.retained,
      })
      if (!result && session.seq === seq) return
      if (!result || !session.surface.nodes.includes(result.seq) || session.surface.nodes.includes(proposal.current.seq) || !(await sessions.flush(session))) {
        suspended.add(session)
      } else if (session.surface.contentGeneration === generation + 1 && reader.currentWriteEpoch(agent) === writeEpoch) {
        member.evaluated = { ...evaluation, generation: generation + 1 }
      }
    } catch {
      // Loss of observation or persistence must never reject the normal model step.
      if (adoptionStarted) suspended.add(session)
    } finally {
      writing.delete(session)
    }
  }

  return Object.assign(manage, { protects, retainedReadSeqs })
}
