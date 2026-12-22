import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session, SessionEvent } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { isDeepStrictEqual } from 'node:util'
import { renderResultPage } from '../../context/paging'
import { matchesLogExcerpt } from '../../context/pruning'
import { readTargetSpan } from '../../recovery/need'
import { readOriginalCall, readRecallEvent } from '../../recovery/recall'
import type { VisibleNode } from '../../session/projection'
import { sessionKeyFromHeader } from '../../session/session-log'
import { subtractSourceSpans } from '../../session/sources'
import { availableHistoryTool } from '../recall/history-tool'
import { loadReadIdentity } from '../local/read-identity'
import type { ContaxisObserver } from '../observe/observer'
import { readToolReplacement, type ToolReplacementSource } from '../local/tool-replacement'

type View = ReturnType<ContaxisObserver['read']>
type Receipt = NonNullable<ReturnType<View['presented']['get']>>
type Result = SessionEvent<'tool/result'>

interface VerifiedPage {
  readonly receipt: Receipt
  readonly sourceTool: ToolDefinition
  readonly historyTool: ToolDefinition
}

// Proofs belong to the live session object's exact surface. Reopening drops all
// of them. A subsequent matched successful request may re-establish delivery.
const verified = new WeakMap<Session, { readonly generation: number; readonly pages: ReadonlyMap<number, VerifiedPage> }>()
const readIdentities = new WeakMap<Context, ReturnType<typeof loadReadIdentity>>()

export function hasPresentedPage(agent: Agent, view: View, seq: number): boolean {
  const proof = verified.get(agent.session)
  const page = proof?.pages.get(seq)
  if (!page || proof?.generation !== agent.session.surface.contentGeneration || !isDeepStrictEqual(page.receipt, view.presented.get(seq))) return false
  const tools = agent.ctx.get('tools')
  try {
    return availableHistoryTool(agent) === page.historyTool && tools?.get(page.sourceTool.name, agent) === page.sourceTool
  } catch {
    return false
  }
}

interface Replacement {
  readonly result: Result
  readonly proof: ToolReplacementSource
}

/** Read each immediate parent so the initial renderer determines the release rules. */
async function replacementChain(session: Session, result: Result, proof: ToolReplacementSource): Promise<readonly Replacement[] | undefined> {
  const chain: Replacement[] = [{ result, proof }]
  let current = result
  while (current.surfaceOp !== 'append' && current.surfaceOp.startSeq !== proof.originalSeq) {
    if (chain.length > 64) return undefined
    const previous = await readRecallEvent(session, current.surfaceOp.startSeq)
    if (previous?.type !== 'tool/result' || previous.seq >= current.seq) return undefined
    const verified = await readToolReplacement(session, previous)
    if (!verified || verified.originalSeq !== proof.originalSeq || verified.representativeSeq !== undefined) return undefined
    chain.push({ result: previous, proof: verified })
    current = previous
  }
  if (current.surfaceOp !== 'append' && current.sourceEventSeqs?.length === 1 && current.data.message.content.length === 1) return chain
}

function completePageDerivative(session: Session, original: Result, points: readonly string[], source: ToolReplacementSource): boolean {
  const key = sessionKeyFromHeader(session.header, session.inheritedEventCount)
  const originalSpan = { seq: original.seq, block: 0, start: 0, end: points.length }
  const missing = subtractSourceSpans(
    { session: key, span: originalSpan },
    source.retained.map((span) => ({ session: key, span }))
  )
  return missing?.length === 0
}

/** A derivative of a delivered log excerpt may add evidence to its verified omissions. */
function appendOnlyExcerpt(chain: readonly Replacement[]): boolean {
  return chain.slice(0, -1).every(({ result, proof }, index) => {
    const previous = chain[index + 1]
    const previousContent = previous.result.data.message.content
    const content = result.data.message.content
    const spans = previous.proof.retained
    if (
      proof.retained.length <= spans.length ||
      content.length !== previousContent.length + 2 * (proof.retained.length - spans.length) ||
      !isDeepStrictEqual(content.slice(0, previousContent.length), previousContent) ||
      !isDeepStrictEqual(proof.retained.slice(0, spans.length), spans)
    )
      return false
    const coverage = [...spans]
    for (const range of proof.retained.slice(spans.length)) {
      if (coverage.some((span) => span.block === range.block && span.start < range.end && range.start < span.end)) return false
      coverage.push(range)
    }
    return true
  })
}

async function verifyPage(
  agent: Agent,
  node: VisibleNode,
  receipt: Receipt,
  historyTool: ToolDefinition,
  sourceTool: ToolDefinition
): Promise<VerifiedPage | undefined> {
  const { session } = agent
  const page = await readRecallEvent(session, node.seq)
  if (page?.type !== 'tool/result' || page.surfaceOp === 'append' || page.data.message.isError !== false || page.seq >= receipt.replySeq) return undefined
  const source = await readToolReplacement(session, page)
  if (!source || source.representativeSeq !== undefined || source.retained.length < 2) return undefined

  const original = await readRecallEvent(session, source.originalSeq)
  if (original?.type !== 'tool/result' || original.surfaceOp !== 'append' || original.data.message.content.length !== 1) return undefined
  const block = original.data.message.content[0]
  if (block.type !== 'text') return undefined
  const call = await readOriginalCall(session, original.seq, original.sourceEventSeqs, original.data.message.toolCallId)
  if (call?.data.name !== 'read' || call.data.turn !== page.data.turn || call.data.step !== page.data.step) return undefined

  const chain = await replacementChain(session, page, source)
  const first = chain?.at(-1)
  const initial = first?.result.data.message.content[0]
  if (!chain || !first || initial?.type !== 'text') return undefined
  const points = Array.from(block.text)
  const rendered = renderResultPage(original.seq, points, first.proof.retained)
  if (rendered?.omitted.length && rendered.text === initial.text) {
    // M3 pages require a full original after subsequent recall derivatives.
    if (chain.length > 1 && !completePageDerivative(session, original, points, source)) return undefined
  } else {
    if (!appendOnlyExcerpt(chain) || !verifiedLogExcerpt(original, block.text, first, initial.text)) return undefined
  }
  const reply = await readRecallEvent(session, receipt.replySeq)
  if (
    reply?.type !== 'assistant/message' ||
    reply.surfaceOp !== 'append' ||
    reply.data.interrupted ||
    reply.data.turn !== receipt.key.turn ||
    reply.data.step !== receipt.key.step ||
    reply.data.turn < page.data.turn ||
    (reply.data.turn === page.data.turn && reply.data.step <= page.data.step)
  )
    return undefined
  return { receipt, sourceTool, historyTool }
}

function verifiedLogExcerpt(original: Result, text: string, first: Replacement, rendered: string): boolean {
  const { meta, message, error } = original.data
  if (
    error ||
    message.isError !== false ||
    !meta ||
    typeof meta !== 'object' ||
    !('path' in meta) ||
    typeof meta.path !== 'string' ||
    !readTargetSpan({ path: meta.path, first: 1, last: 1 }, original.seq, meta, text)
  )
    return false
  return matchesLogExcerpt(original.seq, text, first.proof.retained, rendered)
}

/** Refresh proof from the exact visible result, its verified gaps and a matched, successful M1 receipt. */
export async function verifyPresentedPages(ctx: Context, agent: Agent, view: View, retained: ReadonlySet<number>): Promise<void> {
  const { session } = agent
  const generation = session.surface.contentGeneration
  const { snapshot } = view
  if (!snapshot || snapshot.uncertain) return
  try {
    const historyTool = availableHistoryTool(agent)
    if (!historyTool || !snapshot.visible.some((node) => node.role === 'tool' && node.replaced.length === 1 && view.presented.has(node.seq))) return
    let identity = readIdentities.get(ctx)
    if (!identity) readIdentities.set(ctx, (identity = loadReadIdentity()))
    const sourceTool = (await identity)?.(ctx, agent)
    if (!sourceTool || session.surface.contentGeneration !== generation) return
    const pages = new Map<number, VerifiedPage>()
    const existing = verified.get(session)
    for (const node of snapshot.visible) {
      if (
        node.role !== 'tool' ||
        node.replaced.length !== 1 ||
        retained.has(node.seq) ||
        node.replaced.some((seq) => retained.has(seq)) ||
        node.sources.some((seq) => retained.has(seq))
      )
        continue
      const receipt = view.presented.get(node.seq)
      if (!receipt || receipt.complete) continue
      const previous = existing?.generation === generation ? existing.pages.get(node.seq) : undefined
      const page = previous && hasPresentedPage(agent, view, node.seq) ? previous : await verifyPage(agent, node, receipt, historyTool, sourceTool)
      if (session.surface.contentGeneration !== generation) return
      if (page) pages.set(node.seq, page)
    }
    verified.set(session, { generation, pages })
  } catch {
    // Unreadable provenance or an unavailable tool cannot authorize release.
  }
}
