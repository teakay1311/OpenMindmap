import { Asset, Crosslink, isManualLayout, ProjectDocV3, stableSeed, Topic, uuid } from './types'
import { buildIndex, descendantsOf, getTopic, idxAncestors, idxChildren } from './tree'
import { Command } from './commands'
import { assertFiniteNumbers } from '../layout/geometry'

type Point = { x: number; y: number }
export interface BranchClipboard {
  topics: Topic[]; rootId: string; rootIds?: string[]; assets: Asset[]; crosslinks?: Crosslink[]
  rootPositions?: Record<string, Point>
}

export function branchRoots(doc: ProjectDocV3, ids: string[]): string[] {
  const index = buildIndex(doc)
  const selected = new Set(ids.filter(id => index.byId.has(id)))
  const roots = new Set([...selected].filter(id => idxAncestors(index, id).every(parent => !selected.has(parent.id))))
  const ordered: string[] = []
  const stack = [index.byId.get(doc.central_topic_id)!, ...idxChildren(index, null).filter(t => t.id !== doc.central_topic_id)].filter(Boolean).reverse()
  const seen = new Set<string>()
  while (stack.length) {
    const topic = stack.pop()!
    if (seen.has(topic.id)) continue
    seen.add(topic.id)
    if (roots.has(topic.id)) ordered.push(topic.id)
    stack.push(...[...idxChildren(index, topic.id)].reverse())
  }
  return ordered
}

function clipboardForest(clip: BranchClipboard): { roots: string[]; groups: Topic[][] } {
  const roots = clip.rootIds === undefined ? [clip.rootId] : clip.rootIds
  if (!Array.isArray(roots) || !roots.length || roots[0] !== clip.rootId || new Set(roots).size !== roots.length
    || !Array.isArray(clip.topics) || !clip.topics.length || !Array.isArray(clip.assets)) throw new Error('Clipboard không có danh sách nhánh hợp lệ')
  const topics = new Map(clip.topics.map(t => [t.id, t]))
  if (topics.size !== clip.topics.length || clip.topics.some(t => !t.id)) throw new Error('Clipboard có ID node trùng hoặc không hợp lệ')
  const rootSet = new Set(roots)
  const children = new Map<string, Topic[]>()
  for (const topic of clip.topics) {
    if (rootSet.has(topic.id)) {
      if (topic.parent_id && topics.has(topic.parent_id)) throw new Error('Clipboard có nhánh gốc chồng lặp')
    } else {
      if (!topic.parent_id || !topics.has(topic.parent_id)) throw new Error('Clipboard thiếu node cha')
      const siblings = children.get(topic.parent_id) ?? []
      siblings.push(topic)
      children.set(topic.parent_id, siblings)
    }
  }
  const visited = new Set<string>()
  const groups = roots.map(id => {
    const root = topics.get(id)
    if (!root) throw new Error('Clipboard không có node gốc')
    const group: Topic[] = [], pending = [root]
    while (pending.length) {
      const topic = pending.pop()!
      if (visited.has(topic.id)) throw new Error('Clipboard có vòng lặp hoặc node trùng')
      visited.add(topic.id)
      group.push(topic)
      pending.push(...[...(children.get(topic.id) ?? [])].sort((a, b) => b.order - a.order))
    }
    return group
  })
  if (visited.size !== topics.size) throw new Error('Clipboard có node không thuộc nhánh')
  const assets = new Set(clip.assets.map(a => a.id))
  if (assets.size !== clip.assets.length || clip.assets.some(a => !a.id)) throw new Error('Clipboard có ID ảnh trùng hoặc không hợp lệ')
  if (clip.topics.some(t => t.image && !assets.has(t.image.asset_id))) throw new Error('Clipboard thiếu dữ liệu ảnh. Hãy sao chép lại nhánh nguồn.')
  const links = clip.crosslinks ?? []
  if (!Array.isArray(links) || new Set(links.map(c => c.id)).size !== links.length
    || links.some(c => !c.id || c.source === c.target || !topics.has(c.source) || !topics.has(c.target))) throw new Error('Clipboard có đường nối không hợp lệ')
  return { roots, groups }
}

export function copyBranches(doc: ProjectDocV3, ids: string[], rootPositions?: Record<string, Point>): BranchClipboard | null {
  const roots = branchRoots(doc, ids)
  if (!roots.length) return null
  const topics = structuredClone(roots.flatMap(id => [getTopic(doc, id)!, ...descendantsOf(doc, id)]))
  const included = new Set(topics.map(t => t.id))
  const images = new Set(topics.flatMap(t => t.image ? [t.image.asset_id] : []))
  const clip: BranchClipboard = {
    rootId: roots[0], ...(roots.length > 1 ? { rootIds: roots } : {}), topics,
    assets: structuredClone(doc.assets.filter(a => images.has(a.id))),
    crosslinks: structuredClone(doc.crosslinks.filter(c => included.has(c.source) && included.has(c.target))),
    ...(roots.length > 1 && rootPositions ? { rootPositions: structuredClone(rootPositions) } : {}),
  }
  clipboardForest(clip)
  return clip
}

export function copyBranch(doc: ProjectDocV3, rootId: string): BranchClipboard | null {
  return copyBranches(doc, [rootId])
}

export function pasteBranch(doc: ProjectDocV3, clip: BranchClipboard, parentId: string, position?: { x: number; y: number }): Command {
  if (!getTopic(doc, parentId)) throw new Error('Node đích không tồn tại')
  const { roots, groups } = clipboardForest(clip)
  const multiple = roots.length > 1
  const rootSet = new Set(roots)
  const finite = (p: Point) => Number.isFinite(p.x) && Number.isFinite(p.y)
  if (position && !finite(position)) throw new Error('Vị trí dán không hợp lệ')
  const positions = new Map(roots.map(id => [id, multiple ? clip.rootPositions?.[id] ?? clip.topics.find(t => t.id === id)!.manual_position : clip.topics.find(t => t.id === id)!.manual_position]))
  if (multiple && isManualLayout(doc.layout.kind) && [...positions.values()].some(p => !p || !finite(p))) throw new Error('Clipboard thiếu tọa độ nhánh. Hãy sao chép lại.')
  const anchor = positions.get(roots[0])
  let delta: Point | undefined
  const getDelta = (): Point => {
    if (!delta) {
      const next = position && anchor
        ? { x: position.x - anchor.x, y: position.y - anchor.y }
        : { x: 32, y: 32 }
      assertFiniteNumbers('độ dịch nhánh dán', next.x, next.y)
      delta = next
    }
    return delta
  }
  const idMap = new Map(clip.topics.map(t => [t.id, uuid()]))
  const assetMap = new Map<string, string>()
  const assets: Asset[] = []
  for (const asset of clip.assets ?? []) {
    const existing = doc.assets.find(a => a.id === asset.id)
    const identical = existing && existing.mime === asset.mime && existing.width === asset.width && existing.height === asset.height && existing.data_url === asset.data_url
    const id = existing && !identical ? uuid() : asset.id
    assetMap.set(asset.id, id)
    if (!identical) assets.push({ ...structuredClone(asset), id })
  }
  const topics = clip.topics.map(t => {
    const root = rootSet.has(t.id)
    if (t.image && !assetMap.has(t.image.asset_id)) throw new Error('Clipboard thiếu dữ liệu ảnh. Hãy sao chép lại nhánh nguồn.')
    const id = idMap.get(t.id)!
    const origin = root && multiple && isManualLayout(doc.layout.kind) ? positions.get(t.id)! : t.manual_position
    if (origin && !finite(origin)) throw new Error('Clipboard có tọa độ node không hợp lệ')
    const manual_position = !multiple && root && position ? { ...position } : origin ? { x: origin.x + getDelta().x, y: origin.y + getDelta().y } : null
    if (manual_position) assertFiniteNumbers('tọa độ nhánh dán', manual_position.x, manual_position.y)
    return { ...structuredClone(t), id, parent_id: root ? parentId : idMap.get(t.parent_id!)!,
      role: 'normal' as const,
      branch_color_seed: stableSeed(id),
      image: t.image ? { ...t.image, asset_id: assetMap.get(t.image.asset_id)! } : t.image,
      manual_position }
  })
  const root = topics.find(t => t.id === idMap.get(clip.rootId))
  if (!root) throw new Error('Clipboard không có node gốc')
  const crosslinks = (clip.crosslinks ?? []).map(c => {
    if (c.waypoints?.some(p => !finite(p))) throw new Error('Clipboard có điểm uốn không hợp lệ')
    const waypoints = !c.waypoints?.length ? c.waypoints : isManualLayout(doc.layout.kind)
      ? c.waypoints.map(p => ({ x: p.x + getDelta().x, y: p.y + getDelta().y }))
      : structuredClone(c.waypoints)
    waypoints?.forEach(p => assertFiniteNumbers('điểm uốn nhánh dán', p.x, p.y))
    return {
      ...structuredClone(c), id: uuid(), source: idMap.get(c.source)!, target: idMap.get(c.target)!,
      waypoints,
    }
  })
  if (multiple) {
    const byId = new Map(topics.map(t => [t.id, t]))
    return { type: 'composite', commands: [
      ...groups.map((group, i): Command => ({ type: 'addSubtree', topics: group.map(t => byId.get(idMap.get(t.id)!)!), assets: i === 0 ? assets : [], rootParentId: parentId, rootIndex: null, focusEditor: false })),
      ...crosslinks.map((crosslink): Command => ({ type: 'addCrosslink', crosslink })),
    ] }
  }
  return { type: 'addSubtree', crosslinks, topics: [root, ...topics.filter(t => t !== root)], assets, rootParentId: parentId, rootIndex: null, focusEditor: false }
}
