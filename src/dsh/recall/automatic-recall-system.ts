import type { Events } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createSystemMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import { isTokenCount } from '../../context/budget'

type Presentation = Parameters<Events['system-prompt/assemble']>[0]

interface RenderedSection {
  readonly name: string
  readonly order: number
  readonly text: string
  readonly replacement?: string
  readonly retired: boolean
  readonly complete: boolean
}

const captured = new WeakMap<Agent, { readonly session: Session; readonly signal: AbortSignal; readonly sections: readonly RenderedSection[] }>()

/** Use resolved provider text from this assembly. The DSH driver will admit it after agent/request. */
export function captureRecallSystem(agent: Agent, signal: AbortSignal, sections: Presentation['sections'], variables: Presentation['variables']): void {
  captured.delete(agent)
  const rendered: RenderedSection[] = []
  for (const section of sections) {
    let verified = true
    const text =
      section.interpolate === false
        ? section.text
        : section.text.replace(/\{\{([a-z][a-z0-9_]*)\}\}/gu, (literal, name: string) => {
            const value = Object.hasOwn(variables, name) ? variables[name] : undefined
            if (value === undefined) verified = false
            return value ?? literal
          })
    if (!verified) return
    rendered.push({
      name: section.name,
      order: section.order,
      text: text.trim(),
      replacement: section.replacement?.trim(),
      retired: section.retire === true,
      complete: section.complete === true,
    })
  }
  captured.set(agent, { session: agent.session, signal, sections: rendered })
}

function appendNotice(section: RenderedSection): string {
  return (
    section.replacement ??
    (section.text
      ? 'The following replaces the earlier instructions from ' + section.name + '.'
      : 'The earlier instructions from ' + section.name + ' no longer apply.')
  )
}

/** Bound the incremental system charge across ordinary admission and a rebuild after a cut. */
export function measureRecallSystem(agent: Agent, signal: AbortSignal): number | undefined {
  const prompt = captured.get(agent)
  const meter = agent.ctx.get('tokenMeter')
  if (!prompt || prompt.session !== agent.session || prompt.signal !== signal || signal.aborted || !meter) return undefined

  const committed = new Map<string, { readonly order: number; readonly text: string }>()
  let complete = false
  let opaque = false
  let surfaceTokens = 0
  for (const message of agent.session.deriveMessages()) {
    if (message.role !== 'system') continue
    const tokens = meter.estimateMessage(message)
    if (!isTokenCount(tokens)) return undefined
    surfaceTokens += tokens
    const source = message.source
    if (!source.sections) {
      committed.clear()
      complete = false
      opaque = true
      continue
    }
    if (source.reset) {
      committed.clear()
      opaque = false
    }
    if (source.reset || source.sections.length) complete = source.complete === true
    for (const section of source.sections) {
      if (section.state === 'retired') {
        committed.delete(section.name)
        continue
      }
      const block = message.content[section.contentIndex]
      if (block?.type !== 'text') return undefined
      committed.set(section.name, { order: section.order, text: block.text })
    }
  }

  const nextComplete = prompt.sections.some((section) => section.complete)
  const replace = nextComplete !== complete
  const pending: string[] = []
  const rebuilt: string[] = []
  for (const section of prompt.sections) {
    const prior = committed.get(section.name)
    if (section.retired) {
      if (prior || opaque) pending.push(section.text)
      continue
    }
    rebuilt.push(section.text)
    const changed = prior ? prior.text !== section.text || prior.order !== section.order : section.text.length > 0
    if (replace || opaque || changed) {
      if (!replace && !nextComplete && (opaque || (prior && prior.text !== section.text))) pending.push(appendNotice(section))
      pending.push(section.text)
    }
  }
  if ((replace || (nextComplete && pending.length > 0)) && (committed.size > 0 || opaque)) {
    const hasInstructions = rebuilt.some(Boolean)
    const scope = nextComplete ? 'complete system prompt replaces' : 'system-prompt sections replace'
    const notice = hasInstructions
      ? 'From this point onward, the following ' + scope + ' all earlier system-prompt sections.'
      : 'From this point onward, none of the earlier system-prompt sections apply.'
    pending.unshift(notice)
  }
  const price = (sections: readonly string[]) => meter.estimateMessage(createSystemMessage(sections.filter(Boolean).join('\n\n')))
  const appended = price(pending)
  const rebuild = price(rebuilt)
  if (!isTokenCount(appended) || !isTokenCount(rebuild)) return undefined
  return Math.max(appended, rebuild - surfaceTokens)
}
