// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 文档顶层块解析：把整篇 Markdown 拆成可独立编辑的顶层块。
 *
 * 只做块级切分，不做渲染；块间空白不属于任何块，由 from/to 之外的原串保留，
 * 因此 updateBlock 只替换块区间即可保住原有分隔符。
 */
export type DocBlockKind = 'heading' | 'paragraph' | 'list' | 'quote' | 'code' | 'hr'

export interface DocBlock {
  id: string
  kind: DocBlockKind
  source: string
  from: number
  to: number
}

interface Line {
  text: string
  start: number
  end: number
}

const RE_FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/
const RE_HR = /^ {0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/
const RE_HEADING = /^ {0,3}#{1,6}(?:\s|$)/
const RE_QUOTE = /^ {0,3}>/
const RE_LIST = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:\s+|$)/

function splitLines(markdown: string): Line[] {
  const lines: Line[] = []
  let start = 0
  for (let i = 0; i <= markdown.length; i += 1) {
    if (i !== markdown.length && markdown.charCodeAt(i) !== 10) continue
    if (i === markdown.length && start === markdown.length) break
    const hasCr = i > start && markdown.charCodeAt(i - 1) === 13
    const end = hasCr ? i - 1 : i
    lines.push({ text: markdown.slice(start, end), start, end })
    start = i + 1
  }
  return lines
}

function isBlank(text: string): boolean {
  return text.trim() === ''
}

function fenceMarker(text: string): { char: string; length: number } | null {
  const match = RE_FENCE_OPEN.exec(text)
  if (match === null) return null
  const marker = match[1]
  if (marker === undefined || marker.length === 0) return null
  return { char: marker[0] ?? '`', length: marker.length }
}

function isFenceClose(text: string, char: string, minLength: number): boolean {
  const trimmed = text.replace(/^ {0,3}/, '').replace(/\s+$/, '')
  if (trimmed.length < minLength) return false
  for (const ch of trimmed) if (ch !== char) return false
  return true
}

function startsBlock(text: string): boolean {
  return (
    fenceMarker(text) !== null ||
    RE_HR.test(text) ||
    RE_HEADING.test(text) ||
    RE_QUOTE.test(text) ||
    RE_LIST.test(text)
  )
}

/**
 * 把 Markdown 拆成顶层块。
 * @param markdown 整篇原文
 * @param revision 修订号；同一修订号内 id 稳定，修订号递增时 id 随之更新
 */
export function parseDocBlocks(markdown: string, revision = 0): DocBlock[] {
  const lines = splitLines(markdown)
  const blocks: DocBlock[] = []

  const pushBlock = (kind: DocBlockKind, first: number, last: number): void => {
    const from = lines[first]?.start ?? 0
    const to = lines[last]?.end ?? from
    blocks.push({
      id: `block-${revision}-${blocks.length}`,
      kind,
      source: markdown.slice(from, to),
      from,
      to,
    })
  }

  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    if (line === undefined) break
    if (isBlank(line.text)) {
      i += 1
      continue
    }

    const fence = fenceMarker(line.text)
    if (fence !== null) {
      let j = i + 1
      while (j < lines.length) {
        const candidate = lines[j]
        if (candidate === undefined) break
        if (isFenceClose(candidate.text, fence.char, fence.length)) {
          j += 1
          break
        }
        j += 1
      }
      pushBlock('code', i, j - 1)
      i = j
      continue
    }

    if (RE_HR.test(line.text)) {
      pushBlock('hr', i, i)
      i += 1
      continue
    }

    if (RE_HEADING.test(line.text)) {
      pushBlock('heading', i, i)
      i += 1
      continue
    }

    if (RE_QUOTE.test(line.text)) {
      let j = i + 1
      while (j < lines.length) {
        const candidate = lines[j]
        if (candidate === undefined || !RE_QUOTE.test(candidate.text)) break
        j += 1
      }
      pushBlock('quote', i, j - 1)
      i = j
      continue
    }

    if (RE_LIST.test(line.text)) {
      let j = i + 1
      while (j < lines.length) {
        const candidate = lines[j]
        if (candidate === undefined || isBlank(candidate.text)) break
        const isContinuation = /^\s+\S/.test(candidate.text)
        if (isContinuation || RE_LIST.test(candidate.text) || !startsBlock(candidate.text)) {
          j += 1
          continue
        }
        break
      }
      pushBlock('list', i, j - 1)
      i = j
      continue
    }

    let j = i + 1
    while (j < lines.length) {
      const candidate = lines[j]
      if (candidate === undefined || isBlank(candidate.text) || startsBlock(candidate.text)) break
      j += 1
    }
    pushBlock('paragraph', i, j - 1)
    i = j
  }

  return blocks
}

/** 用新原文替换单个块，块外内容（含块间分隔符）原样保留。 */
export function updateBlock(markdown: string, block: DocBlock, newSource: string): string {
  const from = Math.max(0, Math.min(block.from, markdown.length))
  const to = Math.max(from, Math.min(block.to, markdown.length))
  return markdown.slice(0, from) + newSource + markdown.slice(to)
}

/** 在整篇末尾追加一个块；空文档直接返回新块，非空时保证块间有空行分隔。 */
export function appendBlock(markdown: string, source: string): string {
  if (markdown === '') return source
  if (/\r?\n\r?\n$/.test(markdown)) return markdown + source
  if (/\r?\n$/.test(markdown)) {
    const newline = markdown.endsWith('\r\n') ? '\r\n' : '\n'
    return markdown + newline + source
  }
  return markdown + '\n\n' + source
}
