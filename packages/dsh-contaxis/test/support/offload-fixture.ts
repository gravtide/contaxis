import type { Context } from '@deepseek-ai/cordis'
import type { Agent, RequestErrorAction } from '@deepseek-ai/dsh-agent'
import { IMAGE_OFFLOAD_REQUIRED_CODE, createUserMessage, type ContentBlock, type Message } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, SessionSeq, type Session, type SessionEvent, type SessionMessageProjection, type SessionSeq as Seq } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'

interface ImageOffloadTarget {
  seq: Seq
  imageIndexes: number[]
}

declare module '@deepseek-ai/dsh-session/types' {
  interface SessionEventMap {
    /** Mirror of the DSH 0.3.0-rc.3 durable offload decision. */
    'image/offload': { targets: ImageOffloadTarget[] }
    /** Test-only projection that rewrites one visible node without a ledger entry. */
    'fixture/text-rewrite': { seq: SessionSeq }
  }
}

type OffloadProjectionMode = 'faithful' | 'empty' | 'rewrite'

function isIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

/** Same immutable application as the host's offloadMessageImages. */
function offloadMessage(message: Message, indexes: readonly number[]): Message {
  let imageIndex = 0
  let selected = 0
  let next: ContentBlock[] | undefined
  for (const [index, block] of message.content.entries()) {
    let projected = block
    if (block.type === 'image') {
      if (imageIndex === indexes[selected]) {
        if (block.offloaded === true) throw new Error(`image/offload: image index ${imageIndex} is already offloaded`)
        projected = { ...block, offloaded: true }
        selected += 1
      }
      imageIndex += 1
    }
    if (projected !== block) next ??= message.content.slice(0, index)
    next?.push(projected)
  }
  if (selected !== indexes.length) throw new Error(`image/offload: image index ${indexes[selected]} does not exist`)
  return next === undefined ? message : { ...message, content: next }
}

/**
 * Register a stand-in for the host's `compaction-image-offload` projection through the real
 * `ctx.sessions.registerMessageProjection` seam. `empty` returns no changes, like a host whose
 * projection never marks any image.
 */
export function installImageOffloadProjection(ctx: Context, mode: OffloadProjectionMode = 'faithful'): void {
  const definition: SessionMessageProjection<'image/offload'> = {
    type: 'image/offload',
    project(event, context) {
      if (mode === 'empty') return new Map()
      const data: unknown = event.data
      const record = typeof data === 'object' && data !== null && !Array.isArray(data) ? (data as Record<string, unknown>) : undefined
      if (!record || Object.keys(record).length !== 1 || !Array.isArray(record['targets']) || record['targets'].length === 0)
        throw new Error('image/offload: data must contain a nonempty targets array')
      const messages = new Map<Seq, Message>()
      const nodes = new Set(context.nodes)
      for (const target of record['targets'] as unknown[]) {
        if (typeof target !== 'object' || target === null || Array.isArray(target))
          throw new Error('image/offload: each target must contain a seq and nonempty imageIndexes')
        const fields = target as Record<string, unknown>
        if (Object.keys(fields).length !== 2 || !isIndex(fields['seq']) || !Array.isArray(fields['imageIndexes']) || fields['imageIndexes'].length === 0)
          throw new Error('image/offload: each target must contain a seq and nonempty imageIndexes')
        const seq = fields['seq'] as Seq
        if (messages.has(seq)) throw new Error(`image/offload: duplicate target seq ${seq}`)
        if (!nodes.has(seq)) throw new Error(`image/offload: target seq ${seq} is not a current surface node`)
        const source = context.events[seq - context.baseSeq]
        if (source?.type !== 'user/message' && source?.type !== 'tool/result')
          throw new Error(`image/offload: target seq ${seq} must be user/message or tool/result`)
        let previous = -1
        for (const index of fields['imageIndexes'] as unknown[]) {
          if (!isIndex(index) || index <= previous) throw new Error('image/offload: imageIndexes must be strictly increasing non-negative safe integers')
          previous = index
        }
        const message = context.messages.get(seq) ?? (source.type === 'user/message' ? source.data : source.data.message)
        messages.set(seq, offloadMessage(message, fields['imageIndexes'] as number[]))
      }
      if (mode === 'faithful') return messages
      // An unsupported projection that keeps the marks but rewrites visible text.
      return new Map(
        [...messages].map(([seq, message]) => [
          seq,
          {
            ...message,
            content: message.content.map((block) => (block.type === 'text' ? { ...block, text: block.text + ' (改写)' } : block)),
          },
        ])
      )
    },
  }
  ctx.sessions.registerMessageProjection(definition)
}

export function appendOffload(session: Session, targets: readonly { readonly seq: number; readonly imageIndexes: readonly number[] }[]): SessionEvent {
  return session.append('image/offload', {
    targets: targets.map(({ seq, imageIndexes }) => ({ seq: SessionSeq(seq), imageIndexes: [...imageIndexes] })),
  })
}

/** Same oldest-retained selection as the host plugin, reading the log asynchronously. */
export async function offloadOldestImages(session: Session, sourceEventSeqs: readonly Seq[], count: number): Promise<boolean> {
  const targets: { seq: number; imageIndexes: number[] }[] = []
  let remaining = count
  for (const seq of sourceEventSeqs) {
    if (remaining === 0) break
    const [event] = await session.readEvents(SessionLogOffset(seq), SessionLogOffset(seq + 1))
    if (event?.type !== 'user/message' && event?.type !== 'tool/result') continue
    const message = session.deriveEventMessage(event)
    if (!message) continue
    const imageIndexes: number[] = []
    let imageIndex = 0
    for (const block of message.content) {
      if (remaining === 0) break
      if (block.type !== 'image') continue
      if (block.offloaded !== true) {
        imageIndexes.push(imageIndex)
        remaining -= 1
      }
      imageIndex += 1
    }
    if (imageIndexes.length > 0) targets.push({ seq, imageIndexes })
  }
  if (targets.length === 0) return false
  appendOffload(session, targets)
  return true
}

/** Mount the host plugin's request-error behavior: record one durable decision, then retry. */
export function installImageOffloadHandler(ctx: Context): void {
  ctx.on('agent/request-error', async ({ agent, failure, signal }, next): Promise<RequestErrorAction> => {
    if (failure.code !== IMAGE_OFFLOAD_REQUIRED_CODE || failure.offloadImages === undefined || signal.aborted) return next()
    if (!(await offloadOldestImages(agent.session, agent.session.surface.nodes, failure.offloadImages))) return next()
    return { kind: 'retry' }
  })
}

const attachmentId = 'fixture-image' as Extract<ContentBlock, { type: 'image' }>['attachment']['attachmentId']

export function imageContent(text: string, attachment: string = attachmentId): ContentBlock[] {
  return [
    { type: 'text', text },
    {
      type: 'image',
      attachment: { attachmentId: attachment as typeof attachmentId, mediaType: 'image/png', bytes: 4, width: 1, height: 1 },
    },
  ]
}

export async function sendImage(agent: Agent, prompt: string, attachment?: string): Promise<SessionEvent<'user/message'>> {
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: imageContent(prompt, attachment) }))
  await agent.whenIdle()
  const events = await agent.session.readEvents()
  const image = events
    .filter((event) => event.type === 'user/message' && event.data.source.kind === 'user' && event.data.content.some((block) => block.type === 'image'))
    .at(-1)
  if (image?.type !== 'user/message') throw new Error('fixture image message was not recorded')
  return image
}

export const imageToolName = 'fixture_image'

/** A real tool whose appended result carries an image block, so tool results can be offloaded in place. */
export function registerImageTool(ctx: Context) {
  return ctx.tools.register(
    defineTool({
      name: imageToolName,
      description: 'Return a recorded image attachment',
      parameters: {},
      output: {
        schema: { type: 'string' },
        render: (_args, value) => imageContent(String(value)),
      },
      execute: async () => '代表内容的附图',
    })
  )
}
