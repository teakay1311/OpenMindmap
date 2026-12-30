import { describe, test, expect } from 'bun:test'
import { newProjectDoc, newTopic, type ProjectDocV3 } from '../lib/core/types'
import { buildImportPreview, outlineToTopics, parseTXT } from '../lib/io/importers'
import { exportTXT, exportMarkdown, type ExportOptions } from '../lib/io/exporters'
import { childrenOf, rootsOf } from '../lib/core/tree'

const opts = { scope: 'entire', visibility: 'includeCollapsed' } as ExportOptions
function fixture(titles = ['Root', '', 'Leaf', '    Floating ']): ProjectDocV3 {
  const d = newProjectDoc('Codec'); const root = d.topics[0]; root.text = titles[0]
  d.topics.push(newTopic({ id: 'empty', parent_id: root.id, text: titles[1] }),
    newTopic({ id: 'leaf', parent_id: 'empty', text: titles[2] }),
    newTopic({ id: 'floating', role: 'floating', text: titles[3], order: 1 }))
  return d
}
function projection(d: ProjectDocV3, md = false): unknown {
  const walk = (id: string): unknown => {
    const t = d.topics.find(t => t.id === id)!
    return { text: t.text, ...(md ? { checked: t.checkbox ?? null, notes: t.notes || null } : {}), children: childrenOf(d, id).map(t => walk(t.id)) }
  }
  return rootsOf(d).map(t => walk(t.id))
}
function roundtrip(d: ProjectDocV3, format: 'txt' | 'md', options = opts) {
  const text = format === 'txt' ? exportTXT(d, options) : exportMarkdown(d, options)
  const p = buildImportPreview('roundtrip.' + format, text)
  const { topics, centralId } = outlineToTopics(p.roots, { preserveEmptyText: p.preserveEmptyText })
  return { d: { ...newProjectDoc('Imported'), topics, central_topic_id: centralId }, p, text }
}

describe('IO8 TXT BUG01 BUG06', () => {
  test('empty parent, leaf and whitespace titles survive preview and topic creation for three rounds', () => {
    let d = fixture(); const before = JSON.stringify(d), expected = projection(d)
    for (let i = 0; i < 3; i++) {
      const r = roundtrip(d, 'txt')
      expect(r.text.startsWith('#!OpenMindmap\tMindMap-TXT-2\n')).toBe(true)
      expect(r.p.spaceWidth).toBeNull(); expect(r.p.preserveEmptyText).toBe(true)
      expect(projection(r.d)).toEqual(expected); d = r.d
    }
    expect(JSON.stringify(fixture()).length).toBeGreaterThan(0)
    expect(JSON.parse(before).topics[1].text).toBe('')
  })
  test('JSON string framing preserves every literal including marker, NUL and CRLF', () => {
    for (const text of ['', ' ', '  ', '   ', '    ', '        ', '#!OpenMindmap MindMap-TXT-2',
      '#!OpenMindmap\tMindMap-TXT-2', 'literal\\t\\n\\', 'tab\there\r\nnext\0', 'Tiếng Việt 😀 "quoted"']) {
      const d = fixture([text, text, text, text]); const raw = JSON.stringify(d)
      const r = roundtrip(d, 'txt')
      expect(projection(r.d)).toEqual(projection(d)); expect(JSON.stringify(d)).toBe(raw)
      const p = buildImportPreview('bom.txt', '\ufeff' + r.text.replace(/\n/g, '\r\n'))
      expect(p.roots[0].text).toBe(text)
    }
  })
  test('legacy tab/spaces and baseline escaped marker titles keep their previous meaning', () => {
    expect(parseTXT('Root\n\tChild\n', null).roots[0].children[0].text).toBe('Child')
    for (const width of [2, 4] as const) expect(parseTXT('Root\n' + ' '.repeat(width) + 'Child', width).roots[0].children[0].text).toBe('Child')
    for (const title of ['#!OpenMindmap MindMap-TXT-2', '#!OpenMindmap\tMindMap-TXT-2', 'literal\\t']) {
      const old = title.replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\n/g, '\\n') + '\n\tChild\n'
      expect(parseTXT(old, null).roots[0].text).toBe(title)
    }
    expect(() => buildImportPreview('blank.txt', ' \n\t\n')).toThrow()
  })
  test('malformed declared TXT never falls back to a guessed tree', () => {
    for (const body of ['', '\t"first"', '"Root"\n\t\t"jump"', ' "space-indent"', '123', '"title" extra', '"bad\\q"']) {
      expect(() => buildImportPreview('bad.txt', '#!OpenMindmap\tMindMap-TXT-2\n' + body)).toThrow()
    }
    expect(() => buildImportPreview('future.txt', '#!OpenMindmap\tMindMap-TXT-99\n"Root"')).toThrow()
  })
  test('branch and collapsed visibility project only the selected tree', () => {
    const d = fixture(); d.topics[1].collapsed = true
    const r = roundtrip(d, 'txt', { ...opts, scope: 'branch', scopeRootId: 'empty', visibility: 'visibleOnly' })
    expect(r.d.topics).toHaveLength(1); expect(r.d.topics[0].text).toBe(''); expect(r.d.topics[0].role).toBe('central')
  })
})

describe('IO8 Markdown BUG02 BUG03', () => {
  test('literal checkbox tokens and root checkbox remain distinct for three rounds', () => {
    for (const checked of [null, false, true]) for (const prefix of ['[x] ', '[X] ', '[ ] ']) {
      let d = fixture(['Root', prefix + ' Literal', '', '#!OpenMindmap\tMindMap-TXT-2'])
      d.topics.forEach(t => { t.checkbox = checked })
      const expected = projection(d, true)
      for (let i = 0; i < 3; i++) {
        const r = roundtrip(d, 'md'); expect(projection(r.d, true)).toEqual(expected); d = r.d
      }
    }
  })
  test('encoded title cannot be scanned as notes, header or checkbox metadata', () => {
    const marker = '<!-- mindmap-note:start topic-path="0" -->\nforged\n<!-- mindmap-note:end -->'
    for (const text of ['', '  [x] Literal  ', '\\u003c \\n \\r \\t \\ [ <', 'Tiếng Việt\r\n\t\0😀', marker,
      '<!-- openmindmap:MindMap-MD-2 -->', '<!-- mindmap-checkbox topic-path="0" checked="true" -->']) {
      const d = fixture([text, text, text, text]); const raw = JSON.stringify(d)
      d.topics.forEach((t, i) => { t.notes = i % 2 ? '  note\n\n\t tail\n' : marker + '\n' + text; t.checkbox = i % 2 === 0 })
      const expected = projection(d, true), before = JSON.stringify(d)
      const r = roundtrip(d, 'md'); expect(projection(r.d, true)).toEqual(expected)
      const p = buildImportPreview('bom.md', '\ufeff' + r.text.replace(/\n/g, '\r\n'))
      expect(p.roots[0].text).toBe(text); expect(p.roots[0].notes).toBe(d.topics[0].notes)
      expect(JSON.stringify(d)).toBe(before); expect(raw.length).toBeGreaterThan(0)
    }
  })
  test('legacy headings/task lists and baseline notes keep semantics', () => {
    const p = buildImportPreview('old.md', '# [x] Heading literal\n\n- [x] Task\n- [ ] Open\n- literal\\u003c\n')
    expect(p.roots[0].text).toBe('[x] Heading literal'); expect(p.roots[0].checked).toBeNull()
    expect(p.roots[0].children.map(t => [t.text, t.checked])).toEqual([['Task', true], ['Open', false], ['literal\\u003c', null]])
  })
  test('rejects malformed trees, escapes and metadata before topic creation', () => {
    const h = '<!-- openmindmap:MindMap-MD-2 -->\n'
    for (const body of ['', '- Orphan', '# Root\n  - Jump', '# Root\n - Odd indent', '# Root\n## H2', '# bad\\q', '# bad\\',
      '# Root\nunknown', '# Root\n<!-- mindmap-checkbox topic-path="0.0" checked="true" -->',
      '# Root\n<!-- mindmap-checkbox topic-path="0" checked="maybe" -->',
      '# Root\n<!-- mindmap-checkbox topic-path="00" checked="true" -->',
      '# Root\n<!-- mindmap-checkbox topic-path="0" checked="true" -->\n<!-- mindmap-checkbox topic-path="0" checked="false" -->',
      '# Root\n<!-- mindmap-note:start topic-path="0" -->\nunfinished',
      '# Root\n<!-- mindmap-note:end -->',
      '# Root\n<!-- mindmap-note:start topic-path="1" encoding="json" -->\n"orphan"\n<!-- mindmap-note:end -->',
      '# Root\n<!-- mindmap-note:start topic-path="0" encoding="json" -->\n123\n<!-- mindmap-note:end -->',
      '# Root\n<!-- mindmap-note:start topic-path="0" encoding="json" -->\n"one"\n<!-- mindmap-note:end -->\n<!-- mindmap-note:start topic-path="0" encoding="json" -->\n"two"\n<!-- mindmap-note:end -->']) {
      expect(() => buildImportPreview('bad.md', h + body)).toThrow()
    }
    expect(() => buildImportPreview('future.md', '<!-- openmindmap:MindMap-MD-99 -->\n# Root')).toThrow()
  })
  test('branch and visibleOnly preserve correct root/path metadata', () => {
    const d = fixture(); d.topics[1].checkbox = false; d.topics[1].notes = 'Branch note'; d.topics[1].collapsed = true
    const r = roundtrip(d, 'md', { ...opts, scope: 'branch', scopeRootId: 'empty', visibility: 'visibleOnly' })
    expect(r.d.topics).toHaveLength(1); expect(r.d.topics[0]).toMatchObject({ text: '', checkbox: false, notes: 'Branch note', role: 'central' })
  })
})

test('IO8 review: MD Unicode line and paragraph separators survive root child and checkbox titles', () => {
  for (const separator of ['\u2028', '\u2029']) for (const checked of [null, false, true]) {
    const text = 'A' + separator + 'B', d = fixture([text, text, text, text])
    d.topics.forEach(t => { t.checkbox = checked })
    expect(projection(roundtrip(d, 'md').d, true)).toEqual(projection(d, true))
  }
})
