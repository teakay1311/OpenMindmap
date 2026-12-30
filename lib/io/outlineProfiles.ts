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

/** Encode in one pass so literal escapes are never decoded twice. */
export function encodeMDTitle(text: string): string {
  const escapes: Record<string, string> = { '\\': '\\\\', '[': '\\[', '<': '\\u003c', '\n': '\\n', '\r': '\\r', '\t': '\\t' }
  return text.replace(/[\\[<\n\r\t]/g, char => escapes[char])
}
function decodeMDTitle(text: string, line: number): string {
  let result = ''
  const escapes: Record<string, string> = { '\\': '\\', '[': '[', n: '\n', r: '\r', t: '\t' }
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '\\') { result += text[i]; continue }
    if (text.slice(i + 1, i + 6) === 'u003c') { result += '<'; i += 5; continue }
    const char = text[++i]
    if (!Object.hasOwn(escapes, char)) throw new Error(`Markdown dòng ${line}: escape title không hợp lệ.`)
    result += escapes[char]
  }
  return result
}

export function parseMD2(lines: string[]): OutlineNode[] {
  const notes = new Map<string, { value: string; line: number }>()
  const checks = new Map<string, { value: boolean; line: number }>()
  const outside = lines.slice()
  const error = (line: number, detail: string): never => { throw new Error(`Markdown dòng ${line + 2}: ${detail}`) }
  const canonical = /^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))*$/
  // Remove note bodies before considering any other metadata or node syntax.
  for (let i = 0; i < lines.length; i++) {
    const start = lines[i].match(/^( *)<!-- mindmap-note:start topic-path="([^"]*)"( encoding="json")? -->$/)
    if (start) {
      const begin = i, [, indent, path, json] = start, body: string[] = []
      if (!canonical.test(path) || notes.has(path)) error(i, `topic-path ghi chú trùng/sai: ${path}`)
      outside[i] = ''
      while (++i < lines.length && lines[i] !== indent + '<!-- mindmap-note:end -->') {
        if (!lines[i].startsWith(indent) || /<!--\s*mindmap-note:(?:start|end)\b/.test(lines[i])) error(i, 'delimiter ghi chú không hợp lệ')
        body.push(lines[i].slice(indent.length)); outside[i] = ''
      }
      if (i === lines.length) error(begin, 'thiếu kết thúc ghi chú')
      outside[i] = ''
      let value: unknown = body.join('\n')
      if (json) { try { value = JSON.parse(value as string) } catch { error(begin, 'JSON ghi chú không hợp lệ') } }
      if (typeof value !== 'string') error(begin, 'ghi chú phải là chuỗi')
      notes.set(path, { value: value as string, line: begin })
      continue
    }
    const check = lines[i].match(/^<!-- mindmap-checkbox topic-path="([^"]*)" checked="(true|false)" -->$/)
    if (check) {
      const path = check[1]
      if (!canonical.test(path) || checks.has(path)) error(i, `topic-path checkbox trùng/sai: ${path}`)
      checks.set(path, { value: check[2] === 'true', line: i }); outside[i] = ''
    }
  }
  const roots: OutlineNode[] = [], stack: { node: OutlineNode; path: string }[] = []
  const byPath = new Map<string, { node: OutlineNode; line: number }>()
  outside.forEach((line, index) => {
    if (!line.trim()) return
    const heading = line.match(/^# ([\s\S]*)$/)
    const bullet = line.match(/^( *)- ([\s\S]*)$/)
    if (!heading && !bullet) error(index, 'cần H1, bullet hoặc metadata hợp lệ')
    const depth = heading ? 0 : bullet![1].length / 2 + 1
    if (!Number.isInteger(depth) || depth > stack.length) error(index, 'cấp cây không hợp lệ')
    if (byPath.size >= LIMITS.nodes || depth >= LIMITS.depth) error(index, 'vượt giới hạn số node hoặc độ sâu')
    let title = heading ? heading[1] : bullet![2], checked: boolean | null = null
    if (!heading) {
      const cb = title.match(/^\[([xX ])\] ([\s\S]*)$/)
      if (cb) { checked = cb[1] !== ' '; title = cb[2] }
    }
    const node: OutlineNode = { text: title, notes: null, checked, children: [] }
    const parent = stack[depth - 1]
    const path = depth ? `${parent.path}.${parent.node.children.length}` : String(roots.length)
    if (!depth) roots.push(node)
    else parent.node.children.push(node)
    stack.length = depth; stack.push({ node, path }); byPath.set(path, { node, line: index })
  })
  if (!roots.length) error(0, 'không có chủ đề nào')
  for (const [path, note] of notes) {
    const target = byPath.get(path)
    if (!target) error(note.line, `ghi chú không có node đích: ${path}`)
    target!.node.notes = note.value
  }
  for (const [path, check] of checks) {
    const target = byPath.get(path)
    if (!target || path.includes('.')) error(check.line, `checkbox không trỏ đến root: ${path}`)
    target!.node.checked = check.value
  }
  for (const { node, line } of byPath.values()) node.text = decodeMDTitle(node.text, line + 2)
  return roots
}
