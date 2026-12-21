import { Context, type Plugin } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { z } from 'zod'
import { createLocalManagement } from './local-management'
import type { ContaxisObserver } from './observer'
import { localManagementAccess, type LocalManagementStatus } from './ownership'
import { createRecallHandler, inspectRecallRanges } from './recall'

export const name = 'contaxis-preset'
export const inject = ['contaxisHost', 'commands']

interface PresetConfig {
  readonly localManagement?: boolean
  readonly capacityManagement?: boolean
}

export const Config: NonNullable<Plugin.Base<PresetConfig>['Config']> = z
  .object({ localManagement: z.boolean().default(false), capacityManagement: z.boolean().default(false) })
  .default({ localManagement: false, capacityManagement: false })

type ReadView = ReturnType<ContaxisObserver['read']>
function estimateTokens(agent: Agent, meter: TokenMeter | undefined): number | 'unknown' {
  try {
    return meter?.measure(agent.session).totalTokens ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

function formatStatus(agent: Agent, view: ReadView, tokens: number | 'unknown', localManagement: LocalManagementStatus): string {
  const { snapshot, requests, attempts, returned, failed, cancelled, unknown, unmapped, latest } = view
  const available = snapshot && !snapshot.uncertain
  return [
    `Contaxis active. Agent ${agent.status}. Estimated tokens ${tokens}.`,
    `Local management ${localManagement}.`,
    `Visible nodes ${available ? snapshot.visible.length : 'unknown'}. Adopted replacements ${available ? snapshot.replacements : 'unknown'}.`,
    `Requests ${requests}, attempts ${attempts}, returned ${returned}, failed ${failed}, cancelled ${cancelled}, outcome unknown ${unknown}.`,
    `Presented nodes this runtime ${view.presented.size}. Returned attempts with unknown range ${unmapped}.`,
    ...(latest ? [`Latest attempt ${latest.turn}/${latest.step}/${latest.attempt} ${latest.outcome}.`] : []),
  ].join('\n')
}

function eventPositions(seqs: readonly number[]): string {
  if (seqs.length === 0) return 'none'
  const displayed = seqs
    .slice(0, 4)
    .map((seq) => `#${seq}`)
    .join(', ')
  return seqs.length > 4 ? `${displayed} +${seqs.length - 4}` : displayed
}

function formatInspect(view: ReadView): string {
  const { snapshot, presented } = view
  if (!snapshot || snapshot.uncertain) return 'Visible positions and original coverage are unknown.'
  const nodes = snapshot.visible.slice(-6)
  const rows = nodes.map(({ seq, role, empty, sources, replaced }) => {
    const receipt = presented.get(seq)
    const reply = empty ? 'empty node' : receipt ? `presented via reply #${receipt.replySeq}` : 'presentation unknown'
    const spans = receipt?.original.slice(0, 3).map(({ span, replySeq }) => `block ${span.block} [${span.start}, ${span.end}) via reply #${replySeq}`) ?? []
    const coverage = spans.length ? spans.join(', ') : 'unknown'
    const additional = receipt && receipt.original.length > spans.length ? ` +${receipt.original.length - spans.length} ranges` : ''
    const missing = spans.length && !receipt?.complete ? '; remaining coverage unknown' : ''
    return `#${seq} ${role}; sources ${eventPositions(sources)}; replaced ${eventPositions(replaced)}; ${reply}; original ${coverage}${additional}${missing}.`
  })
  return [`Visible nodes ${nodes.length} of ${snapshot.visible.length} at revision ${snapshot.revision}.`, ...rows].join('\n')
}

async function installCapacityRequestTool(ctx: Context, canManage: (agent: Agent) => boolean) {
  const api = await import('@deepseek-ai/dsh-tools').catch(() => undefined)
  if (!api) return undefined
  const requested = new WeakSet<Agent>()
  const installed = new Map<Agent, () => void>()
  const name = 'contaxis_request_compaction'
  const tool = api.defineTool({
    name,
    description: 'Request an ordinary capacity review at the next model step. This does not force compaction.',
    host: 'independent',
    parameters: { reason: { type: 'string', required: true, description: 'Brief reason for checking capacity.' } },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ reason }, { agent, toolStep, parent, signal }) {
      if (!agent || !canManage(agent) || toolStep?.agent !== agent || parent || signal.aborted || !installed.has(agent)) {
        return 'Capacity review is unavailable for this call.'
      }
      if (!reason.trim() || reason.length > 400) return 'Provide a brief reason of at most 400 characters.'
      if (requested.has(agent)) return 'Capacity review is already requested for the next normal step.'
      requested.add(agent)
      return 'Capacity review requested for the next normal step, subject to pressure and protection checks.'
    },
  })

  function release(agent: Agent) {
    installed.get(agent)?.()
    installed.delete(agent)
    requested.delete(agent)
  }

  function register(agent: Agent) {
    if (!canManage(agent)) {
      release(agent)
      return
    }
    if (installed.has(agent)) return
    try {
      const tools = agent.ctx.get('tools')
      if (!tools || tools.get(name, agent)) return
      installed.set(agent, tools.register(tool))
    } catch {
      // An unavailable tool registry leaves the ordinary Agent unchanged.
    }
  }

  ctx.on('agent/created', ({ agent }) => {
    register(agent)
  })
  ctx.effect(() => ctx[Context.root].on('agent/disposed', ({ agent }) => release(agent)))
  ctx.effect(() =>
    ctx[Context.root].on('session/event', (session, event) => {
      const agent = ctx.get('agents')?.get(session.id)
      if (agent?.session !== session) return
      if (event.type === 'agent-preset/selected') register(agent)
      if (event.type === 'step/start') requested.delete(agent)
    })
  )
  ctx.effect(() => () => {
    for (const agent of installed.keys()) release(agent)
  })
  for (const agent of ctx.get('agents')?.list() ?? []) register(agent)
  return (agent: Agent) => requested.has(agent)
}

export async function apply(ctx: Context, config: PresetConfig = {}): Promise<void> {
  const host = ctx.contaxisHost
  const preset = host.attachPreset()
  const enabled = config.localManagement === true
  const capacityEnabled = enabled && config.capacityManagement === true
  const accessFor = (agent: Agent) => localManagementAccess(ctx, agent, enabled)
  const canManage = (agent: Agent) => accessFor(agent).status === 'ready'
  let manage: ReturnType<typeof createLocalManagement> | undefined
  let capacity: ReturnType<typeof import('./capacity').createCapacityManagement> | undefined
  let reviewRequested: Awaited<ReturnType<typeof installCapacityRequestTool>>
  ctx.effect(() => preset.dispose)
  ctx.on('agent/pre-step', async ({ agent, turn, step, signal, messages, modelSelection }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    try {
      preset.bind(agent, { turn, step }, signal)
    } catch {
      // A missed registration leaves this step unobserved.
      return decision
    }
    await manage?.(agent, signal, { turn, step, messages: decision.messages.filter((message) => messages.includes(message)) })
    await capacity?.onStep(agent, { turn, step, admitted: decision.messages, target: modelSelection }, signal)
    return decision
  })
  const recall = enabled ? createRecallHandler(ctx, canManage) : undefined
  if (recall) manage = createLocalManagement(ctx, (agent) => canManage(agent) && !recall.protects(agent), canManage)
  if (capacityEnabled && manage && recall) {
    const local = manage
    const modules = await Promise.all([import('./capacity'), import('./engine')]).catch(() => undefined)
    if (modules) {
      const [{ createCapacityManagement }, { default: engine }] = modules
      capacity = createCapacityManagement(ctx, {
        engine,
        protects: (agent, input) => recall.protects(agent) || local.protects(agent, input),
        retainedReadSeqs: local.retainedReadSeqs,
      })
      reviewRequested = await installCapacityRequestTool(ctx, (agent) => accessFor(agent).engine instanceof engine)
    }
  }
  ctx.commands.register({
    name: 'contaxis',
    description: capacityEnabled
      ? 'Show status, inspect event positions, recall a range, or compact historical context.'
      : recall
        ? 'Show status, inspect event positions, or recall an exact historical range.'
        : 'Show Contaxis status or inspect visible event positions.',
    input: {
      hint: capacityEnabled
        ? 'status | inspect | recall #event block [start,end) | compact'
        : recall
          ? 'status | inspect | recall #event block [start,end)'
          : 'status | inspect',
    },
    recordInput: false,
    async handler(invocation): Promise<CommandResult> {
      const { agent, rawInput } = invocation
      const action = rawInput.trim()
      if (capacityEnabled && /^compact(?:\s|$)/u.test(action)) {
        if (action !== 'compact') return { kind: 'error', text: 'Usage: /contaxis compact (no arguments)' }
        return capacity?.compact(invocation) ?? { kind: 'error', text: 'Capacity management is unavailable in this preset.' }
      }
      if (recall && /^recall(?:\s|$)/u.test(action)) return recall(invocation)
      if (action !== 'status' && action !== 'inspect') {
        return {
          kind: 'error',
          text: capacityEnabled
            ? 'Use /contaxis status, /contaxis inspect, /contaxis recall #18 0 [6,15), or /contaxis compact.'
            : recall
              ? 'Use /contaxis status, /contaxis inspect, or /contaxis recall #18 0 [6,15).'
              : 'Use /contaxis status or /contaxis inspect.',
        }
      }
      const view = host.read(agent.session)
      if (action === 'status') {
        const status = formatStatus(agent, view, estimateTokens(agent, ctx.get('tokenMeter')), accessFor(agent).status)
        const issue = recall?.lastIssue(agent)
        const rows = [status]
        if (capacityEnabled) rows.push(capacity?.status(agent) ?? 'Capacity management blocked: controlled engine unavailable.')
        if (reviewRequested?.(agent)) rows.push('Capacity review requested for the next normal step.')
        if (issue) rows.push('Recall blocked: ' + issue)
        return { kind: 'success', text: rows.join('\n') }
      }
      const text = formatInspect(view)
      const ranges = recall && canManage(agent) && view.snapshot ? await inspectRecallRanges(ctx, agent, view.snapshot) : []
      return { kind: 'success', text: [text, ...ranges].join('\n') }
    },
  })
}
