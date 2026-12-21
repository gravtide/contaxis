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
  const text = value.replace(/^[ \t]*[>＞][^\n]*/gmu, ' ').replace(quotedText, ' ')
  return text.split(/[。！？；，.!?;,\n]+/u).some((part) => {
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
