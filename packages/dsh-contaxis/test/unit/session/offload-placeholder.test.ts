import {
  createUserMessage,
  offloadedImageText,
  projectImagesForTextModel,
  projectOffloadedImages,
  textOnlyImageText,
  type ContentBlock,
} from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'

const attachmentId = 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef' as Extract<
  ContentBlock,
  { type: 'image' }
>['attachment']['attachmentId']
const attachment = { attachmentId, mediaType: 'image/png', bytes: 4, width: 1, height: 1 } as const

function message(content: ContentBlock[]) {
  return createUserMessage({ source: { kind: 'user' }, content })
}

describe('offloaded image placeholders', () => {
  it('replaces only offloaded images and keeps adjacent text in order', () => {
    const before = message([
      { type: 'text', text: 'before text' },
      { type: 'image', attachment, offloaded: true },
      { type: 'text', text: 'after text' },
      { type: 'image', attachment },
    ])
    const projected = projectOffloadedImages([before], (ref) => offloadedImageText(ref))
    expect(projected).toHaveLength(1)
    expect(before.content).toHaveLength(4)
    expect(projected[0].content).toEqual([
      { type: 'text', text: 'before text' },
      {
        type: 'text',
        text: `[image omitted to fit request image limits; ${attachmentId}. No local normalized image path is available; ask the user to attach it again if needed.]`,
      },
      { type: 'text', text: 'after text' },
      { type: 'image', attachment },
    ])
    const path = offloadedImageText(attachment, { readonlyPath: '/tmp/normalized/img.png' })
    expect(path).toContain(`[image omitted to fit request image limits; ${attachmentId}.`)
    expect(path).toContain('/tmp/normalized/img.png')
  })

  it('keeps the stable text-only placeholder for models without image input', () => {
    const original = message([{ type: 'image', attachment }])
    const projected = projectImagesForTextModel([original])
    expect(projected[0].content).toEqual([{ type: 'text', text: textOnlyImageText(attachment) }])
    expect(textOnlyImageText(attachment)).toBe('[image omitted because this model accepts text only; attachment sha256:01234567]')
  })
})
