import { isDeepStrictEqual } from 'node:util'
import { proposedDecisionText } from '../session/decision-effects'
import { projectDecisionEffects, type DecisionSource, type QuestionConfirmation } from '../session/decisions'
import type { SourceSpan } from '../session/sources'
import { parseReadTargetList, type ReadTarget } from './need'

const chinesePlan = String.raw`(?:刚才|之前|先前|此前)?(?:已经|已)?(?:确认|选定|确定)的(?:同一(?:个|套)?|那(?:个|套|项)?)?(?:验收)?(?:方案|计划|依据)`
const chineseResume = new RegExp(
  String.raw`^(?:请\s*)?(?:(?:按(?:照)?|依照|沿用|根据)\s*${chinesePlan}\s*(?:[，,]\s*)?(?:继续|接着)(?:完成|进行)?验收|(?:继续|接着)(?:用|按(?:照)?|沿用|根据)\s*${chinesePlan}\s*验收)(?:吧)?[。！!？?]?$`,
  'u'
)
const englishPlan = String.raw`(?:(?:the\s+)?same\s+(?:(?:previously\s+)?(?:confirmed|agreed|approved|selected)\s+)?|the\s+(?:(?:just|previously|already)\s+)?(?:confirmed|agreed(?:-upon)?|approved|selected)\s+)(?:(?:verification|acceptance)\s+)?(?:plan|basis|approach)`
const englishResume = new RegExp(
  String.raw`^(?:(?:please|let['’]s)\s+)?(?:continue|resume|return\s+to|pick\s+up)\s+(?:(?:the\s+)?(?:verification|acceptance(?:\s+(?:testing|review))?|verifying)\s+(?:using|with|under|according\s+to|following)\s+${englishPlan}|(?:with|using|following)\s+${englishPlan}\s+for\s+(?:the\s+)?(?:verification|acceptance(?:\s+testing)?))[.!?]?$`,
  'iu'
)

/** Recognize a direct request to resume verification using a plan confirmed earlier. */
export function resumesVerification(text: string): boolean {
  if (/^(?: {4}|\t)[ \t]*\S/mu.test(text) || /[\r\n]/u.test(text.trim())) return false
  const request = text.trim()
  return chineseResume.test(request) || englishResume.test(request)
}

const chineseChoice =
  /^(?:请\s*)?(?:(?:让|请)我(?:来)?(?:选|选择|选定|确认)(?:本次|这次)?验收依据|问我(?:要|该)?(?:选|选择|用)(?:哪(?:一)?(?:项|份|种)|什么)(?:来|做|作为)验收依据)[。！!？?]?$/u
const englishBasis = String.raw`(?:(?:verification|acceptance(?:\s+testing)?)\s+(?:basis|evidence|source(?:s)?)|(?:basis|evidence|source(?:s)?)\s+for\s+(?:verification|acceptance(?:\s+testing)?))`
const englishChoice = new RegExp(
  String.raw`^(?:please\s+)?(?:(?:let\s+me\s+(?:choose|select|pick|confirm)|ask\s+me\s+to\s+(?:choose|select|pick|confirm))\s+(?:the\s+)?${englishBasis}|ask\s+me\s+(?:which|what)\s+(?:option|evidence|sources?)\s+(?:to\s+use|we\s+should\s+use)\s+(?:as\s+the\s+basis\s+)?for\s+(?:verification|acceptance(?:\s+testing)?))[.!?]?$`,
  'iu'
)
const chineseQuestion =
  /^(?:请\s*)?(?:(?:选择|选定|确认)(?:本次|这次)?验收依据|(?:应该|应|要)?(?:选|选择|用|采用)?哪(?:一)?(?:项|份|种|个)(?:证据|材料|记录)?(?:作|作为|用作|做|用于)(?:本次|这次)?验收依据|(?:本次|这次)?验收依据(?:应该|应|要)?(?:选|选择|用|采用)哪(?:一)?(?:项|份|种|个))[。！!？?]?$/u
const englishQuestion = new RegExp(
  String.raw`^(?:please\s+)?(?:(?:choose|select|confirm)\s+(?:the\s+)?${englishBasis}|(?:which|what)\s+(?:options?|evidence|sources?|records?)\s+(?:(?:should|will)\s+we\s+use|should\s+(?:we\s+)?(?:use|serve)|(?:do\s+you\s+want\s+to|to)\s+use)\s+(?:(?:as\s+(?:the\s+)?basis\s+)?for\s+(?:verification|acceptance(?:\s+testing)?)|as\s+(?:the\s+)?${englishBasis})|what\s+should\s+(?:be\s+the\s+basis\s+for\s+(?:verification|acceptance(?:\s+testing)?)|we\s+use\s+(?:as\s+the\s+basis\s+)?for\s+(?:verification|acceptance(?:\s+testing)?)))[.!?]?$`,
  'iu'
)

const chineseInstruction = /^(?:请\s*)?(?:(?:本次|这次)?验收依据\s*(?:采用|使用|选用|选定|为|是)\s*(.+)|(?:本次|这次)?验收\s*以\s*(.+)\s*为(?:准|依据))$/u
const englishInstruction = new RegExp(
  String.raw`^(?:please\s+)?(?:(?:use|adopt)\s+(.+)\s+as\s+(?:the\s+)?${englishBasis}|(?:the\s+)?${englishBasis}\s+(?:is|will\s+be)\s+(.+))$`,
  'iu'
)
const verificationMention =
  /验收(?:依据|方案|要求|条件)|\b(?:acceptance|verification)\s+(?:basis|plan|criteria|evidence|sources?|requirements?)\b|\b(?:basis|evidence|sources?)\s+for\s+(?:acceptance|verification)\b/iu
const changeCue =
  /改为|改成|改用|改选|修改|变更|调整|更新|修订|更正|换|撤|取消|作废|重定|重新(?:选|定|确认)|搁置|暂停|失效|过期|不要|未定|待定|只(?:测|验)|\b(?:change|correction|correct|replace|amend|update|switch|reconsider|withdraw|withdrawal|revoke|cancel|drop|discard|expire|invalid|obsolete|postpone|pause|suspend|reselect|revisit)\b/iu
const phaseCue =
  /^(?:(?:请\s*)?(?:切换|转入|进入|开始)(?:到)?(?:另(?:一个|一)|下一个|下一|新)(?:任务|项目|验收|阶段)|(?:(?:please|let['’]s)\s+)?(?:switch\s+to|start|begin|move\s+on\s+to)\s+(?:(?:a|the)\s+)?(?:new|another|next|different)\s+(?:task|project|verification|acceptance|stage|phase))/iu
const locatorCue = /首次|第一次|首轮|最初|原文|\b(?:first|initial)\s+read|\blines?\s+\d/iu

function selectionRequest(text: string): boolean {
  return chineseChoice.test(text) || englishChoice.test(text)
}

function selectionQuestion(text: string): boolean {
  const prompt = text.trim()
  return chineseQuestion.test(prompt) || englishQuestion.test(prompt)
}

function instructionTargets(text: string): readonly ReadTarget[] | undefined {
  const statement = text.trim().replace(/[。.!！]$/u, '')
  const match = chineseInstruction.exec(statement) ?? englishInstruction.exec(statement)
  const address = match?.[1] ?? match?.[2]
  if (address) return parseReadTargetList(address)
}

/** Preview explicit targets for selection protection before the host admits the user text. */
export function proposedVerificationTargets(text: string): readonly ReadTarget[] {
  if (/^(?: {4}|\t)[ \t]*\S/mu.test(text) || /[\r\n]/u.test(text.trim())) return []
  return instructionTargets(proposedDecisionText(text) ?? text) ?? []
}

type Dependency = { kind: 'linked'; targets: readonly ReadTarget[]; basis: readonly number[] } | { kind: 'unlinked' | 'uncertain' }
type Fact = { since: number; result: Dependency }

function linked(targets: readonly ReadTarget[], basis: readonly number[]): Dependency {
  return { kind: 'linked', targets, basis: [...new Set(basis)].sort((a, b) => a - b) }
}

function spanKey({ seq, block }: Pick<SourceSpan, 'seq' | 'block'>): string {
  return `${seq}/${block}`
}

function whole(source: DecisionSource): SourceSpan {
  return { seq: source.seq, block: source.block, start: 0, end: Array.from(source.text).length }
}

function sameSpan(left: SourceSpan, right: SourceSpan): boolean {
  return spanKey(left) === spanKey(right) && left.start === right.start && left.end === right.end
}

type Projection = ReturnType<typeof projectDecisionEffects>

function projectedInstruction(root: DecisionSource, projection: Projection, original: ReadonlyMap<string, DecisionSource>) {
  const scope = whole(root)
  const effects = projection.effects.filter((effect) => sameSpan(effect.scope, scope))
  const basis = new Set([root.seq])
  const owned = new Set([spanKey(root)])
  if (!effects.length) return { text: root.text, basis, owned }
  for (const effect of effects) {
    owned.add(spanKey(effect.basis))
    if ('endedBy' in effect) owned.add(spanKey(effect.endedBy))
  }

  function assemble(span: SourceSpan): string | undefined {
    const key = spanKey(span)
    const blocks = effects
      .filter(({ value }) => spanKey(value) === key && span.start <= value.start && value.end <= span.end)
      .sort((left, right) => left.value.start - right.value.start)
    const originalText = original.get(key)?.text
    if (originalText === undefined) return
    const points = Array.from(originalText)
    let cursor = span.start
    let text = ''
    for (const effect of blocks) {
      const { value } = effect
      if (effect.status === 'uncertain' || value.start !== cursor) return
      cursor = value.end
      basis.add(effect.basis.seq)
      if ('endedBy' in effect) basis.add(effect.endedBy.seq)
      if (effect.status === 'current') text += points.slice(value.start, value.end).join('')
      if (effect.status === 'superseded') {
        const next = projection.revisions.find(({ previous }) => sameSpan(previous, value))?.current
        const replacement = next && assemble(next)
        if (replacement === undefined) return
        text += replacement
      }
    }
    if (cursor === span.end) return text
  }

  return { text: assemble(scope), basis, owned }
}

function isOrdinaryUser(source: DecisionSource): boolean {
  return source.role === 'user' && !source.question
}

function questionSelection(row: QuestionConfirmation): Dependency {
  if (row.status === 'uncertain' || row.status === 'pending') return { kind: 'uncertain' }
  if (row.status !== 'answered' || row.answer?.state !== 'answered') return { kind: 'unlinked' }
  const { header, detail, options, multiSelect } = row.question
  const { selected, custom } = row.answer
  if (
    custom !== undefined ||
    detail?.trim() ||
    (header?.trim() && !/^(?:验收(?:依据)?|acceptance(?:\s+basis)?|verification(?:\s+basis)?)$/iu.test(header.trim())) ||
    !selected.length ||
    (selected.length > 1 && multiSelect !== true) ||
    new Set(selected).size !== selected.length
  )
    return { kind: 'uncertain' }
  const targets: ReadTarget[] = []
  for (const label of selected) {
    const matching = options?.filter((option) => option.label === label)
    if (matching?.length !== 1 || matching[0].description?.trim()) return { kind: 'uncertain' }
    const addresses = parseReadTargetList(label)
    if (addresses) targets.push(...addresses)
    else if (locatorCue.test(label) || selected.length > 1) return { kind: 'uncertain' }
  }
  return targets.length ? linked(targets, [row.callSeq, row.source.seq]) : { kind: 'unlinked' }
}

/** Resolve the current verification dependency from complete, verified original sources in one lineage. */
export function verificationDependency(sources: readonly DecisionSource[]): Dependency {
  const original = new Map<string, DecisionSource>()
  for (const source of sources) {
    const key = spanKey(source)
    const previous = original.get(key)
    if ((previous && !isDeepStrictEqual(previous, source)) || source.userReplay?.kind === 'conflict') return { kind: 'uncertain' }
    original.set(key, source)
  }
  const projection = projectDecisionEffects([...original.values()], true)
  const users = [...original.values()].filter(isOrdinaryUser).sort((left, right) => left.seq - right.seq || left.block - right.block)
  const facts: Fact[] = []
  const handled = new Set<string>()
  for (const source of users) {
    if (source.userReplay || !instructionTargets(source.text)) continue
    const current = projectedInstruction(source, projection, original)
    for (const key of current.owned) handled.add(key)
    if (current.text === '') continue
    const targets = current.text === undefined ? undefined : instructionTargets(current.text)
    facts.push({ since: source.seq, result: targets ? linked(targets, [...current.basis]) : { kind: 'uncertain' } })
  }

  for (const row of projection.questions) {
    if (!selectionQuestion(row.question.question) || row.status === 'settled') continue
    const source = original.get(spanKey(row.source))
    if (!source?.question) continue
    const { resultSeq } = source.question
    const callSource = row.form === 'late' ? [...original.values()].find((item) => item.seq === resultSeq && item.question?.form === 'pending') : source
    if (!callSource) continue
    const request = users.filter((user) => user.seq < row.callSeq).at(-1)
    if (!request || request.turn !== callSource.turn || request.userReplay || !selectionRequest(request.text.trim())) continue
    if (users.some((user) => user.seq === request.seq && user.block !== request.block)) {
      facts.push({ since: request.seq, result: { kind: 'uncertain' } })
      continue
    }
    const result = questionSelection(row)
    facts.push({
      since: request.seq,
      result: result.kind === 'linked' ? linked(result.targets, [request.seq, resultSeq, ...result.basis]) : result,
    })
  }

  if (facts.some(({ result }) => result.kind === 'uncertain')) return { kind: 'uncertain' }
  const active = facts.filter(({ result }) => result.kind === 'linked')
  if (!active.length) return { kind: 'unlinked' }
  if (active.length !== 1) return { kind: 'uncertain' }
  const [current] = active
  for (const user of users) {
    if (user.seq <= current.since || user.userReplay || handled.has(spanKey(user))) continue
    const text = user.text.trim()
    if (
      (verificationMention.test(text) && changeCue.test(text)) ||
      phaseCue.test(text) ||
      selectionRequest(text) ||
      chineseInstruction.test(text) ||
      englishInstruction.test(text)
    )
      return { kind: 'uncertain' }
  }
  return current.result
}
