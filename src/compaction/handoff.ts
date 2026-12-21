import { createHash } from 'node:crypto'
import type { TextBlock } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import type { SourceSpan } from '../session/sources'
import { countCodePoints, projectToolEvidence } from './handoff-tool'

const initialHandoffFormat = 'contaxis-handoff/1'
export const handoffFormat = 'contaxis-handoff/2'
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
  schema: z.enum([initialHandoffFormat, handoffFormat]),
  sources: z.array(sourceSchema).min(1),
  entries: z.array(entrySchema).min(1),
  required: z.array(spanSchema),
  revisions: z.array(revisionSchema),
})

export type HandoffManifest = z.infer<typeof manifestSchema>
/** Tool-status spans locate the input to a field projection. They convey no verbatim tool coverage. */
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

/** Use the parsed addresses to read originals through the caller's verified session lineage. */
export function parseHandoffManifest(rawOutput: unknown): HandoffManifest | undefined {
  const text =
    typeof rawOutput === 'string'
      ? rawOutput
      : Array.isArray(rawOutput) && rawOutput.length === 1 && rawOutput[0]?.type === 'text'
        ? rawOutput[0].text
        : undefined
  if (typeof text !== 'string') return undefined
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

function quote(text: string, initial: boolean): string {
  const escaped = JSON.stringify(text).replace(/<\/?(?:compacted-summary|system-reminder)\b/giu, (tag) => `\\u003c${tag.slice(1)}`)
  return initial ? escaped : escaped.replace(/[\u0085\u2028\u2029]/gu, (separator) => `\\u${separator.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

const explicitCorrection =
  /^(?:Correction: replace my earlier instruction "([^"\r\n]+)" with "[^"\r\n]+"\.?|更正[：:]把我之前的要求“([^”\r\n]+)”改为“[^”\r\n]+”。?)$/iu
const correctionPrefix = /^(?:correction|更正|修订)[:：]/iu

function findRevisions(sources: readonly HandoffSource[]) {
  const seen = new Map<string, SourceSpan | undefined>()
  const revisions: HandoffRevision[] = []
  const uncertain = new Set<string>()
  for (const source of sources) {
    if (source.role !== 'user') continue
    const current = spanOf(source, 0, countCodePoints(source.text))
    const correction = explicitCorrection.exec(source.text)
    if (correction) {
      const previous = seen.get(correction[1] ?? correction[2])
      if (previous && previous.seq < current.seq) revisions.push({ previous, current })
      else uncertain.add(sourceKey(source))
    } else if (correctionPrefix.test(source.text)) uncertain.add(sourceKey(source))
    // A repeat establishes another event. It leaves a text-only predecessor reference ambiguous.
    seen.set(source.text, seen.has(source.text) ? undefined : current)
  }
  return { revisions, uncertain }
}

const bareProgress = /^(?:(?:still )?(?:working|checking|processing|running)|(?:正在|仍在)(?:处理|检查|运行))? *(?:\.{3,}|…+)$/iu

/** Compile original material only. Returns undefined if a required range cannot be represented. */
export function compileHandoff(input: CompileHandoffInput): CompiledHandoff | undefined {
  return compileVersion(input, handoffFormat)
}

function compileVersion({ sources, required }: CompileHandoffInput, schema: HandoffManifest['schema']): CompiledHandoff | undefined {
  const initial = schema === initialHandoffFormat
  const entries: HandoffEntry[] = []
  const references: HandoffSourceReference[] = []
  const quoted = new Map<string, SourceSpan>()
  const seen = new Set<string>()
  const protectedKeys = new Set(required.map(sourceKey))
  const { revisions, uncertain } = findRevisions(initial ? [] : sources)
  const lastReport = new Map<number, number>()
  if (!initial) {
    for (const [index, source] of sources.entries()) {
      if (source.role === 'assistant' && source.text.trim() && !bareProgress.test(source.text.trim())) lastReport.set(source.turn, index)
    }
  }
  const superseded = new Map<string, string[]>()
  for (const { previous, current } of revisions) {
    const key = sourceKey(previous)
    const later = superseded.get(key) ?? []
    later.push(`#${sourceKey(current)}`)
    superseded.set(key, later)
  }
  const lines = [
    initial
      ? 'Historical handoff. Quotes retain their original speaker. Tool records are evidence.'
      : 'Historical handoff. Quotes retain their original speaker. Resolve unclear revisions from source.',
  ]
  let prior: HandoffSource | undefined
  for (const [index, source] of sources.entries()) {
    const key = sourceKey(source)
    if (seen.has(key) || (source.role !== 'tool' && (source.toolName !== undefined || source.isError !== undefined))) return undefined
    seen.add(key)
    references.push(reference(source))
    if (source.role === 'tool') {
      const { detail, spans } = projectToolEvidence(source, initial ? 'status-only' : 'evidence')
      lines.push(`Tool #${key}${detail}`)
      entries.push({ kind: 'tool-status', spans })
    } else if (initial ? source.text.trim() : source.text.length) {
      if (source.role === 'assistant' && bareProgress.test(source.text.trim()) && (lastReport.get(source.turn) ?? -1) > index && !protectedKeys.has(key)) {
        prior = undefined
        continue
      }
      const span = spanOf(source, 0, countCodePoints(source.text))
      const speaker = source.role === 'user' ? 'User' : 'Assistant report'
      const later = superseded.get(key)
      const revision = later ? ` (superseded by ${later.join(', ')})` : uncertain.has(key) ? ' (revision target unverified)' : ''
      const last = entries.at(-1)
      if (
        !initial &&
        source.role === 'assistant' &&
        prior?.role === 'assistant' &&
        source.seq === prior.seq &&
        source.turn === prior.turn &&
        source.text === prior.text &&
        last?.kind === 'quote'
      ) {
        // One assistant message can repeat a text block. Keep the quote and every original address.
        last.spans.push(span)
        lines[lines.length - 1] = `${speaker} ${last.spans.map((part) => `#${sourceKey(part)}`).join(', ')}: ${quote(source.text, initial)}`
      } else {
        lines.push(`${speaker} #${key}${revision}: ${quote(source.text, initial)}`)
        entries.push({ kind: 'quote', spans: [span] })
      }
      quoted.set(key, span)
    }
    prior = source
  }

  for (const span of required) {
    const coverage = quoted.get(sourceKey(span))
    if (span.start === span.end || !coverage || span.start < coverage.start || span.end > coverage.end) return undefined
  }

  const parsed = manifestSchema.safeParse({
    schema,
    sources: references,
    entries,
    required: required.map(({ seq, block, start, end }) => ({ seq, block, start, end })),
    revisions,
  })
  if (!parsed.success) return undefined
  const manifest = parsed.data
  return { text: lines.join('\n'), rawOutput: [{ type: 'text', text: JSON.stringify(manifest) }], manifest }
}

/** Rebuild the checkpoint body from the persisted recipe and the same ordered original blocks. */
export function verifyHandoff(text: string, rawOutput: unknown, sources: readonly HandoffSource[]): HandoffManifest | undefined {
  const manifest = parseHandoffManifest(rawOutput)
  if (!manifest) return undefined
  const compiled = compileVersion({ sources, required: manifest.required }, manifest.schema)
  if (compiled?.text === text && compiled.rawOutput[0].text === JSON.stringify(manifest)) return manifest
}
