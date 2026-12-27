import type { Message } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import type { HandoffSource } from '../compaction/handoff'
import type { SourceSpan } from '../session/sources'

export const historyToolName = 'contaxis_recall'

const position = z
  .int()
  .nonnegative()
  .refine((value) => !Object.is(value, -0))
export const historySpan = z
  .strictObject({
    seq: position,
    block: position,
    start: position,
    end: position,
  })
  .refine(({ seq, start, end }) => start < end && Number.isSafeInteger(seq + 1))

/** Provenance written in the actual result's tool-private metadata. */
export const historyTransfer = z.strictObject({
  kind: z.literal(historyToolName),
  version: z.literal(1),
  session: z.strictObject({
    id: z.string(),
    createdAt: position,
    version: position,
    cwd: z.string().optional(),
    isSeeded: z.boolean(),
    inheritedEventCount: position,
  }),
  checkpointSeq: position,
  returned: historySpan,
  next: historySpan.nullable(),
})

export type HistoryTransfer = z.infer<typeof historyTransfer>

/** A local handoff cannot fulfill an exact original tool-text obligation. */
export function requiredToolSpans(sources: readonly HandoffSource[], required: readonly SourceSpan[]): readonly SourceSpan[] {
  const toolBlocks = new Set(sources.filter(({ role }) => role === 'tool').map(({ seq, block }) => `${seq}/${block}`))
  return required.filter(({ seq, block }) => toolBlocks.has(`${seq}/${block}`))
}

/** Original block indexes survive excluded non-text blocks. */
export function extractTextBlocks(message: Message, source: Omit<HandoffSource, 'block' | 'text'>): HandoffSource[] {
  return message.content.flatMap((block, index) => {
    if (block.type !== 'text' || block.text.length === 0) return []
    return [{ ...source, block: index, text: block.text }]
  })
}
