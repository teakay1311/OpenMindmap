import { describe, test, expect } from 'bun:test'
import { newProjectDoc, newTopic, parseProjectJSON, assertValidImportedProject, defaultLayout, LAYOUT_DEFAULTS, type LayoutKind } from '../lib/core/types'
import { buildImportPreview } from '../lib/io/importers'
import { computeLayout } from '../lib/layout/engine'
import { buildScene, sceneToSVG, assertImportGeometry, computeBounds } from '../lib/scene/scene'
import { arrowShapePath } from '../lib/scene/scene'
import { spawnSync } from 'node:child_process'
import { copyBranches, pasteBranch } from '../lib/core/clipboard'
import { applyCommand } from '../lib/core/commands'

// The browser supplies these metrics in production; deterministic canvas for node tests.
Object.defineProperty(globalThis, 'document', { configurable: true, value: {
  ...globalThis.document,
  createElement: () => ({ getContext: () => ({ font: '', save() {}, restore() {}, measureText: (s: string) => ({
    width: s.length * 8, actualBoundingBoxAscent: 10, actualBoundingBoxDescent: 3,
    actualBoundingBoxLeft: 0, actualBoundingBoxRight: s.length * 8,
  }) }) }),
} })

function gapChain(kind: LayoutKind = 'logic', gap = 1e308) {
  const d = newProjectDoc('P2 gap')
  d.layout = { ...defaultLayout(kind), level_gap: gap, direction: 'right' }
  let parent = d.central_topic_id
  for (let i = 0; i < 5; i++) {
    const t = newTopic({ id: `gap-${i}`, parent_id: parent, text: 'Infinity is ordinary text' })
    d.topics.push(t); parent = t.id
  }
  return d
}

describe('P2 level_gap geometry', () => {
  test('F01 valid long text keeps every line and finite geometry before cache publication', () => {
    const d = newProjectDoc('F01 long text')
    d.topics[0].text = 'a\n'.repeat(80000)
    const raw = JSON.stringify(d)
    const scene = buildScene(d, { strictGeometry: true })
    expect(scene.nodes[0].textLines).toHaveLength(80001)
    expect(scene.nodes[0].textLineY).toHaveLength(80001)
    expect(scene.nodes[0].textLineY.every(Number.isFinite)).toBe(true)
    expect(scene.nodes[0].textLines.every(line => Number.isFinite(line.width))).toBe(true)
    expect(Object.values(scene.bounds).every(Number.isFinite)).toBe(true)
    expect(JSON.stringify(d)).toBe(raw)
  })

  test('P2 review floating placement terminates when a finite increment cannot advance', () => {
    const script = `import {newProjectDoc,newTopic,defaultLayout} from './lib/core/types';import {computeLayout} from './lib/layout/engine';
      const d=newProjectDoc('finite nonprogress');d.layout={...defaultLayout('concept'),level_gap:1e308,start_angle_deg:0};
      d.topics.push(newTopic({id:'kid',parent_id:d.central_topic_id,text:'Child'}),newTopic({id:'float',parent_id:null,role:'floating',order:1,text:'Floating'}));
      try {computeLayout(d,()=>({w:100,h:50}),d.layout);process.exit(2)} catch(e){if(e.name!=='GeometryError')throw e;console.log('rejected')}`
    const child = spawnSync(process.execPath, ['-e', script], { cwd: new URL('..', import.meta.url), timeout: 1500, encoding: 'utf8' })
    expect(child.error?.message ?? '').toBe('')
    expect(child.status).toBe(0); expect(child.stdout).toContain('rejected')
  })
  test('P2 review strict checks current collapsed distribution as well as expanded', () => {
    const d = newProjectDoc('Collapsed bounds'); d.layout = { ...defaultLayout('balanced'), level_gap: 3.2e307 }
    for (let i=0;i<3;i++) d.topics.push(newTopic({id:`k${i}`,parent_id:d.central_topic_id,text:'child',order:i,collapsed:i===0}))
    for (let i=0;i<4;i++) d.topics.push(newTopic({id:`sib${i}`,parent_id:'k0',text:'child',order:i}))
    for (let i=1;i<3;i++) d.topics.push(newTopic({id:`child${i}`,parent_id:`k${i}`,text:'child'}),newTopic({id:`grand${i}`,parent_id:`child${i}`,text:'child'}))
    expect(() => buildScene(d,{includeCollapsed:true,strictGeometry:true})).not.toThrow()
    expect(() => assertImportGeometry(d)).toThrow(/hình học/)
  })
  test('F02 positioned single root skips an unused overflowing delta', () => {
    for (const withChild of [false, true]) {
      const src = newProjectDoc('F02 source')
      src.topics.push(newTopic({ id: 'r', parent_id: src.central_topic_id, text: 'R', manual_position: { x: -1e308, y: 0 } }))
      if (withChild) src.topics.push(newTopic({ id: 'c', parent_id: 'r', text: 'C' }))
      const clip = copyBranches(src, ['r'])!, before = JSON.stringify(clip), sourceRaw = JSON.stringify(src)
      const dst = newProjectDoc('F02 target'); dst.layout.kind = 'freeform'
      const command = pasteBranch(dst, clip, dst.central_topic_id, { x: 1e308, y: 0 })
      expect(applyCommand(dst, command).ok).toBe(true)
      const root = dst.topics.find(t => t.text === 'R')!
      expect(root.manual_position).toEqual({ x: 1e308, y: 0 })
      if (withChild) expect(dst.topics.find(t => t.text === 'C')!.manual_position).toBeNull()
      expect(JSON.stringify(clip)).toBe(before); expect(JSON.stringify(src)).toBe(sourceRaw)
    }
  })
  test('F02 automatic waypoint copy does not force an unused delta', () => {
    const src = newProjectDoc('F02 auto source')
    src.topics.push(newTopic({ id: 'r', parent_id: src.central_topic_id, text: 'R', manual_position: { x: -1e308, y: 0 } }), newTopic({ id: 'c', parent_id: 'r', text: 'C' }))
    src.crosslinks = [{ id: 'inner', source: 'r', target: 'c', waypoints: [{ x: 20, y: 30 }] }]
    const clip = copyBranches(src, ['r'])!, dst = newProjectDoc('F02 auto target')
    expect(applyCommand(dst, pasteBranch(dst, clip, dst.central_topic_id, { x: 1e308, y: 0 })).ok).toBe(true)
    expect(dst.crosslinks[0].waypoints).toEqual([{ x: 20, y: 30 }])
    expect(dst.crosslinks[0].waypoints).not.toBe(clip.crosslinks![0].waypoints)
  })
  test('F02 single-root consumers still reject a required overflowing delta atomically', () => {
    for (const consumer of ['node', 'waypoint'] as const) {
      const src = newProjectDoc('F02 invalid translation')
      src.topics.push(newTopic({ id: 'r', parent_id: src.central_topic_id, text: 'R', manual_position: { x: -1e308, y: 0 } }), newTopic({ id: 'c', parent_id: 'r', text: 'C', manual_position: consumer === 'node' ? { x: 0, y: 10 } : null }))
      if (consumer === 'waypoint') src.crosslinks = [{ id: 'inner', source: 'r', target: 'c', waypoints: [{ x: 20, y: 30 }] }]
      const clip = copyBranches(src, ['r'])!, dst = newProjectDoc('F02 invalid target'); dst.layout.kind = 'freeform'
      const before = JSON.stringify(dst)
      expect(() => pasteBranch(dst, clip, dst.central_topic_id, { x: 1e308, y: 0 })).toThrow(/hình học/)
      expect(JSON.stringify(dst)).toBe(before)
    }
  })
  test('P2 review clipboard refuses nonfinite deltas before producing a command', () => {
    const src = gapChain('logic',1.4e308);src.layout.direction='left';src.topics=src.topics.slice(0,3)
    src.topics[2].parent_id=src.central_topic_id;src.topics[2].order=1
    const positions=Object.fromEntries([...buildScene(src).layoutResult.pos].map(([id,b])=>[id,{x:b.x,y:b.y}]))
    const clip=copyBranches(src,['gap-0','gap-1'],positions)!,dst=gapChain('freeform',1.4e308);dst.topics=dst.topics.slice(0,2)
    const raw=JSON.stringify(dst)
    expect(() => pasteBranch(dst,clip,dst.central_topic_id,{x:7e307,y:28})).toThrow(/hình học/)
    expect(JSON.stringify(dst)).toBe(raw)
  })
  test('P2 review clipboard checks translated nodes and waypoints before command creation', () => {
    const src=gapChain('logic',90);src.topics=src.topics.slice(0,3);src.topics[2].parent_id=src.central_topic_id
    src.crosslinks=[{id:'link',source:'gap-0',target:'gap-1',waypoints:[{x:1e308,y:0}]}]
    const dst=gapChain('freeform',90),raw=JSON.stringify(dst)
    for (const secondX of [1e308,0]) {
      const clip=copyBranches(src,['gap-0','gap-1'],{'gap-0':{x:0,y:0},'gap-1':{x:secondX,y:50}})!
      expect(()=>pasteBranch(dst,clip,dst.central_topic_id,{x:1e308,y:0})).toThrow(/hình học/)
      expect(JSON.stringify(dst)).toBe(raw)
    }
  })
  test('P2 review arrow parser keeps finite exponent endpoints', () => {
    expect(arrowShapePath('M 0 0 L 0 1e+308',true)).not.toBeNull()
    expect(arrowShapePath('M 0 0 L NaN Infinity',true)).toBeNull()
  })
  for (const kind of ['logic', 'tree', 'radial'] as const) test(`engine rejects overflow in ${kind}`, () => {
    const d = gapChain(kind)
    expect(() => computeLayout(d, () => ({ w: 100, h: 50 }), d.layout)).toThrow(/hình học/)
  })
  test('strict preview rejects hidden overflow before accepting a file', () => {
    const d = gapChain(); d.topics[0].collapsed = true
    const raw = JSON.stringify(d)
    expect(() => buildImportPreview('gap.json', raw)).toThrow(/hình học/)
    expect(JSON.stringify(d)).toBe(raw)
  })
  test('stored fallback uses current layout default once and never mutates source', () => {
    for (const kind of ['logic', 'radial', 'tree'] as const) {
      const d = gapChain(kind), raw = JSON.stringify(d)
      const scene = buildScene(d)
      expect((scene as typeof scene & { temporaryLevelGap?: number }).temporaryLevelGap).toBe(defaultLayout(kind).level_gap)
      expect(scene.nodes).toHaveLength(6)
      expect(Object.values(scene.bounds).every(Number.isFinite)).toBe(true)
      const svg = sceneToSVG(scene, { padding: 24, background: 'canvas' })
      expect(svg).not.toMatch(/(?:[=" ,])(?:-?Infinity|NaN)(?:[" ,]|$)/)
      expect(JSON.stringify(d)).toBe(raw)
    }
  })
  test('finite huge coordinates survive scene rounding and exponent bounds', () => {
    const d = gapChain('logic', 1e307); d.topics = d.topics.slice(0, 2)
    const scene = buildScene(d)
    expect(scene.byId.get('gap-0')!.box.x).toBeGreaterThan(9e306)
    expect(Object.values(scene.byId.get('gap-0')!.box).every(Number.isFinite)).toBe(true)
    expect(scene.bounds.w).toBeGreaterThan(9e306)
  })
  test('every layout preserves normal inputs, branch_gap=0 and large safe gap', () => {
    for (const kind of Object.keys(LAYOUT_DEFAULTS) as LayoutKind[]) {
      const d = gapChain(kind, 240); d.layout.branch_gap = 0
      expect(() => buildImportPreview('safe.json', JSON.stringify(d))).not.toThrow()
      const scene = buildScene(d)
      expect(Object.values(scene.bounds).every(Number.isFinite)).toBe(true)
    }
    expect(() => buildImportPreview('safe-large.json', JSON.stringify(gapChain('logic', 1e100)))).not.toThrow()
  })
  test('invalid preflight does not poison canvas or export caches', () => {
    const d = gapChain('logic', 90), first = buildScene(d)
    const before = first.nodes.map(n => ({ id: n.id, box: n.box }))
    assertImportGeometry(gapChain('logic', 140))
    expect(buildScene(d).nodes[0]).toBe(first.nodes[0])
    try { buildImportPreview('bad.json', JSON.stringify(gapChain())) } catch {}
    buildScene(gapChain(), { cacheForExport: true })
    expect(buildScene(d).nodes.map(n => ({ id: n.id, box: n.box }))).toEqual(before)
  })
  test('finite boxes with overflowing combined spans and SVG padding are rejected', () => {
    const d = gapChain('freeform', 90)
    d.topics.forEach((t, i) => { t.manual_position = { x: i % 2 ? 1e308 : -1e308, y: i * 100 } })
    expect(() => computeLayout(d, () => ({ w: 100, h: 50 }), d.layout)).toThrow(/hình học/)
    const scene = buildScene(gapChain('logic', 90))
    expect(() => sceneToSVG(scene, { padding: 1e308, background: 'canvas' })).toThrow(/viewBox/)
    expect(() => computeBounds([], [{ id: 'bad', d: 'M 0 0 L 1e309 0', color: '#000', width: 1, dash: 'solid', from: 'a', to: 'b' }], [], [])).toThrow(/hình học/)
  })
})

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
