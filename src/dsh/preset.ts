import { Context, type Plugin } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { CommandDefinitionId, type CommandInvocation, type CommandResult } from '@deepseek-ai/dsh-commands'
import type { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { z } from 'zod'
import { activeMemoryReasons, type MemoryEntry } from '../memory/obligations'
import { createLocalManagement } from './local/local-management'
import type { ContaxisObserver } from './observe/observer'
import { localManagementAccess, type LocalManagementStatus } from './ownership'
import { installRequestInputGuard } from './local/request-input-guard'
import { createRecallHandler, inspectRecallRanges } from './recall/recall'
import { historyToolName } from '../recovery/evidence'
import type { registerHistoryTool } from './recall/history-tool'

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

const brand = 'Contaxis: '

/** Prefix one user-facing result once; the first line closes as a sentence. */
function branded(result: CommandResult): CommandResult {
  const text = result.text
  if (text === undefined) return result
  const sentence = /[.!?)]$/u.test(text) ? text : text + '.'
  const output = brand + sentence
  return result.kind === 'error' ? { kind: 'error', text: output } : { ...result, text: output }
}

function formatTokens(count: number): string {
  return count < 1000 ? String(count) : Math.round(count / 1000) + 'k'
}

function formatStatus(
  agent: Agent,
  view: ReadView,
  tokens: number | 'unknown',
  localManagement: LocalManagementStatus,
  usage?: { used: number; limit: number }
) {
  const { snapshot, requests, attempts, returned, failed, cancelled, unknown, unmapped, latest } = view
  const available = snapshot && !snapshot.uncertain
  const context = usage
    ? `Context usage ${formatTokens(usage.used)} of ${formatTokens(usage.limit)} (${Math.round((usage.used / usage.limit) * 100)}%).`
    : `Estimated tokens ${tokens}.`
  return {
    qualitative: [`Agent ${agent.status}. ${context}`, `Local management ${localManagement}.`],
    ledger: [
      `Visible nodes ${available ? snapshot.visible.length : 'unknown'}. Adopted replacements ${available ? snapshot.replacements : 'unknown'}.`,
      `Requests ${requests}, attempts ${attempts}, returned ${returned}, failed ${failed}, cancelled ${cancelled}, outcome unknown ${unknown}.`,
      `Presented nodes this runtime ${view.presented.size}. Returned attempts with unknown range ${unmapped}.`,
      ...(latest ? [`Latest attempt ${latest.turn}/${latest.step}/${latest.attempt} ${latest.outcome}.`] : []),
    ],
  }
}

function eventPositions(seqs: readonly number[]): string {
  if (seqs.length === 0) return 'none'
  const displayed = seqs
    .slice(0, 4)
    .map((seq) => `#${seq}`)
    .join(', ')
  return seqs.length > 4 ? `${displayed} +${seqs.length - 4}` : displayed
}

function formatInspect(view: ReadView): { summary: string; rows: string[] } {
  const { snapshot, presented } = view
  if (!snapshot || snapshot.uncertain) return { summary: 'Visible positions and original coverage are unknown.', rows: [] }
  const nodes = snapshot.visible.slice(-6)
  const rows = nodes.map(({ seq, role, empty, sources, replaced }) => {
    const receipt = presented.get(seq)
    const reply = empty ? 'empty node' : receipt ? `presented via reply #${receipt.replySeq}` : 'presentation unknown'
    const spans = receipt?.original.slice(0, 3).map(({ span, replySeq }) => `block ${span.block} [${span.start}, ${span.end}) via reply #${replySeq}`) ?? []
    const coverage = spans.length ? spans.join(', ') : 'unknown'
    const additional = receipt && receipt.original.length > spans.length ? ` +${receipt.original.length - spans.length} ranges` : ''
    const missing = spans.length && !receipt?.complete ? ', remaining coverage unknown' : ''
    return `#${seq} ${role}\tsources ${eventPositions(sources)}, replaced ${eventPositions(replaced)}, ${reply}, original ${coverage}${additional}${missing}.`
  })
  return { summary: `Visible nodes ${nodes.length} of ${snapshot.visible.length} at revision ${snapshot.revision}.`, rows }
}

async function installCapacityTools(ctx: Context, canManage: (agent: Agent) => boolean) {
  const modules = await Promise.all([import('@deepseek-ai/dsh-tools'), import('./recall/history-tool')]).catch(() => undefined)
  if (!modules) return undefined
  const [api, history] = modules
  const requested = new WeakSet<Agent>()
  const installed = new Map<Agent, { dispose(): Promise<void>; history?: ReturnType<typeof registerHistoryTool> }>()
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

  async function release(agent: Agent) {
    const binding = installed.get(agent)
    installed.delete(agent)
    requested.delete(agent)
    await binding?.dispose()
  }

  async function register(agent: Agent) {
    if (!canManage(agent)) {
      await release(agent)
      return
    }
    if (installed.has(agent) || !agent.ctx.get('tools')) return
    const binding: NonNullable<ReturnType<typeof installed.get>> = { dispose: async () => {} }
    installed.set(agent, binding)
    const fiber = agent.ctx.plugin({
      name: 'contaxis-capacity-tools',
      apply(scope) {
        if (!canManage(agent)) return
        const tools = scope.get('tools')
        if (!tools) return
        const available = (subject: Agent) => subject === agent && canManage(agent) && installed.get(agent) === binding
        if (!tools.get(name, agent)) tools.register(tool)
        if (!tools.get(historyToolName, agent)) binding.history = history.registerHistoryTool(scope, available)
      },
    })
    binding.dispose = fiber.dispose
    try {
      await fiber
    } catch {
      // An unavailable or conflicting registry leaves the ordinary Agent unchanged.
      if (installed.get(agent) === binding) await release(agent)
    }
  }

  ctx.on('agent/created', async ({ agent }) => {
    await register(agent)
    return undefined
  })
  ctx.effect(() =>
    ctx[Context.root].on('agent/disposed', ({ agent }) => {
      void release(agent)
    })
  )
  ctx.effect(() =>
    ctx[Context.root].on('session/event', (session, event) => {
      const agent = ctx.get('agents')?.get(session.id)
      if (agent?.session !== session) return
      if (event.type === 'agent-preset/selected') void register(agent)
      if (event.type === 'step/start') requested.delete(agent)
    })
  )
  ctx.effect(() => async () => {
    await Promise.allSettled([...installed.keys()].map(release))
  })
  for (const agent of ctx.get('agents')?.list() ?? []) await register(agent)
  return {
    requested: (agent: Agent) => requested.has(agent),
    history: (agent: Agent) => installed.get(agent)?.history,
    describe: history.formatHistoryRecall,
  }
}

function formatMemoryInspect(entries: readonly MemoryEntry[], at: number): string[] {
  const rows: string[] = []
  for (const entry of entries) {
    const reasons = activeMemoryReasons(entry, at)
    if (!reasons.length) continue
    const { seq, block, start, end } = entry.source.span
    const basis = reasons
      .slice(0, 2)
      .map(({ kind, basis }) => kind + ' #' + basis.seq)
      .join(', ')
    const duty = reasons.some((reason) => reason.duty === 'verbatim') ? 'keep verbatim' : 'keep recoverable'
    const used = entry.lastUse && entry.lastUse.seq <= at ? '; used at #' + entry.lastUse.seq : ''
    rows.push('Memory #' + seq + ' block ' + block + ' [' + start + ',' + end + ') ' + duty + ' (' + basis + ')' + used + '.')
    if (rows.length === 3) break
  }
  return rows
}

export async function apply(ctx: Context, config: PresetConfig = {}): Promise<void> {
  const host = ctx.contaxisHost
  const preset = host.attachPreset()
  const enabled = config.localManagement === true
  const capacityEnabled = enabled && config.capacityManagement === true
  const accessFor = (agent: Agent) => localManagementAccess(ctx, agent, enabled)
  const canManage = (agent: Agent) => accessFor(agent).status === 'ready'
  let manage: ReturnType<typeof createLocalManagement> | undefined
  let capacity: ReturnType<typeof import('./capacity/capacity').createCapacityManagement> | undefined
  let capacityTools: Awaited<ReturnType<typeof installCapacityTools>>
  ctx.effect(() => preset.dispose)
  const onEnter: Parameters<typeof installRequestInputGuard>[2] = async ({ agent, turn, step, signal, messages, modelSelection }, decision, input) => {
    try {
      preset.bind(agent, { turn, step }, signal)
    } catch {
      // A missed registration leaves this step unobserved.
      return
    }
    manage?.proposeVerification(agent, input)
    if (input && capacity && recall && manage) {
      try {
        const located = await manage.locateAutomatic(agent, { turn, step }, input, signal)
        if (located?.valid()) await recall.stageAutomatic(agent, { turn, step, input: decision.messages, ...located }, signal)
      } catch (error) {
        ctx.logger.debug('Contaxis could not verify automatic read recovery for the current step.', error)
      }
    }
    await manage?.(agent, signal, { turn, step, messages: decision.messages.filter((message) => messages.includes(message)) })
    await capacity?.onStep(agent, { turn, step, admitted: decision.messages, target: modelSelection }, signal)
  }
  const guard = capacityEnabled ? await installRequestInputGuard(ctx, canManage, onEnter) : undefined
  if (!guard)
    ctx.on('agent/pre-step', async (step, next) => {
      const decision = await next()
      if (decision.kind === 'enter') await onEnter(step, decision, undefined)
      return decision
    })
  const recall = enabled
    ? createRecallHandler(ctx, canManage, {
        ...(capacityEnabled && {
          registerRequest: guard?.registerRequest,
          canFitRecall: (agent, tokens, seqs, signal) => capacity?.canFitRecall(agent, tokens, seqs, signal) ?? Promise.resolve(false),
          async locateHistory(agent, span, signal) {
            if (!capacityTools) return undefined
            const location = await capacityTools.history(agent)?.locate(agent, span, signal)
            if (location) return { kind: location.missing.length ? 'error' : 'success', text: capacityTools.describe(location) }
          },
        }),
      })
    : undefined
  if (recall) manage = createLocalManagement(ctx, (agent) => canManage(agent) && !recall.protects(agent), canManage, capacityEnabled)
  if (capacityEnabled && manage && recall) {
    const local = manage
    const modules = await Promise.all([import('./capacity/capacity'), import('./engine/engine'), import('./capacity/paging')]).catch(() => undefined)
    if (modules) {
      const [{ createCapacityManagement }, { default: engine }, { createFirstResultPager }] = modules
      const pageFirstResults = await createFirstResultPager(ctx)
      capacity = createCapacityManagement(ctx, {
        engine,
        ...{ verificationReads: local.verificationReads },
        protects: (agent, input) => local.protects(agent, input) || recall.lockedSeqs(agent) === undefined,
        recallPlan: recall.recallPlan,
        retainedReadSeqs: (agent) => [...local.retainedReadSeqs(agent), ...(recall.lockedSeqs(agent) ?? [])],
        pageFirstResults,
        previewFirstResults: pageFirstResults.preview,
      })
      const ownsCapacity = (agent: Agent) => accessFor(agent).engine instanceof engine
      const questions = ctx.get('contaxisQuestions')
      if (questions) ctx.effect(() => questions.attachPreset(ctx, ownsCapacity))
      capacityTools = await installCapacityTools(ctx, ownsCapacity)
    }
  }
  ctx.commands.register({
    name: 'ctx',
    description: 'Show Contaxis status: agent state, context estimate, and management readiness.',
    recordInput: false,
    async handler(invocation): Promise<CommandResult> {
      const { agent, rawInput, signal } = invocation
      if (rawInput.trim().length > 0) return branded({ kind: 'error', text: '/ctx does not take arguments.' })
      const view = host.read(agent.session)
      const usage = capacity ? await capacity.usage(agent, signal) : undefined
      const { qualitative, ledger } = formatStatus(agent, view, estimateTokens(agent, ctx.get('tokenMeter')), accessFor(agent).status, usage)
      const issue = recall?.lastIssue(agent)
      const rows = [...qualitative]
      if (capacityEnabled) rows.push(capacity?.status(agent) ?? 'Capacity management blocked: controlled engine unavailable.')
      if (capacityTools?.requested(agent)) rows.push('Capacity review requested for the next normal step.')
      if (issue) rows.push('Recall blocked: ' + issue)
      rows.push(...ledger)
      return branded({ kind: 'success', text: rows.join('\n') })
    },
  })
  ctx.commands.register({
    name: 'probe',
    description: 'Probe the evidence behind the visible context: sources, replacements, memory, and recallable ranges.',
    recordInput: false,
    async handler(invocation): Promise<CommandResult> {
      const { agent, rawInput, signal } = invocation
      if (rawInput.trim().length > 0) return branded({ kind: 'error', text: '/probe does not take arguments.' })
      const view = host.read(agent.session)
      const { summary, rows } = formatInspect(view)
      const known = view.snapshot !== undefined && !view.snapshot.uncertain
      const inspection = recall && canManage(agent) && view.snapshot ? await inspectRecallRanges(ctx, agent, view.snapshot) : { rows: [], ranges: 0 }
      const ranges = inspection.rows
      const headline = known ? `${summary} ${inspection.ranges} range${inspection.ranges === 1 ? '' : 's'} can be recalled.` : summary
      const memory = formatMemoryInspect(manage?.memoryOf(agent) ?? [], agent.session.seq - 1)
      const tools = capacityTools
      const history = await tools?.history(agent)?.inspectWithMemory(agent, 3 - memory.length, signal)
      const historicalRanges =
        tools && history ? history.locations.slice(0, 3).map((location) => tools.describe({ ...location, missing: location.missing.slice(0, 3) })) : []
      const issue = recall?.lastIssue(agent)
      const lookup = manage?.lastReadLookupIssue(agent)
      const lookupRows = lookup ? ['Automatic read lookup: ' + lookup] : []
      const sections = [
        [headline],
        rows,
        [...ranges, ...historicalRanges],
        [...memory, ...(history?.memory ?? [])],
        [...lookupRows, ...(issue ? ['Recall blocked: ' + issue] : [])],
      ].filter((section) => section.length > 0)
      return branded({
        kind: 'success',
        text: sections.map((section) => section.join('\n')).join('\n\n'),
      })
    },
  })
  const recallCommand = recall
  if (recallCommand)
    ctx.commands.register({
      name: 'recall',
      description: 'Recall an exact original range of an older tool result.',
      input: { hint: '#event block [start,end)' },
      recordInput: false,
      async handler(invocation): Promise<CommandResult> {
        return branded(await recallCommand(invocation))
      },
    })
  if (capacityEnabled) {
    const active = new Set<Promise<CommandResult>>()
    const compact = async (invocation: CommandInvocation): Promise<CommandResult> => {
      if (invocation.rawInput.trim().length > 0) return branded({ kind: 'error', text: '/compact does not take arguments.' })
      const result = capacity ? await capacity.compact(invocation) : undefined
      return branded(result ?? { kind: 'error', text: 'Capacity management is unavailable in this preset.' })
    }
    ctx.effect(function* () {
      // Yield drain before registration: composite teardown is LIFO, so no new
      // invocation can enter while already-started handlers quiesce.
      yield async () => {
        await Promise.allSettled(active)
      }
      yield ctx.commands.register({
        name: 'compact',
        definitionId: CommandDefinitionId('@deepseek-ai/dsh-command-compact'),
        description: 'Compact older conversation history',
        handler(invocation): Promise<CommandResult> {
          const operation = compact(invocation)
          active.add(operation)
          const retire = (): void => {
            active.delete(operation)
          }
          // Both branches retire without rethrowing, so the derived observer promise
          // cannot become an unhandled mirror of an expected handler rejection.
          void operation.then(retire, retire)
          return operation
        },
      })
    }, 'contaxis compact lifecycle')
  }
}
