import type { UserMessage } from '@deepseek-ai/dsh-llm'

const quotedText =
  /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|`[^`\n]*(?:`|$)|“[^”]*(?:”|$)|‘[^’]*(?:’|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|"[^"]*(?:"|$)|(?<![\p{L}\p{N}])'[^'\n]*(?:'|$)/gu
const chinesePreserve = /^(?:(?:请|务必|必须|一定要)\s*)?(?:完整保留|原样保留|保留|保存)/u
const chineseOriginal = /原文|全文|原始(?:输出|结果|内容|文本)/u
const chineseExact = /完整|原样|全文|两次|两份|每次|逐次|分别|逐字/u
const chineseCompare = /^(?:请\s*)?(?:逐行|逐字|逐次)(?:对照|对比|比较).*(?:两次|两份|每次|原文|原始(?:输出|结果))/u
const chineseNoReduction = /^(?:请\s*)?(?:禁止|不要|不得|请勿)(?:合并|去重|节选|裁剪|省略|压缩).*(?:两次|两份|每次|原文|原始(?:输出|结果))/u
const englishPreserve = /^(?:(?:please|must)\s+)?(?:preserve|retain|keep|save)\b/iu
const englishOriginal = /\b(?:originals?|verbatim|unabridged|full (?:text|outputs?|results?|reads?))\b/iu
const englishExact = /\b(?:both|each|every|full|complete|verbatim|unabridged|separately|intact)\b/iu
const englishCompare =
  /^(?:please\s+)?compare\b(?=.*\b(?:both|two|each|every)\b)(?=.*\b(?:reads?|originals?|results?|outputs?)\b).*\b(?:line[- ]by[- ]line|side[- ]by[- ]side|verbatim)\b/iu
const englishNoReduction =
  /^(?:please\s+)?(?:do not|don['’]t|never)\s+(?:merge|deduplicate|truncate|excerpt|summarize|prune|compress)\b.*\b(?:both|each|originals?|read results?|full text)\b/iu

function explicitDirective(value: string): boolean {
  const text = withoutCodeOrBlockQuotes(value)
  return sentences(text)
    .filter((part) => !englishLine.test(part.trim()) && !chineseLine.test(part.trim()))
    .join('\n')
    .replace(quotedText, ' ')
    .split(/[。！？；，.!?;,\n]+/u)
    .some((part) => {
      const clause = part.trim()
      if (/(?:通常|是一种|是示例|是什么意思)|\b(?:is an example|is a phrase|is often|usually means)\b/iu.test(clause)) return false
      return (
        (chinesePreserve.test(clause) && chineseOriginal.test(clause) && chineseExact.test(clause)) ||
        chineseCompare.test(clause) ||
        chineseNoReduction.test(clause) ||
        (englishPreserve.test(clause) && englishOriginal.test(clause) && englishExact.test(clause)) ||
        englishCompare.test(clause) ||
        englishNoReduction.test(clause)
      )
    })
}

/** Only the text of an ordinary user submission can veto automatic read reduction. */
export function requestsOriginalRetention(message: UserMessage): boolean {
  if (message.source.kind !== 'user') return false
  return explicitDirective(message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n'))
}

export type ReadLineIntent =
  { readonly kind: 'retain' | 'release' | 'use'; readonly path: string; readonly line: number; readonly block: number } | { readonly kind: 'uncertain' }

const lineDirective = /^(?:(?:please|must)\s+)?(?:keep|preserve|retain|save|release)\b|^(?:(?:请|务必|必须)\s*)?(?:保留|保存|解除)/iu
const firstRead = /(?:\bfirst\s+(?:read|reading)\b|首次读取|第一次读取)/iu
const lineReference = /(?:\blines?\b|行)/iu
const filename = /^(?:[A-Za-z]:)?[\p{L}\p{N}_.@+~/\\-]+$/u
const englishLine =
  /^(?:(?:please|must)\s+)?(keep|retain|preserve|save|release|i used)\s+(?:the\s+)?(?:retention for\s+|original (?:text of|wording of)\s+)?line\s+([1-9]\d*)\s+(?:of|from)\s+(?:the\s+)?first\s+(?:read|reading)\s+of\s+(\x60[^\x60]+\x60|[^\s,;!?]+?)(?=[\s.!?;]|$)(?:\s+(?:verbatim|as written))?(?:\s+for\s+[^.!?;]+)?[.!?]?$/iu
const chineseLine =
  /^(?:(?:请|务必|必须)\s*)?(保留|保存|解除|我使用了)\s*(?:对\s*)?(?:首次|第一次)读取\s*(\x60[^\x60]+\x60|[\p{L}\p{N}_.@+~:/\\-]+?)\s*的?\s*第\s*([1-9]\d*)\s*行(?:原文|的保留)?(?:\s*(?:供|用于|以便)[^。！？；]+)?[。！？]?$/u

function withoutCodeOrBlockQuotes(text: string): string {
  return text.replace(/\x60{3}[\s\S]*?(?:\x60{3}|$)|~~~[\s\S]*?(?:~~~|$)/gu, ' ').replace(/^[ \t]*[>＞][^\n]*/gmu, ' ')
}

function sentences(text: string): string[] {
  return text.split(/(?<=[。！？])|(?<=[.!?])(?=\s)|\r?\n/u)
}

/** Recognize an explicit one-line obligation with an exact first-read locator. */
export function readLineIntents(message: UserMessage): ReadLineIntent[] {
  if (message.source.kind !== 'user') return []
  const intents: ReadLineIntent[] = []
  for (const [index, block] of message.content.entries()) {
    if (block.type !== 'text') continue
    // Code, quotations, and examples never supply authority. Inline backticks
    // are accepted inside an otherwise explicit directive as a file locator.
    const text = withoutCodeOrBlockQuotes(block.text)
    for (const part of sentences(text)) {
      const clause = part.trim()
      const english = englishLine.exec(clause)
      const chinese = chineseLine.exec(clause)
      if (english || chinese) {
        const action = (english?.[1] ?? chinese?.[1])?.toLowerCase()
        const path = (english?.[3] ?? chinese?.[2] ?? '').replace(/^\x60|\x60$/gu, '')
        const line = Number(english?.[2] ?? chinese?.[3])
        if (filename.test(path) && Number.isSafeInteger(line) && line > 0) {
          const kind = action === 'release' || action === '解除' ? 'release' : action === 'i used' || action === '我使用了' ? 'use' : 'retain'
          if (kind === 'release' && !/retention for|的保留/iu.test(clause)) intents.push({ kind: 'uncertain' })
          else intents.push({ kind, path, line, block: index })
          continue
        }
      }
      if (lineDirective.test(clause) && lineReference.test(clause) && (firstRead.test(clause) || /\bread\b|读取/iu.test(clause)))
        intents.push({ kind: 'uncertain' })
    }
  }
  return intents
}
