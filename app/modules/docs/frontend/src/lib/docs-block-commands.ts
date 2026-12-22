// SPDX-License-Identifier: AGPL-3.0-only

/**
 * 斜杠菜单命令与选区包裹：纯函数与常量，不依赖 Vue / DOM。
 */

export type SlashCommandId =
  | 'text'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'ul'
  | 'ol'
  | 'quote'
  | 'code'
  | 'hr'
  | 'paragraph'

export interface SlashCommand {
  id: SlashCommandId
  label: string
  hint?: string
  icon?: string
}

export const SLASH_COMMANDS: readonly SlashCommand[] = [
  { id: 'text', label: '文本', hint: '普通文本', icon: 'Type' },
  { id: 'h1', label: '标题1', hint: '一级标题', icon: 'Heading1' },
  { id: 'h2', label: '标题2', hint: '二级标题', icon: 'Heading2' },
  { id: 'h3', label: '标题3', hint: '三级标题', icon: 'Heading3' },
  { id: 'ul', label: '无序列表', hint: '项目符号列表', icon: 'List' },
  { id: 'ol', label: '有序列表', hint: '编号列表', icon: 'ListOrdered' },
  { id: 'quote', label: '引用', hint: '引用段落', icon: 'Quote' },
  { id: 'code', label: '代码块', hint: '围栏代码块', icon: 'Code' },
  { id: 'hr', label: '分隔线', hint: '水平分隔线', icon: 'Minus' },
  { id: 'paragraph', label: '新段落', hint: '保留原文本', icon: 'Pilcrow' },
]

export type WrapKind = 'bold' | 'italic' | 'code' | 'quote'

const PREFIX_RE = /^(?:#{1,6}\s+|(?:[-*+]|\d+\.)\s+|>\s?)/

export function stripBlockPrefix(source: string): string {
  return source.replace(PREFIX_RE, '')
}

function stripCodeFence(source: string): string {
  const match = source.match(/^```[^\n]*\n([\s\S]*?)\n?```\s*$/)
  return match?.[1] ?? source
}

function addPrefixEachLine(source: string, prefix: string): string {
  return source
    .split('\n')
    .map((line) => (line.length === 0 ? prefix.trimEnd() : prefix + line))
    .join('\n')
}

export function applySlashCommand(source: string, commandId: SlashCommandId): string {
  if (commandId === 'paragraph') return source

  const body = commandId === 'code' ? stripCodeFence(source) : stripBlockPrefix(source)

  switch (commandId) {
    case 'text':
      return body
    case 'h1':
      return `# ${body}`
    case 'h2':
      return `## ${body}`
    case 'h3':
      return `### ${body}`
    case 'ul':
      return addPrefixEachLine(body, '- ')
    case 'ol':
      return addPrefixEachLine(body, '1. ')
    case 'quote':
      return addPrefixEachLine(body, '> ')
    case 'code':
      return `\`\`\`\n${body}\n\`\`\``
    case 'hr':
      return '---'
  }
}

export interface SelectionRange {
  text: string
  from: number
  to: number
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

function lineSpans(source: string): Array<{ start: number; end: number; text: string }> {
  const spans: Array<{ start: number; end: number; text: string }> = []
  let start = 0
  for (let i = 0; i <= source.length; i += 1) {
    if (i === source.length || source[i] === '\n') {
      spans.push({ start, end: i, text: source.slice(start, i) })
      start = i + 1
    }
  }
  return spans
}

function wrapQuote(source: string, from: number, to: number): SelectionRange {
  const spans = lineSpans(source)
  const firstLine = spans.findIndex((span) => from <= span.end) ?? spans.length - 1
  const probe = to > from ? to - 1 : to
  let lastLine = spans.findIndex((span) => probe <= span.end)
  if (lastLine < 0) lastLine = spans.length - 1
  if (lastLine < firstLine) lastLine = firstLine

  const selectedLines = spans.slice(firstLine, lastLine + 1)
  const allQuoted = selectedLines.every((span) => span.text.startsWith('>'))
  const transformed = selectedLines.map((span) => {
    if (allQuoted) {
      return span.text.replace(/^>\s?/, '')
    }
    return span.text.length === 0 ? '>' : `> ${span.text}`
  })

  const newLines = spans.map((span, index) => {
    if (index < firstLine || index > lastLine) return span.text
    return transformed[index - firstLine] ?? span.text
  })

  const newSource = newLines.join('\n')
  const mapPos = (pos: number): number => {
    const index = spans.findIndex((span, i) => i === spans.length - 1 || pos <= span.end)
    const safeIndex = index < 0 ? spans.length - 1 : Math.max(index, 0)
    let offset = 0
    for (let i = 0; i < safeIndex; i += 1) offset += (newLines[i] ?? '').length + 1
    const span = spans[safeIndex]
    if (!span) return pos
    const newLine = newLines[safeIndex] ?? ''
    const local = clamp(pos - span.start, 0, span.text.length)
    const delta = newLine.length - span.text.length
    return offset + clamp(local + delta, 0, newLine.length)
  }

  return { text: newSource, from: mapPos(from), to: mapPos(to) }
}

const MARKERS: Record<Exclude<WrapKind, 'quote'>, string> = {
  bold: '**',
  italic: '*',
  code: '`',
}

export function wrapSelection(source: string, from: number, to: number, kind: WrapKind): SelectionRange {
  const start = clamp(Math.min(from, to), 0, source.length)
  const end = clamp(Math.max(from, to), 0, source.length)

  if (kind === 'quote') return wrapQuote(source, start, end)

  const marker = MARKERS[kind]
  const markerLen = marker.length

  const isItalicChar = (char: string): boolean => char === '*'
  const boundaryOk = (openIdx: number, closeIdx: number): boolean => {
    if (markerLen === 1 && marker === '*') {
      if (openIdx > 0 && isItalicChar(source.charAt(openIdx - 1))) return false
      if (closeIdx < source.length && isItalicChar(source.charAt(closeIdx))) return false
    }
    return true
  }

  // 选区外侧已有标记：去掉包裹
  const openIdx = start - markerLen
  if (
    openIdx >= 0 &&
    end + markerLen <= source.length &&
    source.startsWith(marker, openIdx) &&
    source.startsWith(marker, end) &&
    boundaryOk(openIdx, end)
  ) {
    const text = source.slice(0, openIdx) + source.slice(start, end) + source.slice(end + markerLen)
    return { text, from: openIdx, to: openIdx + (end - start) }
  }

  // 选区自身包含标记：去掉包裹
  if (end - start >= markerLen * 2) {
    const selected = source.slice(start, end)
    if (selected.startsWith(marker) && selected.endsWith(marker)) {
      const inner = selected.slice(markerLen, selected.length - markerLen)
      const text = source.slice(0, start) + inner + source.slice(end)
      return { text, from: start, to: start + inner.length }
    }
  }

  // 包裹
  const text = source.slice(0, start) + marker + source.slice(start, end) + marker + source.slice(end)
  if (start === end) {
    const cursor = start + markerLen
    return { text, from: cursor, to: cursor }
  }
  return { text, from: start + markerLen, to: end + markerLen }
}

export function headingLevel(source: string): number {
  const match = source.match(/^(#{1,6})\s/)
  return match?.[1]?.length ?? 0
}
