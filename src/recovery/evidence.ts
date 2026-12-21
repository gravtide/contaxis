import type { Message } from '@deepseek-ai/dsh-llm'
import type { HandoffSource } from '../compaction/handoff'
import type { SourceSpan } from '../session/sources'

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
