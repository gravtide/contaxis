import { createHash } from 'node:crypto'
import type { TextBlock } from '@deepseek-ai/dsh-llm'
import { z } from 'zod'
import { decisionRevisions, projectDecisionEffects, type DecisionEffect, type DecisionSource, type QuestionConfirmation } from '../session/decisions'
import type { SourceSpan } from '../session/sources'
import { countCodePoints, isQuestionTool, projectToolEvidence, questionReference, questionTimeline, renderQuestion, reportedJob } from './handoff-tool'

const initialHandoffFormat = 'contaxis-handoff/1'
const previousHandoffFormat = 'contaxis-handoff/2'
const consolidatedFormat = 'contaxis-handoff/3'
export const handoffFormat = 'contaxis-handoff/4'
export const handoffProvider = 'local'
export const handoffModel = 'contaxis-handoff'

export type HandoffSource = DecisionSource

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
const questionSource = sourceSchema.extend({
  replayOf: position.optional(),
  question: z
    .strictObject({
      callSeq: position,
      resultSeq: position,
      form: z.enum(['immediate', 'pending', 'late']),
      digest: sourceSchema.shape.digest,
    })
    .optional(),
})
const decisionEntry = entrySchema.extend({ kind: z.enum(['quote', 'tool-status', 'question']) })
const revisionSchema = z.strictObject({ previous: spanSchema, current: spanSchema })
const effectShape = { scope: spanSchema, value: spanSchema, basis: spanSchema }
const effectSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.enum(['current', 'uncertain']), ...effectShape }),
  z.strictObject({ status: z.enum(['superseded', 'revoked']), ...effectShape, endedBy: spanSchema }),
])
const manifestFields = {
  sources: z.array(sourceSchema).min(1),
  entries: z.array(entrySchema).min(1),
  required: z.array(spanSchema),
  revisions: z.array(revisionSchema),
}
const legacySchema = z.strictObject({ schema: z.enum([initialHandoffFormat, previousHandoffFormat]), ...manifestFields })
// Original /3 recipes have no marker. Preserve that rendering in rebuilt and packed segments.
const reviewRanges = z.literal(true).optional()
const segmentSchema = z.strictObject({
  end: position,
  template: z.enum([initialHandoffFormat, previousHandoffFormat, 'rebuild', 'compact']),
  heading: z.boolean(),
  required: z.array(spanSchema),
  reviewRanges,
})
const segmentedRecipe = z.strictObject({ layout: z.enum(['pack', 'combine']), segments: z.array(segmentSchema).min(2) })
const rebuiltRecipe = z.strictObject({ layout: z.enum(['rebuild', 'compact']), reviewRanges })
const recipeSchema = z.union([segmentedRecipe, rebuiltRecipe])
const consolidatedSchema = z.strictObject({ schema: z.literal(consolidatedFormat), ...manifestFields, recipe: recipeSchema })
const decisionSegment = segmentSchema.extend({
  template: z.enum([initialHandoffFormat, previousHandoffFormat, 'rebuild', 'compact', 'decision-rebuild', 'decision-compact']),
})
const decisionRecipe = z.union([segmentedRecipe.extend({ segments: z.array(decisionSegment).min(2) }), rebuiltRecipe.omit({ reviewRanges: true })])
const decisionsSchema = z.strictObject({
  schema: z.literal(handoffFormat),
  ...manifestFields,
  sources: z.array(questionSource).min(1),
  entries: z.array(decisionEntry).min(1),
  effects: z.array(effectSchema),
  recipe: decisionRecipe,
})
const manifestSchema = z.discriminatedUnion('schema', [legacySchema, consolidatedSchema, decisionsSchema])

export type HandoffManifest = z.infer<typeof manifestSchema>
/** Tool-status spans locate the input to a field projection. They convey no verbatim tool coverage. */
export type HandoffEntry = z.infer<typeof decisionEntry>
export type HandoffRevision = z.infer<typeof revisionSchema>
export type HandoffSourceReference = z.infer<typeof questionSource>
type HandoffSegment = z.infer<typeof decisionSegment>
type LegacyFormat = z.infer<typeof legacySchema>['schema']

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

export function handoffSourceKey({ seq, block }: Pick<SourceSpan, 'seq' | 'block'>): string {
  return `${seq}/${block}`
}
const sourceKey = handoffSourceKey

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

export const handoffRevisions = decisionRevisions

function legacyRevisions(sources: readonly HandoffSource[], requireUnique = true) {
  const seen = new Map<string, SourceSpan | undefined>()
  const corrections = new Map<string, { previous: SourceSpan; current: SourceSpan }[]>()
  const revisions: HandoffRevision[] = []
  const uncertain = new Set<string>()
  for (const source of sources) {
    if (source.role !== 'user') continue
    const current = spanOf(source, 0, countCodePoints(source.text))
    const correction = explicitCorrection.exec(source.text)
    if (correction) {
      const previous = seen.get(correction[1] ?? correction[2])
      if (previous && previous.seq < current.seq) {
        const link = { previous, current }
        if (!requireUnique) revisions.push(link)
        else {
          const key = sourceKey(previous)
          const links = corrections.get(key) ?? []
          links.push(link)
          corrections.set(key, links)
        }
      } else uncertain.add(sourceKey(source))
    } else if (correctionPrefix.test(source.text)) uncertain.add(sourceKey(source))
    // A repeat establishes another event. It leaves a text-only predecessor reference ambiguous.
    seen.set(source.text, seen.has(source.text) ? undefined : current)
  }
  for (const links of corrections.values()) {
    if (links.length === 1) revisions.push(links[0])
    else for (const { current } of links) uncertain.add(sourceKey(current))
  }
  return { revisions, uncertain }
}

const bareProgress = /^(?:(?:still )?(?:working|checking|processing|running)|(?:正在|仍在)(?:处理|检查|运行))? *(?:\.{3,}|…+)$/iu

function spanLabel({ start, end }: SourceSpan): string {
  return `[${start},${end})`
}

function decisionAnnotation(
  source: HandoffSource,
  links: readonly HandoffRevision[],
  effects: readonly DecisionEffect[],
  withdrawn: readonly SourceSpan[],
  uncertain: boolean
): string {
  if (!links.length && !effects.length && !withdrawn.length && !uncertain) return ''
  const points = Array.from(source.text)
  const value = (span: SourceSpan) => `${spanLabel(span)} ${quote(points.slice(span.start, span.end).join(''), false)}`
  const notes: string[] = []
  for (const { previous, current } of links) {
    const whole = previous.start === 0 && previous.end === points.length
    const replacement = `#${sourceKey(current)}`
    const verified = effects.some((effect) => effect.status === 'superseded' && effect.value.start === previous.start && effect.value.end === previous.end)
    const action = verified ? 'superseded by' : 'historically superseded by'
    notes.push(whole ? `${action} ${replacement}` : `value ${value(previous)} ${action} ${replacement}${spanLabel(current)}`)
  }
  for (const effect of effects) {
    if (effect.status === 'revoked') notes.push(`value ${value(effect.value)} revoked by #${sourceKey(effect.endedBy)}`)
    if (effect.status === 'current') {
      const isOriginal = sourceKey(effect.scope) === sourceKey(effect.value)
      const piece = points.slice(effect.value.start, effect.value.end).join('')
      if (!isOriginal) notes.push(`confirmed value ${value(effect.value)}`)
      else if ((effect.value.start > 0 || effect.value.end < points.length) && /[\p{L}\p{N}]/u.test(piece)) notes.push(`still applies ${value(effect.value)}`)
    }
  }
  for (const span of withdrawn) notes.push(`withdraws #${sourceKey(span)}${spanLabel(span)}`)
  if (effects.some(({ status }) => status === 'uncertain') || (uncertain && !withdrawn.length && !effects.some(({ status }) => status === 'revoked')))
    notes.push('revision target unverified')
  if (!notes.length) return ''
  return ` (${notes.join('; ')})`
}

/** Compile original material only. Returns undefined if a required range cannot be represented. */
export function compileHandoff(input: CompileHandoffInput): CompiledHandoff | undefined {
  return rebuildHandoff(input, 'rebuild')
}

function compileVersion(
  { sources, required }: CompileHandoffInput,
  schema: LegacyFormat,
  recipe?: z.infer<typeof rebuiltRecipe>,
  decisions = false
): CompiledHandoff | undefined {
  const initial = schema === initialHandoffFormat
  const entries: HandoffEntry[] = []
  const references: HandoffSourceReference[] = []
  const quoted = new Map<string, SourceSpan>()
  const seen = new Set<string>()
  const protectedKeys = new Set(required.map(sourceKey))
  const questions = decisions ? questionTimeline(sources) : undefined
  if (decisions && (!questions || sources.some(({ userReplay }) => userReplay?.kind === 'conflict'))) return undefined
  const projection = decisions ? projectDecisionEffects(sources, true) : undefined
  const { revisions, uncertain } = projection ?? legacyRevisions(initial ? [] : sources, recipe !== undefined)
  const omitted = recipe?.layout === 'compact' ? closedProgress(sources) : new Set<string>()
  const userBlocks = new Map<number, number>()
  for (const { role, seq } of sources) if (role === 'user') userBlocks.set(seq, (userBlocks.get(seq) ?? 0) + 1)
  const lastReport = new Map<number, number>()
  if (!initial) {
    for (const [index, source] of sources.entries()) {
      if (source.role === 'assistant' && source.text.trim() && !bareProgress.test(source.text.trim())) lastReport.set(source.turn, index)
    }
  }
  const superseded = new Map<string, HandoffRevision[]>()
  const effectsBySource = new Map<string, DecisionEffect[]>()
  const withdrawals = new Map<string, SourceSpan[]>()
  for (const effect of projection?.effects ?? []) {
    const key = sourceKey(effect.value)
    const own = effectsBySource.get(key) ?? []
    own.push(effect)
    effectsBySource.set(key, own)
    if (effect.status === 'revoked') {
      const ending = sourceKey(effect.endedBy)
      const withdrawn = withdrawals.get(ending) ?? []
      withdrawn.push(effect.value)
      withdrawals.set(ending, withdrawn)
    }
  }
  for (const revision of revisions) {
    const { previous, current } = revision
    const key = sourceKey(previous)
    const later = superseded.get(key) ?? []
    later.push(revision)
    superseded.set(key, later)
    if (!decisions && recipe?.layout === 'compact' && userBlocks.get(previous.seq) === 1 && userBlocks.get(current.seq) === 1) omitted.add(key)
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
    const question = questions?.evidenceBySource.get(source)
    const replay = decisions ? source.userReplay : undefined
    if (replay && (question || source.role !== 'user' || replay.originalSeq >= source.seq)) return undefined
    references.push({ ...reference(source), ...(replay && { replayOf: replay.originalSeq }), ...(question && { question: questionReference(question) }) })
    if (question) {
      const settled = question.form === 'pending' ? questions?.settled.get(question.callSeq) : undefined
      const ambiguous = new Set(
        projection?.questions.filter((item) => sourceKey(item.source) === key && item.applicability === 'uncertain').map(({ question }) => question.id)
      )
      lines.push(renderQuestion(source, question, (text) => quote(text, false), settled, ambiguous))
      entries.push({ kind: 'question', spans: [spanOf(source, 0, countCodePoints(source.text))] })
      prior = undefined
      continue
    }
    if (decisions && isQuestionTool(source)) return undefined
    if (omitted.has(key) && !protectedKeys.has(key)) continue
    if (source.role === 'tool') {
      const { detail, spans } = projectToolEvidence(
        source,
        recipe ? 'extended-evidence' : initial ? 'status-only' : 'evidence',
        decisions || recipe?.reviewRanges === true
      )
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
      const effects = effectsBySource.get(key) ?? []
      if (
        decisions &&
        recipe?.layout === 'compact' &&
        !protectedKeys.has(key) &&
        userBlocks.get(source.seq) === 1 &&
        effects.some(
          (effect) =>
            effect.status === 'superseded' && effect.value.start === span.start && effect.value.end === span.end && userBlocks.get(effect.endedBy.seq) === 1
        )
      ) {
        prior = undefined
        continue
      }
      const revision = replay
        ? ` (historical replay of #${replay.originalSeq}/${source.block})`
        : decisions
          ? decisionAnnotation(source, later ?? [], effects, withdrawals.get(key) ?? [], uncertain.has(key))
          : later
            ? ` (superseded by ${later.map(({ current }) => `#${sourceKey(current)}`).join(', ')})`
            : uncertain.has(key)
              ? ' (revision target unverified)'
              : ''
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

  return finishHandoff(lines.join('\n'), {
    schema: decisions ? handoffFormat : recipe ? consolidatedFormat : schema,
    sources: references,
    entries,
    required: required.map(({ seq, block, start, end }) => ({ seq, block, start, end })),
    revisions,
    ...(projection && { effects: projection.effects }),
    ...(recipe && { recipe }),
  })
}

function closedProgress(sources: readonly HandoffSource[]): Set<string> {
  const byJob = new Map<string, { open: string[]; terminal: boolean; ambiguous: boolean }>()
  for (const source of sources) {
    const report = reportedJob(source)
    if (!report) continue
    const job = byJob.get(report.key) ?? { open: [], terminal: false, ambiguous: false }
    if (job.terminal) job.ambiguous = true
    if (report.state === 'terminal') job.terminal = true
    else job.open.push(sourceKey(source))
    byJob.set(report.key, job)
  }
  return new Set([...byJob.values()].filter((job) => job.terminal && !job.ambiguous).flatMap((job) => job.open))
}

function finishHandoff(text: string, value: unknown): CompiledHandoff | undefined {
  const parsed = manifestSchema.safeParse(value)
  if (!parsed.success) return undefined
  const manifest = parsed.data
  return { text, rawOutput: [{ type: 'text', text: JSON.stringify(manifest) }], manifest }
}

/** Rebuild a single checkpoint exclusively from ordered original blocks. */
export function rebuildHandoff(input: CompileHandoffInput, layout: 'rebuild' | 'compact'): CompiledHandoff | undefined {
  return compileVersion(input, previousHandoffFormat, { layout }, true)
}

/** Flatten the rendering recipe; verification never uses stored checkpoint text as a source. */
export function handoffSegments(manifest: HandoffManifest): readonly HandoffSegment[] {
  if (!('recipe' in manifest)) return [{ end: manifest.sources.length, template: manifest.schema, required: manifest.required, heading: true }]
  if ('segments' in manifest.recipe) return manifest.recipe.segments
  return [
    {
      end: manifest.sources.length,
      template: manifest.schema === handoffFormat ? `decision-${manifest.recipe.layout}` : manifest.recipe.layout,
      required: manifest.required,
      heading: true,
      ...('reviewRanges' in manifest.recipe && manifest.recipe.reviewRanges && { reviewRanges: true }),
    },
  ]
}

/** Compare revision endpoints irrespective of segment or discovery order. */
export function sameHandoffRevisions(a: readonly HandoffRevision[], b: readonly HandoffRevision[]): boolean {
  const keys = (links: readonly HandoffRevision[]) =>
    links.map(({ previous, current }) => `${sourceKey(previous)}${spanLabel(previous)}:${sourceKey(current)}${spanLabel(current)}`).sort()
  const left = keys(a)
  const right = keys(b)
  return left.length === right.length && left.every((key, index) => key === right[index])
}

export function sameHandoffEffects(left: readonly DecisionEffect[], right: readonly DecisionEffect[]): boolean {
  const keys = (effects: readonly DecisionEffect[]) =>
    effects
      .map((effect) =>
        JSON.stringify([
          effect.status,
          ...[effect.scope, effect.value, effect.basis, ...('endedBy' in effect ? [effect.endedBy] : [])].map((span) => `${sourceKey(span)}${spanLabel(span)}`),
        ])
      )
      .sort()
  const target = keys(right)
  return left.length === right.length && keys(left).every((key, index) => key === target[index])
}

export function sameHandoffQuestionStates(left: readonly QuestionConfirmation[], right: readonly QuestionConfirmation[]): boolean {
  const keys = (rows: readonly QuestionConfirmation[]) =>
    rows.map((row) => JSON.stringify([row.callSeq, sourceKey(row.source), row.question.id, row.status, row.applicability])).sort()
  const target = keys(right)
  return left.length === right.length && keys(left).every((key, index) => key === target[index])
}

export function packHandoff(sources: readonly HandoffSource[], segments: readonly HandoffSegment[], layout: 'pack' | 'combine'): CompiledHandoff | undefined {
  return packVersion(sources, segments, layout, false)
}

function packVersion(
  sources: readonly HandoffSource[],
  segments: readonly HandoffSegment[],
  layout: 'pack' | 'combine',
  legacy: boolean
): CompiledHandoff | undefined {
  const plans: CompiledHandoff[] = []
  const headings = new Set<string>()
  const output: string[] = []
  const renderedSegments: HandoffSegment[] = []
  const localQuestions: QuestionConfirmation[] = []
  const sectionBySource = new Map<HandoffSource, number>()
  let start = 0
  for (const segment of segments) {
    if (segment.end <= start || segment.end > sources.length) return undefined
    const input = { sources: sources.slice(start, segment.end), required: segment.required }
    const { template } = segment
    const decisions = template === 'decision-compact' || template === 'decision-rebuild'
    if (!legacy && !decisions && input.sources.some(({ userReplay }) => userReplay)) return undefined
    const compiled =
      template === 'compact' || template === 'rebuild'
        ? compileVersion(input, previousHandoffFormat, { layout: template, ...(segment.reviewRanges && { reviewRanges: true }) })
        : template === 'decision-compact' || template === 'decision-rebuild'
          ? rebuildHandoff(input, template === 'decision-compact' ? 'compact' : 'rebuild')
          : compileVersion(input, template)
    if (!compiled) return undefined
    if (!legacy && (template === 'decision-compact' || template === 'decision-rebuild'))
      localQuestions.push(...projectDecisionEffects(input.sources, true).questions)
    for (const source of input.sources) sectionBySource.set(source, plans.length)
    const newline = compiled.text.indexOf('\n')
    const head = compiled.text.slice(0, newline)
    const heading = layout === 'combine' ? !headings.has(head) : segment.heading
    if (!heading && !headings.has(head)) return undefined
    headings.add(head)
    output.push(heading ? compiled.text : compiled.text.slice(newline + 1))
    renderedSegments.push({ ...segment, heading })
    plans.push(compiled)
    start = segment.end
  }
  if (start !== sources.length || new Set(sources.map(sourceKey)).size !== sources.length) return undefined
  if (!legacy) {
    const timeline = questionTimeline(sources)
    if (!timeline || sources.some((source) => isQuestionTool(source) && !timeline.evidenceBySource.has(source))) return undefined
    for (const [call, pending] of timeline.pending) {
      const reply = timeline.settled.get(call)
      if (reply && sectionBySource.get(pending) !== sectionBySource.get(reply)) return undefined
    }
    const renderedQuestions = plans.flatMap(({ manifest }) => manifest.entries).filter(({ kind }) => kind === 'question')
    if (renderedQuestions.length !== timeline.evidenceBySource.size) return undefined
  }
  const revisions = plans.flatMap(({ manifest }) => manifest.revisions)
  const projection = legacy ? undefined : projectDecisionEffects(sources, true)
  if (!sameHandoffRevisions(revisions, (projection ?? legacyRevisions(sources)).revisions)) return undefined
  const effects = plans.flatMap(({ manifest }) => ('effects' in manifest ? manifest.effects : []))
  if (projection && (!sameHandoffEffects(effects, projection.effects) || !sameHandoffQuestionStates(localQuestions, projection.questions))) return undefined
  return finishHandoff(output.join('\n'), {
    schema: legacy ? consolidatedFormat : handoffFormat,
    sources: plans.flatMap(({ manifest }) => manifest.sources),
    entries: plans.flatMap(({ manifest }) => manifest.entries),
    required: plans.flatMap(({ manifest }) => manifest.required),
    revisions,
    ...(projection && { effects }),
    recipe: { layout, segments: renderedSegments },
  })
}

/** Rebuild the checkpoint body from the persisted recipe and the same ordered original blocks. */
export function verifyHandoff(text: string, rawOutput: unknown, sources: readonly HandoffSource[]): HandoffManifest | undefined {
  const manifest = parseHandoffManifest(rawOutput)
  if (!manifest) return undefined
  const input = { sources, required: manifest.required }
  const compiled = !('recipe' in manifest)
    ? compileVersion(input, manifest.schema)
    : 'segments' in manifest.recipe
      ? packVersion(sources, manifest.recipe.segments, manifest.recipe.layout, manifest.schema === consolidatedFormat)
      : compileVersion(input, previousHandoffFormat, manifest.recipe, manifest.schema === handoffFormat)
  if (compiled?.text === text && compiled.rawOutput[0].text === JSON.stringify(manifest)) return manifest
}
