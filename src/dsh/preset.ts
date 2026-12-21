import type { Context, Plugin } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandResult } from '@deepseek-ai/dsh-commands'
import type { TokenMeter } from '@deepseek-ai/dsh-token-meter'
import { z } from 'zod'
import type { ContaxisObserver } from './observer'
import { localManagementStatus, type LocalManagementStatus } from './ownership'

export const name = 'contaxis-preset'
export const inject = ['contaxisHost', 'commands']

interface PresetConfig {
  readonly localManagement?: boolean
}

export const Config: NonNullable<Plugin.Base<PresetConfig>['Config']> = z
  .object({ localManagement: z.boolean().default(false) })
  .default({ localManagement: false })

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

export function apply(ctx: Context, config: PresetConfig = {}): void {
  const host = ctx.contaxisHost
  const preset = host.attachPreset()
  ctx.effect(() => preset.dispose)
  ctx.on('agent/pre-step', async ({ agent, turn, step, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'enter') {
      try {
        preset.bind(agent, { turn, step }, signal)
      } catch {
        // A missed registration leaves this step unobserved.
      }
    }
    return decision
  })
  ctx.commands.register({
    name: 'contaxis',
    description: 'Show Contaxis status or inspect visible event positions.',
    input: { hint: 'status | inspect' },
    recordInput: false,
    handler({ agent, rawInput }): CommandResult {
      const action = rawInput.trim()
      if (action !== 'status' && action !== 'inspect') return { kind: 'error', text: 'Use /contaxis status or /contaxis inspect.' }
      const view = host.read(agent.session)
      return {
        kind: 'success',
        text:
          action === 'status'
            ? formatStatus(agent, view, estimateTokens(agent, ctx.get('tokenMeter')), localManagementStatus(ctx, agent, config.localManagement === true))
            : formatInspect(view),
      }
    },
  })
}
