import { describe, expect, it } from 'vitest'
import { explicitReadTargets, parseReadTarget, readTargetSpan, resolveReadTarget } from '../../src/recovery/need'

const target = { path: 'record.txt', first: 16, last: 16 }

describe('first-read recovery contract', () => {
  it('parses the design request and its bare address', () => {
    expect(parseReadTarget('首次读取 record.txt 的第 16 行')).toEqual(target)
    expect(explicitReadTargets('首次读取 record.txt 的第 16 行原文是什么？')).toEqual([target])
    expect(explicitReadTargets('同事问“首次读取 record.txt 的第 16 行原文是什么？”只改标点。')).toEqual([])
    expect(explicitReadTargets('Please quote lines 15–17 from the first read of "a directory/记录.txt".')).toEqual([
      { path: 'a directory/记录.txt', first: 15, last: 17 },
    ])
  })

  it('binds the first original result by call order and declines ambiguous basenames', () => {
    const first = { path: 'D:/project/record.txt', argument: './record.txt', seq: 20 }
    const second = { path: 'd:\\project\\record.txt', argument: 'record.txt', seq: 12 }
    const other = { path: 'd:/other/record.txt', argument: '../other/record.txt', seq: 23 }
    expect(resolveReadTarget(target, [first, second])).toEqual({ kind: 'found', origin: first })
    expect(resolveReadTarget(target, [first, second, other])).toEqual({ kind: 'ambiguous' })
    expect(resolveReadTarget({ ...target, path: 'D:\\project\\.\\record.txt' }, [first, second, other])).toEqual({ kind: 'found', origin: first })
  })

  it('locates exact numbered rows in a complete built-in tool result', () => {
    const path = '/test/📁/record.txt'
    const header = '<path>' + path + '</path>\n<type>file</type>\n<content>\n'
    const rows = ['先 🐈', '走 🧭', '终']
    const meta = { path, offset: 1, totalLines: rows.length, lines: rows.map((text, index) => ({ text, number: index + 1 })) }
    const text = header + '1: 先 🐈\n2: 走 🧭\n3: 终\n\n(End of file - total 3 lines)\n</content>'
    const start = [...(header + '1: 先 🐈\n')].length
    expect(readTargetSpan({ ...target, first: 2, last: 3 }, 21, meta, text)).toEqual({ seq: 21, block: 0, start, end: start + [...'2: 走 🧭\n3: 终'].length })
    expect(readTargetSpan({ ...target, first: 2, last: 3 }, 21, meta, text.replace('先', '尾'))).toBeUndefined()
  })
})
