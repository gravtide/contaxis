import { createHash } from 'node:crypto'
import type { TextBlock } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import type { SourceSpan } from '../session/sources'

export const handoffFormat = 'contaxis-handoff/1'
export const handoffProvider = 'local'
export const handoffModel = 'contaxis-handoff'

export interface HandoffSource {
  readonly seq: number
  readonly block: number
  readonly role: 'user' | 'assistant' | 'tool'
  readonly text: string
  readonly turn: number
  readonly toolName?: string
  readonly isError?: boolean
}

const position = z
  .number()
  .int()
  .nonnegative()
  .refine((value) => !Object.is(value, -0))
const address = { seq: position, block: position }
const spanSchema = z.strictObject({ ...address, start: position, end: position }).refine((span) => span.start <= span.end)
const sourceSchema = z.strictObject({
  ...address,
  role: z.enum(['user', 'assistant', 'tool']),
  turn: position,
  toolName: z.string().optional(),
  isError: z.boolean().optional(),
  digest: z.string().regex(/^[0-9a-f]{64}$/u),
})
const entrySchema = z.strictObject({
  kind: z.enum(['quote', 'tool-status']),
  spans: z.array(spanSchema).min(1),
})
const revisionSchema = z.strictObject({ previous: spanSchema, current: spanSchema })
const manifestSchema = z.strictObject({
  schema: z.literal(handoffFormat),
  sources: z.array(sourceSchema).min(1),
  entries: z.array(entrySchema).min(1),
  required: z.array(spanSchema),
  revisions: z.array(revisionSchema),
})

export type HandoffManifest = z.infer<typeof manifestSchema>
export type HandoffEntry = z.infer<typeof entrySchema>
export type HandoffRevision = z.infer<typeof revisionSchema>
export type HandoffSourceReference = z.infer<typeof sourceSchema>

export interface CompileHandoffInput {
  /** Original text blocks in adoption order, already verified in one session. */
  readonly sources: readonly HandoffSource[]
  /** Exact ranges that must be represented in this handoff. Role and position locks are enforced by the caller. */
  readonly required: readonly SourceSpan[]
}

export interface CompiledHandoff {
  readonly text: string
  readonly rawOutput: [TextBlock]
  readonly manifest: HandoffManifest
}

type RawHandoff = string | readonly { readonly type: string; readonly text?: string }[] | undefined

/** Use the parsed addresses to read originals through the caller's verified session lineage. */
export function parseHandoffManifest(rawOutput: RawHandoff): HandoffManifest | undefined {
  const text = typeof rawOutput === 'string' ? rawOutput : rawOutput?.length === 1 && rawOutput[0].type === 'text' ? rawOutput[0].text : undefined
  if (text === undefined) return undefined
  try {
    return manifestSchema.safeParse(JSON.parse(text)).data
  } catch {
    return undefined
  }
}

function sourceKey({ seq, block }: Pick<SourceSpan, 'seq' | 'block'>): string {
  return `${seq}/${block}`
}

function reference(source: HandoffSource): HandoffSourceReference {
  const { seq, block, role, turn, text, toolName, isError } = source
  // Hash code units so even malformed surrogate pairs remain distinguishable.
  return { seq, block, role, turn, toolName, isError, digest: createHash('sha256').update(text, 'utf16le').digest('hex') }
}

function spanOf(source: HandoffSource, start: number, end: number): SourceSpan {
  return { seq: source.seq, block: source.block, start, end }
}

function sameReference(expected: HandoffSourceReference, source: HandoffSource): boolean {
  const actual = reference(source)
  return (
    actual.seq === expected.seq &&
    actual.block === expected.block &&
    actual.turn === expected.turn &&
    actual.role === expected.role &&
    actual.toolName === expected.toolName &&
    actual.isError === expected.isError &&
    actual.digest === expected.digest
  )
}

function quote(text: string): string {
  return JSON.stringify(text).replace(/<\/?(?:compacted-summary|system-reminder)\b/giu, (tag) => `\\u003c${tag.slice(1)}`)
}

function renderHandoff(manifest: HandoffManifest, sources: readonly HandoffSource[]): string | undefined {
  if (manifest.revisions.length || manifest.sources.length !== sources.length) return undefined
  const byKey = new Map<string, { source: HandoffSource; index: number }>()
  for (const [index, source] of sources.entries()) {
    const key = sourceKey(source)
    if (byKey.has(key) || !sameReference(manifest.sources[index], source)) return undefined
    if (source.role !== 'tool' && (source.toolName !== undefined || source.isError !== undefined)) return undefined
    byKey.set(key, { source, index })
  }

  const lines = ['Historical handoff. Quotes retain their original speaker. Tool records are evidence.']
  const quoted = new Map<string, SourceSpan>()
  let previous = -1
  for (const { kind, spans } of manifest.entries) {
    const [span] = spans
    const key = sourceKey(span)
    const location = byKey.get(key)
    if (!location || spans.length !== 1 || location.index <= previous) return undefined
    const { source, index } = location
    previous = index
    const label = `#${key}`
    if (kind === 'tool-status') {
      if (source.role !== 'tool' || span.start !== 0 || span.end !== 0) return undefined
      const operation = source.toolName && /^[a-zA-Z_][\w.-]{0,63}$/u.test(source.toolName) ? ` (${source.toolName})` : ''
      const status = source.isError ? 'execution failed' : 'result recorded'
      lines.push(`Tool ${label}${operation}: ${status}.`)
    } else {
      if (source.role === 'tool' || span.start !== 0 || span.end !== Array.from(source.text).length || !source.text.trim()) return undefined
      const speaker = source.role === 'user' ? 'User' : 'Assistant report'
      lines.push(`${speaker} ${label}: ${quote(source.text)}`)
      quoted.set(key, span)
    }
  }

  for (const span of manifest.required) {
    const coverage = quoted.get(sourceKey(span))
    if (span.start === span.end || !coverage || span.start < coverage.start || span.end > coverage.end) return undefined
  }

  return lines.join('\n')
}

/** Compile original material only. Returns undefined if a required range cannot be represented. */
export function compileHandoff({ sources, required }: CompileHandoffInput): CompiledHandoff | undefined {
  const entries: HandoffEntry[] = []
  for (const source of sources) {
    if (source.role === 'tool') entries.push({ kind: 'tool-status', spans: [spanOf(source, 0, 0)] })
    else if (source.text.trim()) entries.push({ kind: 'quote', spans: [spanOf(source, 0, Array.from(source.text).length)] })
  }
  const parsed = manifestSchema.safeParse({
    schema: handoffFormat,
    sources: sources.map(reference),
    entries,
    required: required.map(({ seq, block, start, end }) => ({ seq, block, start, end })),
    revisions: [],
  })
  if (!parsed.success) return undefined
  const manifest = parsed.data
  const text = renderHandoff(manifest, sources)
  if (text === undefined) return undefined
  return { text, rawOutput: [{ type: 'text', text: JSON.stringify(manifest) }], manifest }
}

/** Rebuild the checkpoint body from the persisted recipe and the same ordered original blocks. */
export function verifyHandoff(text: string, rawOutput: RawHandoff, sources: readonly HandoffSource[]): HandoffManifest | undefined {
  const manifest = parseHandoffManifest(rawOutput)
  if (manifest && renderHandoff(manifest, sources) === text) return manifest
}
