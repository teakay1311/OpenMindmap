import { describe, test, expect } from 'bun:test'
import { newProjectDoc, newTopic, parseProjectJSON, assertValidImportedProject } from '../lib/core/types'
import { buildImportPreview } from '../lib/io/importers'
import { computeLayout } from '../lib/layout/engine'

function set(doc: object, path: string, value: unknown) {
  const parts = path.replace(/\[(\d+)\]/g, '.$1').split('.'); let obj: any = doc
  for (const key of parts.slice(0, -1)) obj = obj[key] ??= {}
  if (value === undefined) delete obj[parts.at(-1)!]
  else obj[parts.at(-1)!] = value
}
const ranges: [string, number, number][] = [
  ['layout.node_gap', 4, Infinity], ['layout.branch_gap', 0, Infinity], ['layout.level_gap', 30, Infinity], ['layout.root_island_gap', 40, Infinity],
  ['topics[0].style.text.font_size_pt', 6, 96], ['topics[0].style.text.line_height_multiplier', 1, 2],
  ['topics[0].style.text.paragraph_gap_world', 0, 32], ['topics[0].style.text.wrap_width_world', 80, 800],
  ['topics[0].style.box_style.width_world', 32, 1200], ['topics[0].style.box_style.height_world', 24, 800],
  ['topics[0].style.box_style.min_width_world', 0, Infinity], ['topics[0].style.box_style.min_height_world', 0, Infinity],
  ['topics[0].style.box_style.corner_radius_world', 0, 32], ['topics[0].style.box_style.stroke_width_world', 0, 12],
  ['topics[0].style.hierarchy_edge.width_world', 0.5, 12], ['topics[0].branch_style_override.font_size_pt', 6, 96],
  ['topics[0].branch_style_override.edge_width_world', 0.5, 12], ['map_style_overrides.text.font_size_pt', 6, 96],
  ['role_style_defaults.central.box_style.width_world', 32, 1200],
]
describe('IO8 numeric BUG04 BUG07', () => {
  for (const [path, min, max] of ranges) test(path + ' validates raw and commit candidates with precise bounds', () => {
    for (const value of [min, Number.isFinite(max) ? max : min + 2000, undefined, ...(path.startsWith('layout.') ? [] : [null])]) {
      const d = newProjectDoc('Valid'); set(d, path, value)
      expect(() => parseProjectJSON(JSON.stringify(d))).not.toThrow()
      expect(() => assertValidImportedProject(d)).not.toThrow()
    }
    for (const value of [min - 0.1, ...(Number.isFinite(max) ? [max + 0.1] : []), '12', Infinity, ...(path.startsWith('layout.') ? [null] : [])]) {
      const d = newProjectDoc('Invalid'); set(d, path, value)
      expect(() => assertValidImportedProject(d)).toThrow(path)
      if (value !== Infinity) expect(() => parseProjectJSON(JSON.stringify(d))).toThrow(path)
    }
  })
  test('radial overflow is rejected raw before coercion and before any scene output', () => {
    const d = newProjectDoc('Radial'); d.layout.kind = 'radial'
    d.topics.push(newTopic({ id: 'leaf', text: 'Leaf', parent_id: d.central_topic_id }))
    const raw = JSON.stringify(d).replace('"start_angle_deg":-90', '"start_angle_deg":1e309')
    expect(() => buildImportPreview('overflow.json', raw)).toThrow('layout.start_angle_deg')
    for (const value of [null, '90', Infinity, NaN]) {
      set(d, 'layout.start_angle_deg', value)
      expect(() => assertValidImportedProject(d)).toThrow('layout.start_angle_deg')
    }
    d.layout.start_angle_deg = -450; d.layout.branch_gap = 0
    const parsed = parseProjectJSON(JSON.stringify(d)).doc
    const result = computeLayout(parsed, () => ({ w: 100, h: 50 }), parsed.layout)
    expect([...result.pos.values()].every(box => Object.values(box).every(Number.isFinite))).toBe(true)
  })
  test('padding tuple and font weight preserve inheritance and reject wrong values', () => {
    for (const value of [[0, 64, 0, 64], null, undefined]) {
      const d = newProjectDoc('Valid'); set(d, 'topics[0].style.text.padding_world', value)
      expect(() => parseProjectJSON(JSON.stringify(d))).not.toThrow()
    }
    for (const value of [[-1, 0, 0, 0], [0, 0, 0, 65], [1, 2, 3], [1, 2, 3, 4, 5], ['1', 2, 3, 4]]) {
      const d = newProjectDoc('Invalid'); set(d, 'topics[0].style.text.padding_world', value)
      expect(() => parseProjectJSON(JSON.stringify(d))).toThrow('padding_world')
    }
    for (const value of [400, 500, 600, 700, null, undefined]) {
      const d = newProjectDoc('Valid'); set(d, 'topics[0].style.text.font_weight', value)
      expect(() => parseProjectJSON(JSON.stringify(d))).not.toThrow()
    }
    const d = newProjectDoc('Invalid'); set(d, 'topics[0].style.text.font_weight', 450)
    expect(() => parseProjectJSON(JSON.stringify(d))).toThrow('font_weight')
  })
  test('source is derived before migration; stored compatibility still checks references', () => {
    for (const sv of [1, 2]) {
      const d = { ...newProjectDoc('Legacy'), schema_version: sv }; set(d, 'topics[0].style.text.font_size_pt', -10)
      const p = buildImportPreview('legacy.json', JSON.stringify(d))
      expect(p.validationSource).toBe('legacy-migrated')
      expect(() => assertValidImportedProject(p.nativeDoc!, { validationSource: p.validationSource })).not.toThrow()
    }
    const d = newProjectDoc('Stored'); set(d, 'topics[0].style.text.font_size_pt', -10)
    const parsed = parseProjectJSON(JSON.stringify(d), { storedDepth: true, validationSource: 'stored-compatible' })
    expect(parsed.validationSource).toBe('stored-compatible')
    expect(() => parseProjectJSON(JSON.stringify({ ...d, validationSource: 'stored-compatible' }))).toThrow('font_size_pt')
    d.crosslinks.push({ id: 'bad-link', source: d.central_topic_id, target: 'missing' })
    expect(() => parseProjectJSON(JSON.stringify(d), { storedDepth: true, validationSource: 'stored-compatible' })).toThrow('nối chéo')
  })
})

test('IO8 legacy nonfinite angle is contained at scene boundary without mutating the source', () => {
  const d = newProjectDoc('Legacy scene'); d.layout.kind = 'radial'; d.layout.start_angle_deg = Infinity
  d.topics.push(newTopic({ id: 'leaf', text: 'Leaf', parent_id: d.central_topic_id }))
  const result = computeLayout(d, () => ({ w: 100, h: 50 }), d.layout)
  expect([...result.pos.values()].every(box => Object.values(box).every(Number.isFinite))).toBe(true)
  expect(d.layout.start_angle_deg).toBe(Infinity)
})
