import type { Context } from '@deepseek-ai/cordis'
import { compactCheckpointSource, CompactionId, ManualCompactionError, toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction'
import { createUserMessage, errorChain } from '@deepseek-ai/dsh-llm'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import { randomUUID } from 'node:crypto'
import { isTokenCount } from '../../context/budget'
import { handoffModel, handoffProvider } from '../../compaction/handoff'
import type { EngineInput, LocalSummary } from './engine-policy'

import { frameCheckpoint } from './engine-checkpoint'

/** A later seed marks the end of a previous driver's maintenance ownership. */
function hasOpenCompaction(input: EngineInput) {
  const { session } = input
  const closed = new Map<CompactionId, SessionEvent<'compaction/end'>['data']>()
  for (let seq = session.seq - 1; seq >= 0; seq--) {
    const event = session.eventAt(SessionSeq(seq))
    if (!event) return true
    if (event.type === 'session/end-seed') break
    if (event.type === 'compaction/end') closed.set(event.data.compactionId, event.data)
    if (event.type === 'compaction/start') {
      const end = closed.get(event.data.compactionId)
      if (!end || end.turn !== event.data.turn || end.sourceCommandId !== event.data.sourceCommandId) return true
    }
  }
  return false
}

/** The selected idle range has no native adjustable entry in the supported DSH version. */
export async function commitManualCompaction(
  ctx: Context,
  input: EngineInput,
  compiled: LocalSummary,
  validate: () => void,
  canCommit: (start: { readonly seq: SessionSeq; readonly compactionId: CompactionId }) => boolean
) {
  const { session, shadowedSeqs, sourceCommandId, signal } = input
  const start = shadowedSeqs[0]
  const end = shadowedSeqs[shadowedSeqs.length - 1]
  const meter = ctx.get('tokenMeter')
  if (!meter || !toolPairingBalancedBefore(session, start) || !toolPairingBalancedAfter(session, end)) {
    throw new ManualCompactionError('changed', 'The manual compaction boundaries could not be verified')
  }
  const measurement = meter.measure(session)
  const ledger = new Map(measurement.nodes.map((node) => [node.seq, node]))
  let shadowedTokenCount = 0
  let routeTokens = 0
  for (const seq of shadowedSeqs) {
    const cost = ledger.get(seq)
    if (!cost || !isTokenCount(cost.heuristicTokens) || !isTokenCount(cost.tokens))
      throw new ManualCompactionError('changed', 'The selected manual range has no verified price')
    shadowedTokenCount += cost.heuristicTokens
    routeTokens += cost.tokens
  }

  const compactionId = CompactionId(randomUUID())
  const lifecycle = { compactionId, ...(sourceCommandId !== undefined && { sourceCommandId }), turn: null }
  const checkpoint = createUserMessage({
    source: compactCheckpointSource(compactionId, sourceCommandId),
    content: frameCheckpoint(compiled.summary),
  })
  const checkpointTokens = meter.estimateMessage(checkpoint)
  if (!isTokenCount(checkpointTokens) || !isTokenCount(routeTokens) || checkpointTokens >= routeTokens) {
    throw new ManualCompactionError('summary', 'The manual checkpoint would not reduce the request')
  }
  if (hasOpenCompaction(input)) throw new ManualCompactionError('busy', 'A compaction transaction is already open for this session')
  validate()
  const startEvent = session.append('compaction/start', lifecycle)
  let result
  let failure: { cause: unknown } | undefined
  try {
    signal.throwIfAborted()
    if (
      session.seq !== startEvent.seq + 1 ||
      session.surface.contentGeneration !== input.contentGeneration ||
      !canCommit({ seq: startEvent.seq, compactionId })
    ) {
      throw new ManualCompactionError('changed', 'The manual compaction surface changed at commit')
    }
    const summary = {
      summary: [...compiled.summary],
      rawOutput: [...compiled.rawOutput],
      compactionId,
      ...(sourceCommandId !== undefined && { sourceCommandId }),
      provider: handoffProvider,
      model: handoffModel,
      shadowedRange: { start, end },
      shadowedSeqs: [...shadowedSeqs],
      shadowedTokenCount,
    }
    const summarySeq = SessionSeq(startEvent.seq + 1)
    const events = session.append([
      ['compaction/summary', summary],
      [
        'user/message',
        checkpoint,
        { surfaceOp: { op: 'replace', startSeq: start, endSeq: end }, sourceEventSeqs: [startEvent.seq, summarySeq, ...shadowedSeqs] },
      ],
      ['compaction/end', lifecycle],
    ])
    result = { ...summary, startSeq: startEvent.seq, summarySeq: events[0].seq, endSeq: events[2].seq }
  } catch (cause) {
    try {
      session.append('compaction/end', { ...lifecycle, error: errorChain(cause) })
    } catch (closeError) {
      throw new ManualCompactionError('commit', 'The manual compaction could not close its transaction', { cause: closeError })
    }
    failure = { cause }
  }
  const flushed = await ctx
    .get('sessions')
    ?.flush(session)
    .catch(() => false)
  signal.throwIfAborted()
  if (failure) {
    if (failure.cause instanceof ManualCompactionError) throw failure.cause
    throw new ManualCompactionError('commit', 'The manual checkpoint could not be applied', { cause: failure.cause })
  }
  if (!flushed || !result) throw new ManualCompactionError('persistence', 'The manual checkpoint could not be saved')
  return result
}
