import type { TextBlock } from '@deepseek-ai/dsh-llm'

// Framing written by the supported DSH basic compaction backend.
export const checkpointOpening =
  'This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.\n\n<compacted-summary>'
export const checkpointClosing = '</compacted-summary>'

export function frameCheckpoint(summary: readonly TextBlock[]): TextBlock[] {
  return [{ type: 'text', text: checkpointOpening }, ...summary, { type: 'text', text: checkpointClosing }]
}
