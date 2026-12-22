import { describe, expect, it } from 'vitest'
import { explicitReadTargets, parseReadTarget, readTargetSpan, resolveReadTarget } from '../../../src/recovery/need'

const target = { path: 'record.txt', first: 16, last: 16 }
const designRequest = '首次读取 record.txt 的第 16 行原文是什么？'
const englishRequest = 'Quote line 16 verbatim from the first read of record.txt.'

describe('first-read recovery contract', () => {
  it('parses the design request and its bare address', () => {
    expect(parseReadTarget('首次读取 record.txt 的第 16 行')).toEqual(target)
    expect(explicitReadTargets(designRequest)).toEqual([target])
    expect(explicitReadTargets('同事问“首次读取 record.txt 的第 16 行原文是什么？”只改标点。')).toEqual([])
    expect(explicitReadTargets('Please quote lines 15–17 from the first read of "a directory/记录.txt".')).toEqual([
      { path: 'a directory/记录.txt', first: 15, last: 17 },
    ])
  })

  it.each([
    englishRequest,
    'Tell me the exact text of line 16 from the first read of record.txt.',
    'What did line 16 of the initial read of record.txt say?',
    'What’s line 16 from the first read of record.txt?',
    '首次读取record.txt的第16行是什么？',
    '请逐字核对第一次读到 record.txt 时的第 16 行。',
    '请问' + designRequest,
    '请问，' + designRequest,
    '请问, ' + designRequest,
  ])('recognizes a direct request %s', (request) => {
    expect(explicitReadTargets(request)).toEqual([target])
  })

  it('parses each address in a list or in independent direct sentences', () => {
    const other = { path: '西馆/结果和状态.txt', first: 15, last: 17 }
    const englishOther = { path: 'West, Annex/phase 2.txt', first: 15, last: 17 }
    expect(explicitReadTargets('请核对首次读取record.txt第16行和首次读取西馆/结果和状态.txt第15行至第17行。')).toEqual([target, other])
    expect(explicitReadTargets('首次读取 record.txt 的第 16 行、首次读取“西馆/结果和状态.txt”的第 15 至 17 行原文分别是什么？')).toEqual([target, other])
    expect(
      explicitReadTargets('Quote line 16 verbatim from the first read of record.txt, and lines 15 through 17 from the first read of "West, Annex/phase 2.txt".')
    ).toEqual([target, englishOther])
    expect(explicitReadTargets(designRequest + '\n' + 'Please quote the initial read of "West, Annex/phase 2.txt": lines 15–17.')).toEqual([
      target,
      englishOther,
    ])
  })

  it.each([
    '不要回查旧版。',
    '请不要核对' + designRequest,
    '这次只测新版 record.txt 的第 16 行。',
    '只测新版。' + designRequest,
    englishRequest + ' Only test the new version.',
    'If you needed the original text, ' + englishRequest,
    '假如需要旧结果，' + designRequest,
    '请问，如果需要旧结果，' + designRequest,
    '请问，“' + designRequest + '”这句话的标点对吗？',
    '同事问：“请问，' + designRequest + '”只改标点。',
    '请问，首次读取 record.txt 的第 16 行。',
    '同事问：“' + designRequest + '”只改标点。',
    '“' + designRequest + '”',
    'Use proper punctuation in: "' + englishRequest + '"',
    '"' + englishRequest + '"',
    '> ' + designRequest,
    '```text\n' + englishRequest + '\n```',
    '    ' + englishRequest,
    designRequest + ' 请只改标点。',
    '核对首次读取record.txt第16行和首次读取other.txt第0行。',
    '首次读取第 16 行原文是什么？',
    '第16行来自首次读取验收原文',
  ])('skips a request without an unambiguous direct action %s', (request) => {
    expect(explicitReadTargets(request)).toEqual([])
  })

  it('keeps address parsing bounded and preserves spaces and CJK path components', () => {
    expect(parseReadTarget('首次读取「D:\\历史 快照\\读取.txt」的第 16 到 18 行')).toEqual({ path: 'D:\\历史 快照\\读取.txt', first: 16, last: 18 })
    expect(parseReadTarget('首次读取卷16.txt 的第 17 行')).toEqual({ path: '卷16.txt', first: 17, last: 17 })
    expect(explicitReadTargets("请贴出首次读取'历史 快照/记录，验收.txt'的第16行。")).toEqual([{ ...target, path: '历史 快照/记录，验收.txt' }])
    expect(parseReadTarget("lines 16–18 from the first read of './changelog draft.md'")).toEqual({ path: './changelog draft.md', first: 16, last: 18 })
    expect(parseReadTarget('lines 16 through 18 of the first read of .github/workflows/test.yml')).toEqual({
      path: '.github/workflows/test.yml',
      first: 16,
      last: 18,
    })
    expect(parseReadTarget('首次读取 record.txt 的第16行，用于验收')).toBeUndefined()
    expect(parseReadTarget('首次读取 record.txt 的第17-15行')).toBeUndefined()
    expect(parseReadTarget('首次读取 record.txt 的第0行')).toBeUndefined()
    expect(parseReadTarget('首次读取 record.txt 的第9007199254740992行')).toBeUndefined()
    expect(parseReadTarget('首次读取 record.txt16行')).toBeUndefined()
    expect(parseReadTarget('首次读取 https://example.test/record.txt 的第16行')).toBeUndefined()
    expect(parseReadTarget('首次读取 record.txt/ 的第16行')).toBeUndefined()
    expect(parseReadTarget(englishRequest)).toBeUndefined()
  })

  it('binds the first original result by call order and declines ambiguous basenames', () => {
    const first = { path: 'D:/project/record.txt', argument: './record.txt', seq: 20 }
    const second = { path: 'd:\\project\\record.txt', argument: 'record.txt', seq: 12 }
    const other = { path: 'd:/other/record.txt', argument: '../other/record.txt', seq: 23 }
    expect(resolveReadTarget(target, [first, second])).toEqual({ kind: 'found', origin: first })
    expect(resolveReadTarget(target, [first, second, other])).toEqual({ kind: 'ambiguous' })
    expect(resolveReadTarget({ ...target, path: 'D:\\project\\.\\record.txt' }, [first, second, other])).toEqual({ kind: 'found', origin: first })
  })

  it('uses the first matching resolved path even when a later call introduced an alias', () => {
    const first = { path: '/work/v7/linux/record.txt', argument: '/work/v7/linux/record.txt', seq: 11 }
    const alias = { ...first, argument: './linked.txt', seq: 20 }
    const other = { path: '/work/v7/windows/record.txt', argument: 'v7/windows/record.txt', seq: 25 }
    const similarlyNamed = { path: '/work/v7/archlinux/record.txt', argument: 'v7/archlinux/record.txt', seq: 30 }
    const origins = [first, alias, other, similarlyNamed]
    expect(resolveReadTarget({ ...target, path: '.\\linked.txt' }, origins)).toEqual({ kind: 'found', origin: first })
    expect(resolveReadTarget({ ...target, path: 'linux/record.txt' }, origins)).toEqual({ kind: 'found', origin: first })
    expect(resolveReadTarget({ ...target, path: 'v7\\windows\\record.txt' }, origins)).toEqual({ kind: 'found', origin: other })
    expect(resolveReadTarget({ ...target, path: '/other/record.txt' }, origins)).toEqual({ kind: 'no-source' })
    expect(resolveReadTarget({ ...target, path: '../record.txt' }, origins)).toEqual({ kind: 'no-source' })
    expect(resolveReadTarget({ ...target, path: 'v7/Linux/record.txt' }, origins)).toEqual({ kind: 'no-source' })
    expect(resolveReadTarget({ ...target, path: '../v7/linux/record.txt' }, [...origins, { ...alias, argument: '../v7/linux/record.txt' }])).toEqual({
      kind: 'found',
      origin: first,
    })
  })

  it.each(['./record.txt', '.\\record.txt'])('binds explicit relative path %s using exact recorded paths', (path) => {
    const first = { path: '/work/record.txt', argument: 'record.txt', seq: 10 }
    const annex = { path: '/work/annex/record.txt', argument: 'annex/record.txt', seq: 20 }
    const reusedArgument = { ...annex, argument: '.\\record.txt', seq: 30 }
    const fullRelativePath = { path: './record.txt', argument: 'alias.txt', seq: 40 }
    const explicit = { ...target, path }
    expect(resolveReadTarget(explicit, [first, annex])).toEqual({ kind: 'found', origin: first })
    expect(resolveReadTarget(explicit, [annex])).toEqual({ kind: 'no-source' })
    expect(resolveReadTarget(explicit, [annex, fullRelativePath])).toEqual({ kind: 'found', origin: fullRelativePath })
    expect(resolveReadTarget(explicit, [first, reusedArgument])).toEqual({ kind: 'ambiguous' })
    expect(resolveReadTarget(target, [first, annex])).toEqual({ kind: 'ambiguous' })
  })

  it('locates exact numbered rows in a complete built-in tool result', () => {
    const path = '/test/📁/record.txt'
    const header = '<path>' + path + '</path>\n<type>file</type>\n<content>\n'
    const rows = ['先 🐈', '走 🧭', '终']
    const meta = { path, offset: 1, totalLines: rows.length, lines: rows.map((text, index) => ({ text, number: index + 1 })) }
    const text = header + '1: 先 🐈\n2: 走 🧭\n3: 终\n\n(End of file - total 3 lines)\n</content>'
    const start = [...(header + '1: 先 🐈\n')].length
    const line = readTargetSpan({ ...target, first: 2, last: 2 }, 21, meta, text)
    expect(line).toEqual({ seq: 21, block: 0, start, end: start + [...'2: 走 🧭'].length })
    expect(readTargetSpan({ ...target, first: 2, last: 3 }, 21, meta, text)).toEqual({ seq: 21, block: 0, start, end: start + [...'2: 走 🧭\n3: 终'].length })
    expect(readTargetSpan({ ...target, first: 2, last: 3 }, 21, meta, text.replace('先', '尾'))).toBeUndefined()
  })

  it('rejects partial reads, corrupted records, and out-of-range coordinates', () => {
    const path = '/work/record.txt'
    const meta = {
      path,
      offset: 1,
      totalLines: 2,
      lines: [
        { number: 1, text: 'first' },
        { number: 2, text: '' },
      ],
    }
    const text = '<path>' + path + '</path>\n<type>file</type>\n<content>\n1: first\n2: \n\n(End of file - total 2 lines)\n</content>'
    const second = { ...target, first: 2, last: 2 }
    const start = text.indexOf('2: ')
    expect(readTargetSpan(second, 0, meta, text)).toEqual({ seq: 0, block: 0, start, end: start + 3 })
    for (const invalid of [
      undefined,
      { ...meta, path: '/other/record.txt' },
      { ...meta, offset: 2 },
      { ...meta, totalLines: 3 },
      { ...meta, lang: false },
      { ...meta, truncatedByBytes: true },
      { ...meta, lines: [null, meta.lines[1]] },
      { ...meta, lines: [meta.lines[1], meta.lines[0]] },
    ]) {
      expect(readTargetSpan(second, 21, invalid, text)).toBeUndefined()
    }
    expect(readTargetSpan(second, 21, meta, text.replace('End of file - total 2 lines', 'Showing lines 1-2 of 3. Use offset=3 to continue.'))).toBeUndefined()
    const capped = 'first... (line truncated to 5 chars)'
    expect(readTargetSpan(second, 21, { ...meta, lines: [{ number: 1, text: capped }, meta.lines[1]] }, text.replace('first', capped))).toBeUndefined()
    expect(readTargetSpan(second, 21, meta, text + '\n')).toBeUndefined()
    expect(readTargetSpan({ ...second, last: 3 }, 21, meta, text)).toBeUndefined()
    expect(readTargetSpan({ ...second, first: 0 }, 21, meta, text)).toBeUndefined()
    expect(readTargetSpan(second, -1, meta, text)).toBeUndefined()
  })
})
