import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolResultMessage } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { formatRecallSpan } from '../../recovery/recall'
import { subtractSourceSpans, type ScopedSourceSpan, type SourceSpan } from '../../session/sources'
import type { RecallInspection } from './automatic-recall-position'
import type { CapacityBudget } from '../capacity/capacity-budget'
import { assessAutomaticRecallBudget, recallTokenDelta, unknownRecallBudget, type RecallPrice } from './recall-budget'

type Replace = Extract<RecallInspection, { kind: 'replace' }>

interface RecallSlice {
  readonly span: SourceSpan
  readonly text: string
}

export interface RecallWrite extends RecallPrice {
  readonly prepared: Replace
  readonly tool: ToolDefinition
  readonly added: readonly SourceSpan[]
  readonly slices: readonly RecallSlice[]
}

export function recallDifference(reference: ScopedSourceSpan, prepared: Replace, prior?: RecallWrite) {
  return subtractSourceSpans(reference, [...prepared.visible, ...(prior?.added ?? []).map((span) => ({ session: reference.session, span }))])
}

async function readSlices({ original }: Replace, ranges: readonly SourceSpan[]): Promise<RecallSlice[] | undefined> {
  const slices: RecallSlice[] = []
  for (const span of ranges) {
    const text = await original.read(span)
    if (text === undefined) return undefined
    slices.push({ span, text })
  }
  return slices
}

/** The new spans already exclude all prior coverage. Join adjacent new text in original order. */
function joinSlices(pieces: readonly RecallSlice[]): RecallSlice[] {
  const slices: RecallSlice[] = []
  for (const slice of [...pieces].sort((left, right) => left.span.block - right.span.block || left.span.start - right.span.start)) {
    const previous = slices.at(-1)
    if (previous && previous.span.block === slice.span.block && previous.span.end === slice.span.start) {
      slices[slices.length - 1] = {
        span: { ...previous.span, end: slice.span.end },
        text: previous.text + slice.text,
      }
    } else slices.push(slice)
  }
  return slices
}

function renderRecall({ original, message }: Replace, slices: readonly RecallSlice[]): ToolResultMessage {
  const content = [...message.content]
  const time = new Date(original.event.time).toISOString()
  for (const { span, text } of slices) {
    content.push({ type: 'text', text: '\nHistorical tool evidence from ' + original.call.data.name + ' at ' + time + ', ' + formatRecallSpan(span) + ':\n' })
    content.push({ type: 'text', text })
  }
  return { ...message, content }
}

export async function recallMessage(prepared: Replace, ranges: readonly SourceSpan[]): Promise<ToolResultMessage | undefined> {
  const slices = await readSlices(prepared, ranges)
  if (slices) return renderRecall(prepared, slices)
}

export async function extendRecall(agent: Agent, prepared: Replace, ranges: readonly SourceSpan[], prior?: RecallWrite): Promise<RecallWrite | undefined> {
  const tool = agent.ctx.get('tools')?.get(prepared.original.call.data.name, agent)
  if (!tool || (prior && prior.tool !== tool)) return undefined
  const incoming = await readSlices(prepared, ranges)
  if (!incoming) return undefined
  const slices = joinSlices([...(prior?.slices ?? []), ...incoming])
  const after = renderRecall(prepared, slices)
  return { prepared, tool, before: prepared.message, after, added: slices.map(({ span }) => span), slices }
}

export function withRecallWrite(prior: ReadonlyMap<number, RecallWrite>, write: RecallWrite) {
  return new Map(prior).set(write.prepared.current.seq, write)
}

/** Price the full merged render against the live request, reusing an unchanged blocked increment. */
export async function extendAutomaticRecall(
  agent: Agent,
  prepared: Replace,
  gaps: readonly SourceSpan[],
  planned: Map<number, RecallWrite>,
  base: CapacityBudget | undefined,
  blockedPrices: Map<string, number>,
  current: () => boolean
): Promise<{ readonly reason: string; readonly gaps: readonly SourceSpan[] } | undefined> {
  const prior = planned.get(prepared.current.seq)
  if (!base || agent.session.seq !== base.measurement.logRevision) return { reason: unknownRecallBudget.reason, gaps }

  const used = recallTokenDelta(agent, [...planned.values()])
  if (used === undefined) return { reason: unknownRecallBudget.reason, gaps }
  const key = JSON.stringify([base.pricingKey, prepared.current.seq, prior?.added, gaps])
  const known = blockedPrices.get(key)
  if (known !== undefined) {
    const assessment = assessAutomaticRecallBudget(base, used + known)
    if (assessment.kind !== 'fits') return { reason: assessment.reason, gaps }
  }

  const write = await extendRecall(agent, prepared, gaps, prior)
  if (!current() || base.measurement.logRevision !== agent.session.seq) return
  if (!write) return { reason: 'The exact source range or its tool access could not be verified.', gaps }
  const tokens = recallTokenDelta(agent, [...withRecallWrite(planned, write).values()])
  if (tokens === undefined) return { reason: unknownRecallBudget.reason, gaps }

  const assessment = assessAutomaticRecallBudget(base, tokens)
  if (assessment.kind === 'fits') {
    planned.set(prepared.current.seq, write)
    return
  }
  blockedPrices.set(key, tokens - used)
  if (blockedPrices.size > 24) blockedPrices.delete(blockedPrices.keys().next().value!)
  return { reason: assessment.reason, gaps }
}
