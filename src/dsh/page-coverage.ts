import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { isDeepStrictEqual } from 'node:util'
import { renderResultPage } from '../context/paging'
import { historyToolName } from '../recovery/evidence'
import { readOriginalCall, readRecallEvent } from '../recovery/recall'
import type { VisibleNode } from '../session/projection'
import { loadReadIdentity } from './read-identity'
import type { ContaxisObserver } from './observer'
import { readToolReplacement } from './tool-replacement'

type View = ReturnType<ContaxisObserver['read']>
type Receipt = NonNullable<ReturnType<View['presented']['get']>>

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
    return tools?.get(historyToolName, agent) === page.historyTool && tools.get(page.sourceTool.name, agent) === page.sourceTool
  } catch {
    return false
  }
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
  // Only a direct, lossless-to-verify page of the original can use this
  // exception. A duplicate, generic excerpt or subsequent recall has its own contract.
  if (
    !source ||
    source.representativeSeq !== undefined ||
    source.originalSeq !== page.surfaceOp.startSeq ||
    source.retained.length < 2 ||
    page.sourceEventSeqs?.length !== 1 ||
    page.data.message.content.length !== 1 ||
    page.data.message.content[0].type !== 'text'
  )
    return undefined

  const original = await readRecallEvent(session, source.originalSeq)
  if (original?.type !== 'tool/result' || original.surfaceOp !== 'append' || original.data.message.content.length !== 1) return undefined
  const block = original.data.message.content[0]
  if (block.type !== 'text') return undefined
  const rendered = renderResultPage(original.seq, Array.from(block.text), source.retained)
  if (!rendered?.omitted.length || rendered.text !== page.data.message.content[0].text) return undefined
  const call = await readOriginalCall(session, original.seq, original.sourceEventSeqs, original.data.message.toolCallId)
  if (call?.data.name !== 'read' || call.data.turn !== page.data.turn || call.data.step !== page.data.step) return undefined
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

/** Refresh proof from the exact visible page, its verified gaps and a matched, successful M1 receipt. */
export async function verifyPresentedPages(ctx: Context, agent: Agent, view: View, retained: ReadonlySet<number>): Promise<void> {
  const { session } = agent
  const generation = session.surface.contentGeneration
  const { snapshot } = view
  if (!snapshot || snapshot.uncertain) return
  try {
    const historyTool = agent.ctx.get('tools')?.get(historyToolName, agent)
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
