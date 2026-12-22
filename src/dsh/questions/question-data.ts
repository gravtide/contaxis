import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import type { QuestionAnswer, QuestionEvidence, QuestionItem } from '../../session/decisions'

export const questionToolName = 'ask_user_question'
export const lateQuestionKind = 'user-question-reply'

const option = z.object({ label: z.string().min(1), description: z.string().optional() })
const item = z.object({
  id: z.string().min(1),
  question: z.string().min(1),
  header: z.string().optional(),
  options: z.array(option).optional(),
  multi_select: z.boolean().optional(),
})
const argumentsSchema = z.object({ questions: z.array(item).min(1) })
const answersSchema = z.array(z.strictObject({ id: z.string(), selected: z.array(z.string()), custom: z.string().optional() }))
const immediate = z.strictObject({ answers: answersSchema })
const pending = z.strictObject({ pending: z.literal(true), callId: z.string(), message: z.string() })
const late = z.strictObject({
  kind: z.literal('answer_to_pending_question'),
  tool: z.literal(questionToolName),
  callId: z.string(),
  questions: z.array(z.unknown()),
  answers: answersSchema,
})

export type RawAnswers = z.infer<typeof answersSchema>

export function json(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

export function readQuestions(args: unknown): readonly QuestionItem[] | undefined {
  const parsed = argumentsSchema.safeParse(args)
  if (!parsed.success) return undefined
  const { questions } = parsed.data
  if (new Set(questions.map(({ id }) => id)).size !== questions.length) return undefined
  return questions.map(({ multi_select, ...question }) => ({ ...question, ...(multi_select === undefined ? {} : { multiSelect: multi_select }) }))
}

function readAnswers(questions: readonly QuestionItem[], answers: RawAnswers) {
  if (answers.length !== questions.length) return undefined
  const byId = new Map(answers.map((answer) => [answer.id, answer]))
  if (byId.size !== answers.length) return undefined
  const result: (QuestionItem & { answer: QuestionAnswer })[] = []
  for (const question of questions) {
    const reply = byId.get(question.id)
    if (!reply) return undefined
    const { selected, custom } = reply
    if (
      new Set(selected).size !== selected.length ||
      (custom !== undefined && !custom.trim()) ||
      (!question.multiSelect && selected.length + Number(custom !== undefined) > 1) ||
      selected.some((label) => question.options?.filter(({ label: option }) => option === label).length !== 1)
    )
      return undefined
    const answer: QuestionAnswer =
      selected.length || custom !== undefined ? { state: 'answered', selected, ...(custom === undefined ? {} : { custom }) } : { state: 'skipped' }
    result.push({ ...question, answer })
  }
  return result
}

type Call = Pick<QuestionEvidence, 'arguments' | 'callSeq' | 'callId' | 'resultSeq'>

export function readResult(call: Call, text: string, timed: boolean): QuestionEvidence | undefined {
  const questions = readQuestions(json(call.arguments))
  if (!questions) return undefined
  const value = json(text)
  const waiting = pending.safeParse(value)
  if (waiting.success) return timed && waiting.data.callId === call.callId ? { ...call, form: 'pending', questions } : undefined
  const answer = immediate.safeParse(value)
  const answered = answer.success && readAnswers(questions, answer.data.answers)
  if (answered) return { ...call, form: 'immediate', questions: answered }
}

export function readLateResult(call: QuestionEvidence & { form: 'pending' }, callId: ToolCallId, text: string) {
  const reply = late.safeParse(json(text))
  if (!reply.success || reply.data.callId !== callId || call.callId !== callId || !isDeepStrictEqual(reply.data.questions, call.questions)) return undefined
  const questions = readAnswers(call.questions, reply.data.answers)
  if (questions) return { evidence: { ...call, form: 'late', questions } satisfies QuestionEvidence, answers: reply.data.answers }
}
