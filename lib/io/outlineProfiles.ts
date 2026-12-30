import type { OutlineNode } from './importers'
import { LIMITS } from '../core/types'

export const TXT_HEADER = '#!OpenMindmap\tMindMap-TXT-2'
export const MD_HEADER = '<!-- openmindmap:MindMap-MD-2 -->'

/** Only a first-line declaration opts into the new grammar. */
export function profileLines(text: string, format: 'txt' | 'md'): string[] | null {
  const lines = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n')
  const header = format === 'txt' ? TXT_HEADER : MD_HEADER
  if (lines[0] === header) return lines.slice(1)
  if (format === 'txt' ? lines[0].startsWith('#!OpenMindmap\t') : lines[0].startsWith('<!-- openmindmap:')) {
    throw new Error('Declaration OpenMindmap không được hỗ trợ (dòng 1).')
  }
  return null
}

export function parseTXT2(lines: string[]): OutlineNode[] {
  const roots: OutlineNode[] = [], stack: OutlineNode[] = []
  let count = 0
  lines.forEach((line, index) => {
    if (!line.trim()) return
    const depth = line.match(/^\t*/)![0].length
    const payload = line.slice(depth)
    const error = () => new Error(`TXT dòng ${index + 2}: cần chuỗi JSON và cấp Tab liên tiếp hợp lệ.`)
    if (depth > stack.length || !payload.startsWith('"')) throw error()
    let title: unknown
    try { title = JSON.parse(payload) } catch { throw error() }
    if (typeof title !== 'string') throw error()
    if (++count > LIMITS.nodes || depth >= LIMITS.depth) throw new Error('Tệp vượt giới hạn số node hoặc độ sâu')
    const node: OutlineNode = { text: title, notes: null, checked: null, children: [] }
    if (!depth) roots.push(node)
    else stack[depth - 1].children.push(node)
    stack.length = depth; stack.push(node)
  })
  if (!roots.length) throw new Error('TXT không có chủ đề nào để nhập.')
  return roots
}
