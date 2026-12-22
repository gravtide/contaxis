import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import Storage from '@deepseek-ai/dsh-storage'
import * as storageDomain from '@deepseek-ai/dsh-storage-domain'
import * as storageJson from '@deepseek-ai/dsh-storage-json'
import * as askUser from '@deepseek-ai/dsh-tool-ask-user'
import UserQuestions, { UserQuestionError } from '@deepseek-ai/dsh-user-questions'
import type { AskUserQuestionAnswer, AskUserQuestionItem } from '@deepseek-ai/dsh-user-questions/types'
import ContaxisEngine from '../../src/dsh/engine/engine'
import * as preset from '../../src/dsh/preset'
import { withCapacityFixture, type CapacityComposition } from './capacity-fixture'
import { send } from './dsh-fixture'
import type { ReadFixture } from './read-fixture'

export const questionTool = 'ask_user_question'

/** Model-facing schema fields. The official plugin converts multi_select for the client. */
export type ModelQuestion = Pick<AskUserQuestionItem, 'id' | 'question' | 'header' | 'options'> & { readonly multi_select?: boolean }
export type QuestionResponse = AskUserQuestionAnswer | 'defer' | 'cancel'

export async function mountQuestionStorage(ctx: Context, root: string) {
  await ctx.plugin(Storage)
  await ctx.plugin(storageJson, { root })
  await ctx.plugin(storageDomain, { backend: 'json' })
  return ctx.storageDomain
}

function questionClient({ ctx, model }: ReadFixture) {
  const responses = new WeakMap<Agent, QuestionResponse>()
  ctx.on('user-questions/request', async ({ agent }, next) => {
    if (!agent) return next()
    const response = responses.get(agent)
    responses.delete(agent)
    if (!response || response === 'defer') return next()
    if (response === 'cancel') throw new UserQuestionError('Question cancelled by the fixture client', 'ASK_CANCELLED')
    return structuredClone(response)
  })
  let calls = 0
  return {
    async ask(
      agent: Agent,
      questions: readonly ModelQuestion[],
      response: QuestionResponse,
      { callId = 'fixture-question-' + ++calls, prompt = 'Ask me to resolve the choices.' } = {}
    ) {
      assert.ok(!responses.has(agent), 'A fixture question is already in flight for this agent')
      responses.set(agent, response)
      try {
        model.enqueue(agent, { outcome: 'tool', tool: { name: questionTool, arguments: { questions }, callId } })
        await send(agent, prompt)
        assert.ok(!responses.has(agent), 'The DSH question client did not receive the scripted call')
        return ToolCallId(callId)
      } finally {
        responses.delete(agent)
      }
    },
    answer(agent: Agent, callId: ToolCallId, batch: AskUserQuestionAnswer) {
      return ctx.userQuestions.answer(agent, callId, batch)
    },
    state(agent: Agent) {
      const view = ctx.sessionProjections.getProjections(agent.session, ['userQuestions'])
      assert.equal(view.asOfSeq, agent.session.seq - 1)
      assert.ok(!view.meta.userQuestions.error)
      const state = view.values.userQuestions
      assert.ok(state, 'The host did not return the question projection')
      return state
    },
  }
}

export interface QuestionFixture extends ReadFixture {
  readonly questions: ReturnType<typeof questionClient>
  readonly storageRoot: string
}

interface QuestionFixtureOptions {
  readonly mode?: 'legacy' | 'timed'
  readonly placement?: 'root' | 'preset'
  readonly composition?: Pick<CapacityComposition, 'engine' | 'preset' | 'bindPresetPolicy'>
}

/** Boot the real capacity fixture with question UI responses and a separate temporary JSON store. */
export async function withQuestionFixture(
  run: (fixture: QuestionFixture) => Promise<void>,
  { mode = 'timed', placement = 'preset', composition = { engine: ContaxisEngine, preset } }: QuestionFixtureOptions = {}
) {
  await withCapacityFixture(
    async (fixture) => {
      await run({ ...fixture, questions: questionClient(fixture), storageRoot: join(dirname(fixture.workspace), 'question-storage') })
    },
    {
      ...composition,
      async preparePreset({ ctx, workspace }) {
        await ctx.plugin(UserQuestions)
        await mountQuestionStorage(ctx, join(dirname(workspace), 'question-storage'))
        const config = { mode, timeout: 1 }
        if (placement === 'root') {
          await ctx.plugin(askUser, config)
          return []
        }
        ctx.loader.builtins['fixture-ask-user'] = askUser
        return [{ id: 'tool-ask-user', name: 'cordis:fixture-ask-user', config }]
      },
    }
  )
}
