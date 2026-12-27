import { isDeepStrictEqual } from 'node:util'
import { proposedDecisionText } from '../session/decision-effects'
import { projectDecisionEffects, type DecisionSource, type QuestionConfirmation } from '../session/decisions'
import type { SourceSpan } from '../session/sources'
import { parseReadTargetList, type ReadTarget } from './need'

const chinesePlan = String.raw`(?:刚才|先前|此前|之前|上次)?(?:已经|已)?(?:确认|选定|确定)的?(?:同一(?:个|套)?|那(?:个|套|项)?)?(?:验收)?(?:方案|计划|依据)`
const chineseAccordingTo = String.raw`(?:按(?:照)?|依照|沿用|根据|用)`
const chineseContinue = String.raw`(?:继续|接着)(?:完成|进行|做)?验收`
const chineseResume = new RegExp(
  String.raw`^(?:(?:回到|回归)验收[，,：:]\s*)?(?:请\s*)?(?:我们\s*)?(?:${chineseAccordingTo}\s*${chinesePlan}\s*(?:[，,]\s*)?${chineseContinue}|(?:继续|接着)${chineseAccordingTo}\s*${chinesePlan}\s*(?:完成|进行|做)?验收)(?:吧)?[。！!？?]?$`,
  'u'
)
const englishActivity = String.raw`(?:verification|acceptance(?:\s+(?:testing|review))?|verifying)`
const englishPlanNoun = String.raw`(?:(?:verification|acceptance)\s+)?(?:plan|basis|approach)`
const englishPlan = String.raw`(?:the\s+same\s+${englishPlanNoun}|the\s+(?:(?:just|previously|already)\s+)?(?:confirmed|agreed(?:-upon)?|approved|selected)\s+${englishPlanNoun}|the\s+${englishPlanNoun}\s+(?:we\s+)?(?:(?:just|previously|already)\s+)?(?:confirmed|agreed\s+(?:on|to)|approved|selected)(?:\s+earlier)?)`
const englishResume = new RegExp(
  String.raw`^(?:back\s+to\s+(?:the\s+)?${englishActivity}[:,]\s*)?(?:(?:please|let['’]s|can\s+we|could\s+we)\s+)?(?:continue|resume|return\s+to|pick\s+up)\s+(?:(?:the\s+)?${englishActivity}\s+(?:using|with|under|according\s+to|following)\s+${englishPlan}|(?:with|using|following)\s+${englishPlan}\s+for\s+(?:the\s+)?${englishActivity})[.!?]?$`,
  'iu'
)

/** Recognize a direct request to resume verification using a plan confirmed earlier. */
export function resumesVerification(text: string): boolean {
  if (/^(?: {4}|\t)[ \t]*\S/mu.test(text) || /[\r\n]/u.test(text.trim())) return false
  const request = text.trim()
  return chineseResume.test(request) || englishResume.test(request)
}

const chineseChoice =
  /^(?:请\s*)?(?:通过问答\s*)?(?:(?:让|请)我(?:来|从选项中)?(?:选|选择|选定|确认)(?:本次|这次)?验收依据|问我(?:要|该)?(?:选|选择|用)(?:哪(?:一)?(?:项|份|种|条)|什么)(?:来|做|作为)验收依据|(?:提供|给我)(?:几个|一些)?验收依据(?:选项)?(?:让我|供我)(?:选|选择|选定))[。！!？?]?$/u
const englishVerification = String.raw`(?:verification|acceptance(?:\s+testing)?)`
const englishBasis = String.raw`(?:${englishVerification}\s+(?:basis|evidence|sources?)|(?:basis|evidence|sources?)\s+for\s+${englishVerification})`
const englishBasisUse = String.raw`(?:for\s+${englishVerification}|as\s+(?:the\s+)?${englishBasis})`
const englishChoice = new RegExp(
  String.raw`^(?:please\s+)?(?:(?:let\s+me|ask\s+me\s+to)\s+(?:choose|select|pick|confirm)\s+(?:the\s+)?${englishBasis}|ask\s+me\s+(?:which|what)\s+(?:options?|evidence|sources?)\s+(?:to\s+use|we\s+should\s+use)\s+${englishBasisUse})[.!?]?$`,
  'iu'
)
const chineseQuestion =
  /^(?:请\s*)?(?:(?:选择|选定|确认)(?:本次|这次)?验收依据|(?:应该|应|要)?(?:选|选择|用|采用)?哪(?:一)?(?:项|份|种|个|条)(?:证据|材料|记录)?(?:适合|可以)?(?:作|作为|用作|做|用于)(?:本次|这次)?验收依据|(?:本次|这次)?验收依据(?:应该|应|要)?(?:选|选择|用|采用)哪(?:一)?(?:项|份|种|个|条)(?:证据|材料|记录)?)[。！!？?]?$/u
const englishQuestion = new RegExp(
  String.raw`^(?:please\s+)?(?:(?:choose|select|confirm)\s+(?:the\s+)?${englishBasis}|(?:which|what)\s+${englishBasis}\s+should\s+we\s+use|(?:which|what)\s+(?:options?|evidence|sources?|records?)\s+(?:(?:should|will)\s+we\s+use|should\s+(?:be\s+used|serve)|(?:do\s+you\s+want\s+to|to)\s+use)\s+${englishBasisUse}|what\s+should\s+(?:be\s+the\s+basis\s+for\s+${englishVerification}|we\s+use\s+${englishBasisUse}))[.!?]?$`,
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
  /改为|改成|改用|改选|修改|变更|调整|更新|修订|更正|换|撤|取消|作废|重定|重新(?:选|定|确认)|搁置|暂停|失效|过期|不要|未定|待定|只(?:测|验)|\b(?:chang\w*|correction|correct|replac\w*|amend\w*|updat\w*|switch\w*|reconsider\w*|withdraw\w*|revok\w*|cancel\w*|drop\w*|discard\w*|expir\w*|invalid|obsolete|postpon\w*|paus\w*|suspend\w*|reselect\w*|revisit\w*)\b/iu
const newVersionOnly =
  /(?:仅|只)(?:需要|需)?(?:测(?:试)?|验(?:证|收)?)(?:新|最新)(?:版|版本)|\bonly\s+(?:test|verify|review)\s+(?:the\s+)?(?:new|latest|current)\s+(?:version|release)\b/iu
const phaseCue =
  /^(?:(?:请\s*)?(?:切换|转入|进入|开始)(?:到)?(?:另(?:一个|一)|下一个|下一|新)(?:任务|项目|验收|阶段)|(?:(?:please|let['’]s)\s+)?(?:switch\s+to|start|begin|move\s+on\s+to)\s+(?:(?:a|the)\s+)?(?:new|another|next|different)\s+(?:task|project|verification|acceptance|stage|phase)\b)/iu
const locatorCue = /首次|第一次|首轮|最初|原文|\b(?:first|initial)\s+read|\blines?\s+\d/iu
const qualifier = /仅限|只在|仅在|仅供|只限|仅用于|除非|如果|直到|\b(?:unless|except|until|only\s+(?:for|if|when|during))\b/iu
const quotedPassage = /\x60[^\x60]*\x60|“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|"[^"]*"|(?<![a-z0-9])'[^']*'/giu
const earlierPlan = /(?:原来|之前|先前|刚才|已确认)的(?:方案|计划|依据)|\b(?:earlier|previous|prior|existing|agreed)\s+(?:plan|basis|approach)\b/iu
const chineseReselection =
  /^(?:请\s*)?(?:(?:改选|重新选择|重选)(?:本次|这次)?验收依据(?:\s*[，,]\s*(?:请\s*)?(?:再)?让我(?:重新|再)?(?:选|选择)(?:一次)?)?|(?:再|重新)让我(?:选|选择)(?:一次)?(?:本次|这次)?验收依据)[。！!]?$/u
const englishReselection = new RegExp(
  String.raw`^(?:please\s+)?(?:(?:let\s+me\s+(?:choose|select)|ask\s+me\s+to\s+(?:choose|select))\s+(?:the\s+)?${englishBasis}\s+again|(?:reselect|choose\s+again)\s+(?:the\s+)?${englishBasis})(?:[.!])?$`,
  'iu'
)
const chineseCancellation =
  /^(?:请\s*)?(?:(?:取消|撤销|废止)(?:原来|原先|之前|先前|此前|已确认)的验收依据|(?:原来|原先|之前|先前|此前|已确认)的验收依据(?:已经|已)?(?:取消|撤销|作废|废止)了?)(?:[，,]\s*(?:稍后|之后|以后)再(?:定|选|确认))?[。！!]?$/u
const englishCancellation = new RegExp(
  String.raw`^(?:please\s+)?(?:(?:cancel|revoke|withdraw|discard)\s+the\s+(?:previous|prior|original|confirmed)\s+${englishBasis}|the\s+(?:previous|prior|original|confirmed)\s+${englishBasis}\s+(?:is|has\s+been)\s+(?:cancelled|canceled|revoked|withdrawn|discarded))(?:,\s*(?:we(?:['’]ll|\s+will)\s+)?(?:choose|decide|select)\s+(?:again\s+)?later)?[.!]?$`,
  'iu'
)

function selectionRequest(text: string): boolean {
  return chineseChoice.test(text) || englishChoice.test(text)
}

function reselectionRequest(text: string): boolean {
  return chineseReselection.test(text) || englishReselection.test(text)
}

function selectionQuestion(text: string): boolean {
  const prompt = text.trim()
  return chineseQuestion.test(prompt) || englishQuestion.test(prompt)
}

function instructionAddress(text: string): string | undefined {
  if (/^(?: {4}|\t)[ \t]*\S/mu.test(text) || /[\r\n]/u.test(text.trim())) return undefined
  const statement = text.trim().replace(/[。.!！]$/u, '')
  const match = chineseInstruction.exec(statement) ?? englishInstruction.exec(statement)
  return match?.[1] ?? match?.[2]
}

/** The proposed wording can be inspected for read risk even when the address is incomplete. */
export function proposedVerificationAddress(text: string): string | undefined {
  if (/^(?: {4}|\t)[ \t]*\S/mu.test(text) || /[\r\n]/u.test(text.trim())) return undefined
  return instructionAddress(proposedDecisionText(text) ?? text)
}

/** User wording that can put an additional verification read at risk without binding it. */
export function unresolvedVerificationAddress(text: string): string | undefined {
  const unquoted = text.replace(quotedPassage, ' ')
  if ((verificationMention.test(unquoted) || earlierPlan.test(unquoted)) && (changeCue.test(unquoted) || qualifier.test(unquoted))) return unquoted
}

/** Preview explicit targets for selection protection before the host admits the user text. */
export function proposedVerificationTargets(text: string): readonly ReadTarget[] {
  const address = proposedVerificationAddress(text)
  return address ? (parseReadTargetList(address) ?? []) : []
}

type Dependency = { kind: 'linked'; targets: readonly ReadTarget[]; basis: readonly number[] } | { kind: 'unlinked' | 'uncertain' }
type Binding = { readonly targets: readonly ReadTarget[]; readonly basis: readonly number[] }
type Decision = Binding | 'uncertain' | 'skipped'
type Change =
  | { readonly kind: 'declare' | 'revise' | 'settle'; readonly seq: number; readonly id: number; readonly result: Decision }
  | { readonly kind: 'ask'; readonly seq: number; readonly reselect: boolean; readonly hasQuestion: boolean }
  | { readonly kind: 'cancel' | 'hold'; readonly seq: number }

function verifyAddress(address: string | undefined, basis: readonly number[]): Decision {
  if (!address) return 'uncertain'
  const targets = parseReadTargetList(address)
  if (targets) return { targets, basis }
  return locatorCue.test(address) || qualifier.test(address) ? 'uncertain' : { targets: [], basis }
}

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

// Reconstruct each admitted revision in order so a later correction cannot
// retroactively validate an intervening re-selection or cancellation.
function projectedInstruction(root: DecisionSource, projection: Projection, original: ReadonlyMap<string, DecisionSource>) {
  const scope = whole(root)
  const effects = projection.effects.filter((effect) => sameSpan(effect.scope, scope))
  const owned = new Set([spanKey(root)])
  const positions = new Set([root.seq])
  for (const effect of effects) {
    owned.add(spanKey(effect.basis))
    if ('endedBy' in effect) {
      owned.add(spanKey(effect.endedBy))
      positions.add(effect.endedBy.seq)
    }
  }

  function assemble(span: SourceSpan, through: number, basis: Set<number>): string | undefined {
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
      if (!('endedBy' in effect) || effect.endedBy.seq > through) {
        text += points.slice(value.start, value.end).join('')
        continue
      }
      basis.add(effect.endedBy.seq)
      if (effect.status === 'superseded') {
        const next = projection.revisions.find(({ previous }) => sameSpan(previous, value))?.current
        const replacement = next && assemble(next, through, basis)
        if (replacement === undefined) return
        text += replacement
      }
    }
    if (cursor === span.end) return text
  }

  const changes = [...positions].map((seq): Change => {
    const basis = new Set([root.seq])
    const text = effects.length ? assemble(scope, seq, basis) : root.text
    const result = text === '' ? 'skipped' : verifyAddress(text === undefined ? undefined : instructionAddress(text), [...basis])
    return { kind: seq === root.seq ? 'declare' : 'revise', seq, id: root.seq, result }
  })
  return { changes, owned }
}

function isOrdinaryUser(source: DecisionSource): boolean {
  return source.role === 'user' && !source.question
}

function questionSelection(row: QuestionConfirmation): Decision {
  if (row.status === 'uncertain' || row.status === 'pending') return 'uncertain'
  if (row.status !== 'answered' || row.answer?.state !== 'answered') return 'skipped'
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
    return 'uncertain'
  const targets: ReadTarget[] = []
  for (const label of selected) {
    const matching = options?.filter((option) => option.label === label)
    if (matching?.length !== 1 || matching[0].description?.trim()) return 'uncertain'
    const addresses = parseReadTargetList(label)
    if (addresses) targets.push(...addresses)
    else if (locatorCue.test(label) || qualifier.test(label) || selected.length > 1) return 'uncertain'
  }
  return { targets, basis: [row.callSeq, row.source.seq] }
}

function grouped<K, T>(values: readonly T[], keyFor: (value: T) => K): Map<K, T[]> {
  const groups = new Map<K, T[]>()
  for (const value of values) {
    const key = keyFor(value)
    const group = groups.get(key)
    if (group) group.push(value)
    else groups.set(key, [value])
  }
  return groups
}

function questionChanges(sources: readonly DecisionSource[], users: readonly DecisionSource[]): readonly Change[] {
  const calls = grouped(
    sources.filter(({ question }) => question !== undefined),
    ({ question }) => JSON.stringify([question?.callSeq, question?.callId])
  )
  const responses = new Map<number, Change[]>()
  for (const events of calls.values()) {
    const results = events.filter(({ question }) => question && question.form !== 'late')
    const [result] = results
    if (results.length !== 1 || !result.question) continue
    const { callSeq, resultSeq, arguments: parameters } = result.question
    const request = users.filter(({ seq }) => seq < callSeq).at(-1)
    if (!request || request.turn !== result.turn || request.userReplay) continue
    const requestText = request.text.trim()
    if (!selectionRequest(requestText) && !reselectionRequest(requestText)) continue
    if (result.role !== 'tool' || result.toolName !== 'ask_user_question' || result.isError !== false || result.seq !== resultSeq || callSeq >= resultSeq)
      continue
    if (
      events.some(
        ({ seq, role, question }) =>
          question?.resultSeq !== resultSeq || question.arguments !== parameters || (question.form === 'late' && (role !== 'user' || seq <= resultSeq))
      )
    )
      continue
    if (events.length > 1 && result.question.form !== 'pending') continue

    // M4-A checks consistency within the official call. B2 associates different
    // calls only by an explicit user action connecting their applicability.
    const projection = projectDecisionEffects(events, true)
    const rows = projection.questions.filter(({ question, status }) => selectionQuestion(question.question) && status !== 'settled')
    if (!rows.length) continue
    const [row] = rows
    const paired = row.form !== 'late' || projection.questions.some(({ status, question }) => status === 'settled' && question.id === row.question.id)
    const replies = events.filter(({ question }) => question?.form === 'late')
    const effective = rows.length === 1 && paired && replies.length <= 1 ? questionSelection(row) : 'uncertain'
    const decision = typeof effective === 'string' ? effective : { ...effective, basis: [request.seq, resultSeq, ...effective.basis] }
    const response: Change = { kind: 'settle', seq: row.source.seq, id: request.seq, result: decision }
    const matches = responses.get(request.seq) ?? []
    matches.push(response)
    responses.set(request.seq, matches)
  }

  const changes: Change[] = []
  for (const user of users) {
    if (user.userReplay || /^(?: {4}|\t)[ \t]*\S/mu.test(user.text)) continue
    const text = user.text.trim()
    const reselect = reselectionRequest(text)
    if (!reselect && !selectionRequest(text)) continue
    if (users.some((item) => item.seq === user.seq && item.block !== user.block)) {
      changes.push({ kind: 'hold', seq: user.seq })
      continue
    }
    const matching = responses.get(user.seq) ?? []
    changes.push({ kind: 'ask', seq: user.seq, reselect, hasQuestion: matching.length > 0 })
    if (matching.length === 1) changes.push(matching[0])
  }
  return changes
}

function foldVerification(changes: Change[]): Dependency {
  const bindings = new Map<number, Binding>()
  const pending = new Map<number, { at: number; prior?: number }>()
  let held = false
  let revision = 0
  for (const change of changes.sort((left, right) => left.seq - right.seq)) {
    switch (change.kind) {
      case 'hold':
        if (bindings.size || pending.size) held = true
        break
      case 'cancel':
        if (!held && bindings.size === 1) {
          bindings.clear()
          pending.clear()
          revision++
        } else if (bindings.size || pending.size) held = true
        break
      case 'ask': {
        if (!change.reselect && !change.hasQuestion && !bindings.size) break
        if (change.reselect && (held || bindings.size !== 1 || pending.size > 0)) {
          held = true
          break
        }
        const prior = change.reselect ? bindings.keys().next().value : undefined
        pending.set(change.seq, { at: revision, prior })
        break
      }
      case 'settle': {
        const attempt = pending.get(change.id)
        if (!attempt) break
        // A skipped first choice creates no dependency. A skipped re-selection
        // leaves the old terms in need of confirmation.
        if (change.result === 'skipped' && attempt.prior === undefined) {
          pending.delete(change.id)
          break
        }
        if (typeof change.result === 'string') break
        if (held || attempt.at !== revision || pending.size !== 1) break
        const previous = attempt.prior === undefined ? undefined : bindings.get(attempt.prior)
        if (attempt.prior !== undefined && !previous) break
        pending.delete(change.id)
        if (attempt.prior !== undefined) bindings.delete(attempt.prior)
        bindings.set(change.id, { ...change.result, basis: [...(previous?.basis ?? []), ...change.result.basis] })
        revision++
        break
      }
      case 'declare':
      case 'revise':
        if (change.kind === 'revise' && !bindings.has(change.id)) break
        if (change.result === 'uncertain') held = true
        else if (change.result === 'skipped') bindings.delete(change.id)
        else bindings.set(change.id, change.result)
        revision++
        break
    }
  }
  if (held || pending.size || bindings.size > 1) return { kind: 'uncertain' }
  const binding = bindings.values().next().value
  return binding?.targets.length ? linked(binding.targets, binding.basis) : { kind: 'unlinked' }
}

/** Resolve the current verification dependency from complete, verified original sources in one lineage. */
export function verificationDependency(sources: readonly DecisionSource[]): Dependency {
  const original = new Map<string, DecisionSource>()
  for (const source of sources) {
    const key = spanKey(source)
    const previous = original.get(key)
    if ((previous && !isDeepStrictEqual(previous, source)) || source.userReplay?.kind === 'conflict') return { kind: 'uncertain' }
    if (![source.seq, source.block, source.turn].every((value) => Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)))
      return { kind: 'uncertain' }
    original.set(key, source)
  }
  const ordered = [...original.values()].sort((left, right) => left.seq - right.seq || left.block - right.block)
  const users = ordered.filter(isOrdinaryUser)
  const projection = projectDecisionEffects(users, true)
  const changes = [...questionChanges(ordered, users)]
  const handled = new Set<string>()
  const revised = new Set(projection.effects.flatMap((effect) => ('endedBy' in effect ? [spanKey(effect.endedBy)] : [])))
  for (const source of users) {
    if (source.userReplay || !instructionAddress(source.text)) continue
    if (users.some((user) => user.seq === source.seq && user.block !== source.block)) {
      return { kind: 'uncertain' }
    }
    const current = projectedInstruction(source, projection, original)
    for (const key of current.owned) handled.add(key)
    changes.push(...current.changes)
  }

  for (const user of users) {
    const key = spanKey(user)
    if (user.userReplay || handled.has(key) || /^(?: {4}|\t)[ \t]*\S/mu.test(user.text)) continue
    const text = user.text.trim()
    if (selectionRequest(text) || reselectionRequest(text)) continue
    const unquoted = text.replace(quotedPassage, ' ')
    const proposal = proposedDecisionText(text)
    if ((chineseCancellation.test(text) || englishCancellation.test(text)) && users.every(({ seq, block }) => seq !== user.seq || block === user.block)) {
      changes.push({ kind: 'cancel', seq: user.seq })
    } else if (
      unresolvedVerificationAddress(text) !== undefined ||
      phaseCue.test(unquoted) ||
      newVersionOnly.test(unquoted) ||
      (proposal !== undefined && instructionAddress(proposal) !== undefined) ||
      (projection.uncertain.has(key) && !revised.has(key))
    ) {
      changes.push({ kind: 'hold', seq: user.seq })
    }
  }
  return foldVerification(changes)
}
