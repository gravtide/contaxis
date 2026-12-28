import { mkdirSync, mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import CordisLoader from '@deepseek-ai/cordis-plugin-loader'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent, AgentOptions, AgentSetup } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import AgentPresetRegistry from '@deepseek-ai/dsh-agent-preset-registry'
import Commands from '@deepseek-ai/dsh-commands'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import LlmRuntime, { CONTEXT_WINDOW_EXCEEDED_CODE, IMAGE_OFFLOAD_REQUIRED_CODE, createUserMessage, LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk, TextBlock } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as checkpointPolicy from '@deepseek-ai/dsh-session-checkpoint-policy'
import PersistedSessionData from '@deepseek-ai/dsh-session-data-persisted'
import * as sessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjections from '@deepseek-ai/dsh-session-projection'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import { estimateContent, estimateMessage, estimateToolsTokens, ROLE_OVERHEAD } from '@deepseek-ai/dsh-token-meter/estimate'
import * as nativeTools from '@deepseek-ai/dsh-tool-registry-native'
import Tools, { defineTool } from '@deepseek-ai/dsh-tools'

const agentOptions = { provider: 'fixture', model: 'fixture' }
const defaultModelRoute = { contextWindow: 100_000 }
const toolName = 'fixture_read'
const text = (value: string): TextBlock => ({ type: 'text', text: value })

type Outcome = 'answer' | 'answer-without-finish' | 'empty-max-tokens' | 'overflow' | 'offload' | 'tool'
interface FixtureToolCall {
  readonly name: string
  readonly arguments: Record<string, unknown>
  readonly callId?: string
}

interface FixtureModelRoute {
  readonly contextWindow: number
  /** Independent adapter threshold for scripts that need to induce a provider-side overflow. */
  readonly maxInputTokens?: number
}

interface ModelReply {
  readonly outcome: Outcome
  readonly offloadImages?: number
  readonly beforeReply?: () => Promise<void>
  readonly tool?: FixtureToolCall
  readonly tools?: readonly FixtureToolCall[]
}

class FixtureModel extends LlmAdapter {
  readonly requests: {
    readonly sessionId: SessionId | undefined
    readonly messages: GenerateOptions['messages']
    readonly toolNames: readonly string[]
    readonly tools: GenerateOptions['tools']
    readonly provider: string
    readonly model: string
    readonly purpose: GenerateOptions['purpose']
    readonly maxTokens: number | undefined
    readonly estimatedInputTokens: number
    readonly outcome: Outcome
  }[] = []
  private readonly routes = new Map<string, FixtureModelRoute>()
  private readonly pending = new Map<SessionId, ModelReply[]>()

  enqueue(agent: Agent, ...replies: ModelReply[]) {
    this.pending.set(agent.session.id, [...(this.pending.get(agent.session.id) ?? []), ...replies])
  }

  setRoute(model: string, route: FixtureModelRoute) {
    this.routes.set(model, { ...route })
  }

  async resolveModel(provider: string, model: string) {
    const { contextWindow } = this.routes.get(model) ?? defaultModelRoute
    return { provider, id: model, name: model, context: { contextWindow } }
  }

  async *stream({ sessionId, messages, tools, provider, model, purpose, maxTokens }: GenerateOptions): AsyncGenerator<StreamChunk> {
    const reply = sessionId === undefined || purpose !== undefined ? undefined : this.pending.get(sessionId)?.shift()
    const estimatedInputTokens = messages.reduce(
      (sum, message) => sum + (message.id !== undefined ? estimateMessage(message) : ROLE_OVERHEAD + estimateContent(message.content)),
      estimateToolsTokens({ config: { provider, model }, ...(tools === undefined ? {} : { tools }) })
    )
    const limit = this.routes.get(model)?.maxInputTokens
    const outcome = limit !== undefined && estimatedInputTokens > limit ? 'overflow' : (reply?.outcome ?? 'answer')
    const requestNumber = this.requests.length + 1
    this.requests.push({
      sessionId,
      provider,
      model,
      purpose,
      maxTokens,
      estimatedInputTokens,
      messages: structuredClone(messages),
      tools: structuredClone(tools),
      toolNames: tools?.map(({ name }) => name) ?? [],
      outcome,
    })
    await reply?.beforeReply?.()

    if (outcome === 'empty-max-tokens') {
      yield { type: 'finish', reason: { kind: 'max-tokens' } }
      return
    }
    if (outcome === 'overflow') {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE, message: 'Fixture context overflow' },
        },
      }
      return
    }
    if (outcome === 'offload') {
      yield {
        type: 'finish',
        reason: {
          kind: 'error',
          failure: {
            code: IMAGE_OFFLOAD_REQUIRED_CODE,
            message: 'Fixture image offload required',
            offloadImages: reply?.offloadImages ?? 1,
          },
        },
      }
      return
    }
    if (outcome === 'tool') {
      const calls = reply?.tools ?? [reply?.tool ?? { name: toolName, arguments: {} }]
      for (const [index, call] of calls.entries()) {
        yield { type: 'block-start', index, blockType: 'tool-call' }
        yield {
          type: 'block-end',
          index,
          block: {
            type: 'tool-call',
            id: ToolCallId(call.callId ?? (index === 0 ? `fixture-${requestNumber}` : `fixture-${requestNumber}-${index}`)),
            name: call.name,
            arguments: JSON.stringify(call.arguments),
          },
        }
      }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'block-end', index: 0, block: text('Fixture answer') }
    if (outcome === 'answer') yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

export class FixtureCompaction extends BasicCompactionEngine {
  async summarize() {
    return { summary: [text('Fixture checkpoint')], provider: 'local', model: 'template' }
  }
}

export function registerReadTool(ctx: Context, value: string) {
  return ctx.tools.register(
    defineTool({
      name: toolName,
      description: 'Read a synthetic record',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, result) => [text(result)] },
      execute: async () => value,
    })
  )
}

export async function send(agent: Agent, prompt: string) {
  agent.followup(createUserMessage({ content: [text(prompt)], source: { kind: 'user' } }))
  await agent.whenIdle()
}

function presetSetup(ctx: Context, preset: string): AgentSetup {
  return async (scope) => {
    await ctx.agentPresets.mount(scope, preset)
  }
}

export const managedPreset = 'fixture-managed'
export const emptyPreset = 'fixture-empty'

export interface DshFixture {
  readonly ctx: Context
  readonly model: FixtureModel
  readonly workspace: string
  create(id: string, preset?: string, options?: AgentOptions): ReturnType<AgentRegistry['create']>
  resume(id: SessionId, preset?: string, options?: AgentOptions): ReturnType<AgentRegistry['resume']>
}

export async function withDshFixture(run: (fixture: DshFixture) => Promise<void>) {
  const ctx = new Context()
  const temp = mkdtempDisposableSync(join(tmpdir(), 'contaxis-m1-'))
  try {
    const workspace = join(temp.path, 'workspace')
    mkdirSync(workspace)
    ctx.baseUrl = pathToFileURL(join(temp.path, 'package.json')).href
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionData)
    await ctx.plugin(SessionProjections)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(Tools)
    await ctx.plugin(nativeTools)
    await ctx.plugin(AgentRegistry)
    await ctx.plugin(AgentLoop)
    await ctx.plugin(TokenMeter)
    await ctx.plugin(Commands)
    await ctx.plugin(sessionPersistence, { root: temp.path, compression: 'none' })
    await ctx.plugin(checkpointPolicy)
    await ctx.plugin(CordisLoader)
    await ctx.plugin(AgentPresetRegistry, { default: managedPreset })

    const model = new FixtureModel()
    ctx.llm.registerAdapter([agentOptions.provider], model)
    await run({
      ctx,
      model,
      workspace,
      create: (id, preset = managedPreset, options) =>
        ctx.agents.create({ sessionId: SessionId(id), agentOptions: { ...agentOptions, ...options }, setup: presetSetup(ctx, preset) }),
      resume: (id, preset = managedPreset, options) =>
        ctx.agents.resume({ resumeSessionId: id, agentOptions: { ...agentOptions, ...options }, setup: presetSetup(ctx, preset) }),
    })
  } finally {
    try {
      await ctx.fiber.dispose()
    } finally {
      temp.remove()
    }
  }
}
