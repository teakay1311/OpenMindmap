import { describe, test, expect, beforeEach } from 'bun:test'
import { DOMParser as TestDOMParser } from '@xmldom/xmldom'
import { useApp as app } from '../lib/store'
import { newProjectDoc, newTopic, parseProjectJSON } from '../lib/core/types'
import { defaultSettings, STORAGE_KEYS as K, simpleHash, pushTrash, generationAuxiliaryKey } from '../lib/storage/projects'
import { buildImportPreview, parseOPML } from '../lib/io/importers'
import { inspectNativeImportId } from '../lib/storage/persistence'
import { applyCommand, cmdBuilders } from '../lib/core/commands'
import { copyBranch, copyBranches, pasteBranch } from '../lib/core/clipboard'
import { resolveStyle } from '../lib/core/style'
import { sha256Hex } from '../lib/io/images'
import { NODE_ICONS } from '../lib/scene/icons'
import { buildCatalogItems, copySelection, pasteFromClipboard } from '../lib/core/menuCatalog'
import { computeLayout } from '../lib/layout/engine'
import { buildScene, makeSizeOf, sceneToSVG, shapeBorderAnchor } from '../lib/scene/scene'
import { exportOPML, exportJSON, estimatePNG, pngDimensionsFromWorld, planPdfMultipage } from '../lib/io/exporters'
import { layoutTextBlock } from '../lib/scene/text'
import { requestInitialTitleSelection } from '../components/CanvasView'

test('P2 gap stored fallback preserves linked graph through export, commands, reload and recovery', async () => {
  const d = await linkedNotesFixture()
  d.drawings.push({ id: 'gap-pen', kind: 'pen', points: [{ x: 10, y: 10 }, { x: 30, y: 20 }], color: '#123456', width_world: 2, opacity: 1, layer_order: 0 })
  d.layout.kind = 'logic'; d.layout.direction = 'right'; d.layout.level_gap = 1e308
  for (let i = 1; i < d.topics.length; i++) {
    d.topics[i].parent_id = d.topics[i - 1].id; d.topics[i].role = 'normal'; d.topics[i].order = 0
  }
  // Keep the fixture's assets, image references, crosslinks and drawings intact.
  const raw = JSON.stringify(d)
  const { metaFromDoc } = await import('../lib/storage/projects')
  memory.set(K.project(d.project_id), raw); memory.set(K.registry, JSON.stringify([metaFromDoc(d)]))
  app.setState({ doc: null, persistedRaw: null, saveStatus: 'none' })
  expect(await app.getState().openProject(d.project_id)).toBe(true)
  const before = Object.fromEntries(memory), source = JSON.stringify(app.getState().doc)
  const scene = buildScene(app.getState().doc!, { includeDrawings: true })
  expect(scene.temporaryLevelGap).toBe(90)
  expect(d.assets).toHaveLength(1); expect(d.drawings).toHaveLength(1)
  expect(JSON.stringify(app.getState().doc)).toBe(source)
  expect(Object.fromEntries(memory)).toEqual(before)
  expect(JSON.parse(exportJSON(app.getState().doc!, verifiedOptions)).layout.level_gap).toBe(1e308)
  expect(JSON.parse(exportJSON(app.getState().doc!, verifiedOptions)).assets).toEqual(d.assets)
  const st = app.getState()
  st.dispatch({ type: 'setLayout', before: st.doc!.layout, after: { ...st.doc!.layout, level_gap: 120 } }, 'Khoảng cấp')
  st.undo(); expect(app.getState().doc!.layout.level_gap).toBe(1e308)
  st.redo(); expect(app.getState().doc!.layout.level_gap).toBe(120)
  expect((await app.getState().saveNow()).kind).toBe('saved')
  expect(await app.getState().openProject(d.project_id)).toBe(true)
  for (const key of ['topics', 'assets', 'crosslinks', 'drawings'] as const) expect(app.getState().doc![key]).toEqual(d[key])
  const stored = app.getState().doc!, storedRaw = memory.get(K.project(d.project_id))!
  const draft = { journal_schema_version: 1 as const, project_id: d.project_id, node_id: d.topics[1].id, field: 'title' as const,
    base_document_revision: stored.document_revision, base_field_value: stored.topics[1].text, draft_text: 'P2 recovered', timestamp: new Date().toISOString() }
  memory.set(K.journal(d.project_id), JSON.stringify(draft))
  app.setState({ recovery: { open: true, candidates: [{ kind: 'draft', projectId: d.project_id, projectName: d.name, timestamp: draft.timestamp, detail: '', doc: stored, draft, baseRaw: storedRaw }] } })
  expect(await app.getState().applyRecovery(0, true)).toBe(true)
  expect(app.getState().doc!.topics[1].text).toBe('P2 recovered')
  expect(app.getState().doc!.assets).toEqual(d.assets); expect(app.getState().doc!.crosslinks).toEqual(d.crosslinks)
  expect(app.getState().doc!.drawings).toEqual(d.drawings); expect(memory.get(K.project(d.project_id))).toBe(storedRaw)
})

const memory = new Map<string, string>()
let failKey = ''
let lockTail = Promise.resolve()
const events = new EventTarget()

Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (key === failKey) throw new Error('TEST_QUOTA')
      memory.set(key, String(value))
    },
    removeItem: (key: string) => memory.delete(key),
    key: (i: number) => [...memory.keys()][i],
    get length() { return memory.size },
  },
})
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: {
    locks: {
      request: (_name: string, options: { signal: AbortSignal }, callback: () => unknown) => {
        const task = lockTail.then(() => {
          if (options.signal.aborted) throw new Error('aborted')
          return callback()
        })
        lockTail = task.then(() => {}, () => {})
        return task
      },
    },
  },
})
Object.assign(globalThis, {
  window: { addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events), matchMedia: () => ({ matches: false }) },
  document: {
    documentElement: { classList: { toggle() {} }, style: {} },
    addEventListener() {},
    removeEventListener() {},
    visibilityState: 'visible',
    querySelector: () => null,
    createElement: () => ({
      width: 8,
      height: 8,
      getContext: () => ({
        font: '',
        textAlign: '',
        textBaseline: '',
        save() {},
        restore() {},
        measureText: (s: string) => ({
          width: [...s].length * 7.5,
          actualBoundingBoxAscent: 9,
          actualBoundingBoxDescent: 3,
          actualBoundingBoxLeft: 0,
          actualBoundingBoxRight: [...s].length * 7.5,
        }),
      }),
    }),
  },
  DOMParser: class {
    parseFromString(xml: string) {
      const doc = new TestDOMParser().parseFromString(xml, 'text/xml')
      return { querySelector: (selector: string) => doc.getElementsByTagName(selector).item(0) }
    }
  },
})

function overlapBoxes(a: { x: number; y: number; w: number; h: number }, b: { x: number; y: number; w: number; h: number }): number {
  const ox = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
  const oy = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
  return ox > 0.5 && oy > 0.5 ? ox * oy : 0
}

async function seed() {
  const old = app.getState()
  if (old._autosaveTimer) clearTimeout(old._autosaveTimer)
  if (old._journalTimer) clearTimeout(old._journalTimer)
  old._unwatch?.()
  failKey = ''
  memory.clear()
  memory.set(K.settings, JSON.stringify({ ...defaultSettings(), autosaveEnabled: false }))
  const doc = newProjectDoc('Fixture A')
  doc.topics.push(
    newTopic({ id: 'child1', parent_id: doc.central_topic_id, order: 0, text: 'Nhánh 1' }),
    newTopic({ id: 'child2', parent_id: doc.central_topic_id, order: 1, text: 'Nhánh 2' }),
  )
  const raw = JSON.stringify(doc)
  memory.set(K.project(doc.project_id), raw)
  memory.set(K.registry, JSON.stringify([{
    id: doc.project_id,
    name: doc.name,
    lastOpened: doc.updated_at,
    createdAt: doc.updated_at,
    nodeCount: doc.topics.length,
    revision: doc.document_revision,
  }]))
  app.setState({
    doc,
    generation: old.generation + 1,
    persistedRaw: raw,
    savedHash: simpleHash(raw),
    saveStatus: 'clean',
    saveError: null,
    settings: { ...defaultSettings(), autosaveEnabled: false },
    registry: JSON.parse(memory.get(K.registry)!),
    past: [],
    future: [],
    editor: null,
    crosslinkEditor: null,
    selection: [],
    focusRootId: null,
    cameraBeforeFocus: null,
    camera: { x: 0, y: 0, zoom: 1 },
    importOpen: false,
    exportOpen: null,
    settingsOpen: false,
    shortcutsOpen: false,
    recovery: { open: false, candidates: [] },
    transitionBusy: false,
    leavePrompt: null,
    confirm: null,
    toasts: [],
    _autosaveTimer: null,
    _journalTimer: null,
    _notesJournalReconciliations: [],
    _notesSaveVerification: null,
  })
  return doc
}

beforeEach(seed)

function withTitleSelectionDOM(run: (dom: {
  mount(): void; flush(): void; overlay(open: boolean): void; focusAvailable(ready: boolean): void; pending(): number;
  cancel(): void; selected(): number; fullSelection(): boolean; listeners(): number; observers(): number;
}) => void) {
  const doc = document as unknown as Record<string, unknown>
  const saved = ['querySelector', 'body', 'activeElement', 'addEventListener', 'removeEventListener'].map(key => [key, Object.getOwnPropertyDescriptor(doc, key)] as const)
  const globals = ['queueMicrotask', 'MutationObserver'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  const tasks: Array<() => void> = []
  let blocked = false, selected = 0, listeners = 0, focusAvailable = true
  const focusEvents = new EventTarget()
  const observers = new Set<() => void>()
  const subscribe = app.subscribe
  app.subscribe = listener => {
    listeners++
    const off = subscribe(listener)
    return () => { listeners--; off() }
  }
  Object.assign(doc, { body: {}, activeElement: null, querySelector: () => blocked ? {} : null,
    addEventListener: focusEvents.addEventListener.bind(focusEvents), removeEventListener: focusEvents.removeEventListener.bind(focusEvents) })
  Object.assign(globalThis, {
    queueMicrotask: (callback: () => void) => tasks.push(callback),
    MutationObserver: class {
      constructor(private callback: () => void) {}
      observe() { observers.add(this.callback) }
      disconnect() { observers.delete(this.callback) }
    },
  })
  const input = {
    isConnected: true, value: app.getState().editor!.draft, selectionStart: 0, selectionEnd: 0,
    focus() { if (focusAvailable) { doc.activeElement = input; focusEvents.dispatchEvent(new Event('focusin')) } },
    setSelectionRange(start: number, end: number) { selected++; this.selectionStart = start; this.selectionEnd = end },
  } as unknown as HTMLTextAreaElement
  let mounted = false
  const task = requestInitialTitleSelection(() => mounted ? input : null)
  try {
    run({
      mount() { mounted = true; task.retry() },
      flush() { const work = tasks.splice(0); work.forEach(cb => cb()) },
      overlay(open) { blocked = open; [...observers].forEach(cb => cb()) },
      focusAvailable(ready) { focusAvailable = ready; if (ready) focusEvents.dispatchEvent(new Event('focusin')) },
      cancel: task.cancel, pending: () => tasks.length, selected: () => selected,
      fullSelection: () => doc.activeElement === input && input.selectionStart === 0 && input.selectionEnd === input.value.length,
      listeners: () => listeners, observers: () => observers.size,
    })
  } finally {
    task.cancel()
    tasks.splice(0).forEach(cb => cb())
    expect(tasks.length).toBe(0)
    expect(listeners).toBe(0)
    expect(observers.size).toBe(0)
    app.subscribe = subscribe
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(doc, key, descriptor)
      else delete doc[key]
    }
    for (const [key, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
}

describe('New-title selection lifecycle', () => {
  test('waits for mount, transition and overlay close, then selects exactly once and releases resources', () => {
    app.getState().addChildToSelection('child1')
    withTitleSelectionDOM(dom => {
      expect(dom.pending()).toBe(0)
      app.setState({ transitionBusy: true })
      dom.mount()
      dom.overlay(true)
      app.setState({ transitionBusy: false })
      expect(dom.observers()).toBe(1)
      expect(dom.pending()).toBe(0)
      dom.overlay(false)
      app.setState({ camera: { x: 80, y: 50, zoom: 1.2 } })
      expect(dom.pending()).toBe(1)
      dom.flush()
      expect(dom.selected()).toBe(1)
      expect(dom.fullSelection()).toBe(true)
      expect(dom.listeners()).toBe(0)
      expect(dom.observers()).toBe(0)
      dom.mount()
      app.setState({ camera: { x: 90, y: 50, zoom: 1.4 } })
      dom.flush()
      expect(dom.selected()).toBe(1)
    })
  })

  test.each(['draft', 'composition', 'focus', 'generation', 'project', 'session', 'selection', 'undo'] as const)('cancels permanently after %s changes, even if the old context returns', reason => {
    app.getState().addChildToSelection('child1')
    const initial = app.getState()
    withTitleSelectionDOM(dom => {
      if (reason === 'draft') app.setState({ editor: { ...initial.editor!, draft: 'Đã gõ' } })
      if (reason === 'composition') app.getState().setEditorComposing(initial.editor!.sessionId, true)
      if (reason === 'focus') app.setState({ focusRootId: 'child1' })
      if (reason === 'generation') app.setState({ generation: initial.generation + 1 })
      if (reason === 'project') app.setState({ doc: { ...initial.doc!, project_id: 'another-project' } })
      if (reason === 'session') app.setState({ editor: { ...initial.editor!, sessionId: 'another-session' } })
      if (reason === 'selection') app.setState({ selection: ['child2'] })
      if (reason === 'undo') app.getState().undo()
      app.setState({ editor: initial.editor, doc: initial.doc, generation: initial.generation, focusRootId: initial.focusRootId, selection: initial.selection })
      dom.mount()
      dom.flush()
      expect(dom.pending()).toBe(0)
      expect(dom.selected()).toBe(0)
      expect(dom.listeners()).toBe(0)
    })
  })

  test('explicit user cancellation invalidates queued selection and clears the overlay observer', () => {
    app.getState().addChildToSelection('child1')
    withTitleSelectionDOM(dom => {
      dom.mount()
      expect(dom.pending()).toBe(1)
      dom.overlay(true)
      app.setState({ camera: { x: 20, y: 0, zoom: 1 } })
      expect(dom.observers()).toBe(1)
      dom.cancel()
      dom.overlay(false)
      dom.flush()
      expect(dom.selected()).toBe(0)
      expect(dom.pending()).toBe(0)
      expect(dom.observers()).toBe(0)
      expect(dom.listeners()).toBe(0)
    })
  })

  test('ordinary title editing does not request select-all', () => {
    app.getState().startEdit('child1', 'title')
    withTitleSelectionDOM(dom => {
      dom.mount(); dom.flush()
      expect(dom.selected()).toBe(0)
      expect(dom.listeners()).toBe(0)
    })
  })

  test('retries when native focus becomes available without another store mutation', () => {
    app.getState().addChildToSelection('child1')
    withTitleSelectionDOM(dom => {
      dom.focusAvailable(false)
      dom.mount(); dom.flush()
      expect(dom.selected()).toBe(0)
      dom.focusAvailable(true)
      dom.flush()
      expect(dom.fullSelection()).toBe(true)
      expect(dom.selected()).toBe(1)
      expect(dom.pending()).toBe(0)
      expect(dom.listeners()).toBe(0)
    })
  })
})

describe('Marquee clipboard and new-node editing', () => {
  test('Focus exits only after a successful outside-node creation and captures the resulting focus context', () => {
    const st = app.getState(), root = st.doc!.central_topic_id
    st.focusBranch('child1')
    const revision = app.getState().doc!.document_revision
    const ids = app.getState().doc!.topics.map(t => t.id)
    app.getState().insertParentToSelection('child1')
    const created = app.getState()
    expect(created.focusRootId).toBeNull()
    expect(created.cameraBeforeFocus).toBeNull()
    expect(created.editor).toMatchObject({ selectAllOnStart: true, selectAllFocusRootId: null })
    expect(created.doc!.topics.find(t => t.id === 'child1')?.parent_id).toBe(created.editor!.nodeId)
    expect(created.doc!.topics.find(t => t.id === created.editor!.nodeId)?.parent_id).toBe(root)
    expect(ids.every(id => created.doc!.topics.some(t => t.id === id))).toBe(true)
    expect(created.doc!.document_revision).toBe(revision + 1)
    expect(created.past.length).toBe(1)
    created.cancelEdit(); created.undo()
    expect(app.getState().focusRootId).toBeNull()
    expect(app.getState().doc!.topics.find(t => t.id === 'child1')?.parent_id).toBe(root)
  })

  test('Focus stays for descendants and remains untouched when creation is rejected', () => {
    const st = app.getState()
    st.focusBranch('child1')
    app.getState().addChildToSelection('child1')
    expect(app.getState().focusRootId).toBe('child1')
    expect(app.getState().editor).toMatchObject({ selectAllOnStart: true, selectAllFocusRootId: 'child1' })
    app.getState().cancelEdit()
    const before = app.getState()
    const dispatch = before.dispatch
    app.setState({ dispatch: () => false })
    try {
      app.getState().addFloatingTopic()
      expect(app.getState().doc).toBe(before.doc)
      expect(app.getState().focusRootId).toBe('child1')
      expect(app.getState().camera).toBe(before.camera)
      expect(app.getState().selection).toEqual(before.selection)
      expect(app.getState().past).toBe(before.past)
    } finally { app.setState({ dispatch }) }
    app.getState().addFloatingTopic()
    expect(app.getState().focusRootId).toBeNull()
    expect(app.getState().editor?.selectAllFocusRootId).toBeNull()
  })
  test('copying selected parents and descendants replaces the old clipboard and pastes the whole forest atomically', () => {
    const doc = app.getState().doc!
    doc.topics.push(newTopic({ id: 'leaf1', parent_id: 'child1', text: 'Leaf 1' }))
    doc.topics.push(newTopic({ id: 'leaf2', parent_id: 'child2', text: 'Leaf 2' }))
    doc.crosslinks.push({ id: 'between', source: 'leaf1', target: 'leaf2', label: 'Between branches' })
    app.setState({ selection: ['child1'], crosslinkEditor: null })
    copySelection()
    app.getState().setSelection(['child2', 'leaf1', 'child1'])
    expect(buildCatalogItems().find(item => item.id === 'A12')?.disabled).toBe(false)
    copySelection()
    app.getState().setSelection([doc.central_topic_id])
    const revision = app.getState().doc!.document_revision
    const before = JSON.stringify(app.getState().doc)
    pasteFromClipboard()
    const pasted = app.getState().doc!
    expect(pasted.topics.length).toBe(9)
    expect(pasted.crosslinks.length).toBe(2)
    expect(pasted.document_revision).toBe(revision + 1)
    expect(app.getState().past.length).toBe(1)
    const added = pasted.topics.slice(5)
    expect(added.filter(t => t.parent_id === doc.central_topic_id).map(t => t.text)).toEqual(['Nhánh 1', 'Nhánh 2'])
    expect(added.find(t => t.text === 'Leaf 1')?.parent_id).toBe(added.find(t => t.text === 'Nhánh 1')?.id)
    expect(pasted.crosslinks[1].source).toBe(added.find(t => t.text === 'Leaf 1')?.id)
    expect(pasted.crosslinks[1].target).toBe(added.find(t => t.text === 'Leaf 2')?.id)
    app.getState().undo()
    const undone = app.getState().doc!
    expect({ ...undone, document_revision: revision, updated_at: doc.updated_at }).toEqual(JSON.parse(before))
    app.getState().redo()
    expect(app.getState().doc?.topics.length).toBe(9)
  })

  test('creating a child commits the prior draft and requests selection only for the new editor session', async () => {
    app.setState({ selection: ['child1'], crosslinkEditor: null })
    app.getState().startEdit('child1', 'title')
    app.getState().updateDraft('Keep this draft')
    app.getState().addChildToSelection()
    await new Promise(resolve => setTimeout(resolve, 45))
    const st = app.getState()
    expect(st.doc!.topics.find(t => t.id === 'child1')?.text).toBe('Keep this draft')
    expect(st.editor?.nodeId).not.toBe('child1')
    expect(st.editor).toMatchObject({ field: 'title', draft: 'Chủ đề mới', selectAllOnStart: true })
    st.cancelEdit()
    app.getState().startEdit('child1', 'title')
    expect(app.getState().editor?.selectAllOnStart).not.toBe(true)
  })

  test('shared images and crosslinks across collapsed branches are remapped once against a conflicting destination asset', () => {
    const source = app.getState().doc!
    const asset = { id: 'shared', mime: 'image/png', width: 1, height: 1, hash: 'source', data_url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' }
    source.assets.push(asset)
    source.topics[1].collapsed = true
    source.topics[1].image = { asset_id: asset.id, fit: 'contain', placement: 'below', width_fraction: 1 }
    source.topics[2].image = { ...source.topics[1].image }
    source.topics.push(newTopic({ id: 'hidden', parent_id: 'child1', text: 'Hidden child' }))
    source.crosslinks.push({ id: 'across', source: 'hidden', target: 'child2', label: 'Keep me' })
    source.crosslinks.push({ id: 'outside', source: 'child2', target: source.central_topic_id })
    const bytes = JSON.stringify(source)
    const clip = copyBranches(source, ['child2', 'hidden', 'child1'])!
    expect(clip.rootIds).toEqual(['child1', 'child2'])
    expect(clip.topics.length).toBe(3)
    expect(clip.assets.length).toBe(1)
    expect(clip.crosslinks?.map(c => c.id)).toEqual(['across'])
    const destination = newProjectDoc('Destination')
    destination.assets.push({ ...asset, hash: 'different', data_url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j6qEAAAAASUVORK5CYII=' })
    const before = JSON.stringify(destination)
    expect(applyCommand(destination, pasteBranch(destination, clip, destination.central_topic_id)).ok).toBe(true)
    const copied = destination.topics.slice(1)
    const imageId = copied.find(t => t.id !== 'child1' && t.image)?.image?.asset_id
    expect(imageId).not.toBe(asset.id)
    expect(copied.filter(t => t.image).map(t => t.image!.asset_id)).toEqual([imageId!, imageId!])
    expect(destination.assets.length).toBe(2)
    expect(destination.assets.find(a => a.id === imageId)?.data_url).toBe(asset.data_url)
    expect(copied.find(t => t.text === 'Nhánh 1')?.collapsed).toBe(true)
    expect(destination.crosslinks[0].source).toBe(copied.find(t => t.text === 'Hidden child')?.id)
    expect(destination.crosslinks[0].target).toBe(copied.find(t => t.text === 'Nhánh 2')?.id)
    expect(parseProjectJSON(JSON.stringify(destination)).doc.topics.length).toBe(4)
    expect(JSON.stringify(source)).toBe(bytes)
    expect(JSON.stringify(destination)).not.toBe(before)
  })

  test('manual paste translates all roots and bends with one delta, including roots resolved from automatic layout', () => {
    const source = app.getState().doc!
    source.crosslinks.push({ id: 'bend', source: 'child1', target: 'child2', waypoints: [{ x: 40, y: 70 }] })
    const positions = { child1: { x: 10, y: 20 }, child2: { x: 10, y: 160 } }
    const clip = copyBranches(source, ['child2', 'child1'], positions)!
    for (const kind of ['freeform', 'concept'] as const) {
      const destination = newProjectDoc('Manual')
      destination.layout.kind = kind
      expect(applyCommand(destination, pasteBranch(destination, clip, destination.central_topic_id, { x: 110, y: 220 })).ok).toBe(true)
      expect(destination.topics.slice(1).map(t => t.manual_position)).toEqual([{ x: 110, y: 220 }, { x: 110, y: 360 }])
      expect(destination.crosslinks[0].waypoints).toEqual([{ x: 140, y: 270 }])
      expect(() => pasteBranch(destination, { ...clip, rootPositions: undefined }, destination.central_topic_id)).toThrow(/tọa độ/)
    }
    expect(source.topics.every(t => t.manual_position === null)).toBe(true)
  })

  test('invalid copy keeps the previous clipboard and invalid paste never changes document or history', () => {
    app.setState({ selection: ['child1'], crosslinkEditor: null })
    copySelection()
    const oldClip = (window as unknown as { __ommClipboard: unknown }).__ommClipboard
    app.getState().doc!.topics[2].image = { asset_id: 'missing', fit: 'contain', placement: 'below', width_fraction: 1 }
    app.getState().setSelection(['child1', 'child2'])
    copySelection()
    expect((window as unknown as { __ommClipboard: unknown }).__ommClipboard).toBe(oldClip)
    expect(app.getState().toasts.at(-1)?.detail).toContain('Clipboard chưa được thay đổi')
    const source = app.getState().doc!
    source.topics[2].image = null
    const clip = copyBranches(source, ['child1', 'child2'])!
    const before = JSON.stringify(source), past = app.getState().past, future = app.getState().future
    const invalid = [
      { ...clip, rootIds: [] },
      { ...clip, rootIds: ['child1', 'missing'] },
      { ...clip, topics: [...clip.topics, clip.topics[0]] },
      { ...clip, crosslinks: [{ id: 'bad', source: 'child1', target: 'missing' }] },
      { ...clip, topics: clip.topics.map(t => t.id === 'child2' ? { ...t, image: { asset_id: 'missing' } } : t) },
    ]
    for (const payload of invalid) {
      ;(window as unknown as { __ommClipboard: unknown }).__ommClipboard = payload
      pasteFromClipboard()
      expect(JSON.stringify(app.getState().doc)).toBe(before)
      expect(app.getState().past).toBe(past)
      expect(app.getState().future).toBe(future)
    }
    const command = pasteBranch(source, clip, source.central_topic_id)
    if (command.type !== 'composite') throw Error('Expected atomic forest')
    command.commands.push({ type: 'addCrosslink', crosslink: { id: 'invalid-last-command', source: 'missing', target: source.central_topic_id } })
    expect(app.getState().dispatch(command, 'Rejected forest')).toBe(false)
    expect(JSON.stringify(app.getState().doc)).toBe(before)
    expect(app.getState().past).toBe(past)
  })

  test('new nodes are not created when IME or a refused commit blocks the existing editor', () => {
    app.setState({ selection: ['child1'], crosslinkEditor: null })
    app.getState().startEdit('child1', 'title')
    const session = app.getState().editor!.sessionId
    app.getState().updateDraft('Đang nhập')
    app.getState().setEditorComposing(session, true)
    const before = app.getState().doc, past = app.getState().past
    app.getState().addChildToSelection()
    app.getState().addSiblingToSelection()
    app.getState().insertParentToSelection('child1')
    app.getState().addFloatingTopic({ x: 20, y: 40 })
    expect(app.getState().doc).toBe(before)
    expect(app.getState().past).toBe(past)
    expect(app.getState().editor?.sessionId).toBe(session)
    app.getState().setEditorComposing(session, false)
    const commit = app.getState().commitEdit
    app.setState({ commitEdit: () => false })
    try {
      app.getState().addChildToSelection('child2')
      app.getState().addSiblingToSelection(false, 'child2')
      expect(app.getState().doc).toBe(before)
      expect(app.getState().selection).toEqual(['child1'])
      expect(app.getState().editor?.draft).toBe('Đang nhập')
    } finally { app.setState({ commitEdit: commit }) }
  })

  test('copy resolves missing root positions without changing visible roots or the collapsed source', () => {
    const doc = app.getState().doc!
    doc.layout.kind = 'logic'
    doc.topics[1].collapsed = true
    doc.topics.push(newTopic({ id: 'hidden-root', parent_id: 'child1', text: 'Hidden root' }))
    const visible = buildScene(doc).layoutResult.pos.get('child2')!
    const raw = JSON.stringify(doc)
    app.setState({ selection: ['child2', 'hidden-root'], crosslinkEditor: null })
    copySelection()
    const clip = (window as unknown as { __ommClipboard: ReturnType<typeof copyBranches> }).__ommClipboard!
    expect(clip.rootIds).toEqual(['hidden-root', 'child2'])
    expect(clip.rootPositions?.child2).toEqual({ x: visible.x, y: visible.y })
    expect(Number.isFinite(clip.rootPositions?.['hidden-root'].x)).toBe(true)
    expect(JSON.stringify(app.getState().doc)).toBe(raw)
  })

  test('forest paste respects depth guards and conflict without changing history or stored bytes', () => {
    const doc = app.getState().doc!
    const clip = copyBranches(doc, ['child1', 'child2'])!
    let parent = doc.central_topic_id
    for (let level = 1; level <= 300; level++) {
      const id = 'deep-' + level
      doc.topics.push(newTopic({ id, parent_id: parent, text: id }))
      parent = id
    }
    app.setState({ selection: [parent], crosslinkEditor: null })
    const before = JSON.stringify(doc), history = app.getState().past
    ;(window as unknown as { __ommClipboard: unknown }).__ommClipboard = clip
    pasteFromClipboard()
    expect(JSON.stringify(app.getState().doc)).toBe(before)
    expect(app.getState().past).toBe(history)
    app.setState({ saveStatus: 'conflict', selection: [doc.central_topic_id] })
    pasteFromClipboard()
    expect(JSON.stringify(app.getState().doc)).toBe(before)
    expect(app.getState().past).toBe(history)
    expect(memory.get(K.project(doc.project_id))).toBe(app.getState().persistedRaw!)
  })

  test('single-root Cut and legacy clipboard keep their existing paste and Undo behavior', () => {
    const doc = app.getState().doc!
    const legacy = copyBranch(doc, 'child1')!
    expect(legacy.rootIds).toBeUndefined()
    expect(pasteBranch(doc, legacy, doc.central_topic_id).type).toBe('addSubtree')
    app.setState({ selection: ['child1'], crosslinkEditor: null })
    copySelection(true)
    expect(app.getState().doc!.topics.some(t => t.id === 'child1')).toBe(false)
    app.getState().setSelection([doc.central_topic_id])
    pasteFromClipboard()
    expect(app.getState().doc!.topics.filter(t => t.text === 'Nhánh 1').length).toBe(1)
    expect(app.getState().past.length).toBe(2)
    app.getState().undo()
    expect(app.getState().doc!.topics.some(t => t.text === 'Nhánh 1')).toBe(false)
    app.getState().undo()
    expect(app.getState().doc!.topics.find(t => t.id === 'child1')?.text).toBe('Nhánh 1')
  })

  test('parent and floating creation use the same new-title session while keeping hierarchy and coordinates', () => {
    app.setState({ selection: ['child1'], crosslinkEditor: null })
    app.getState().insertParentToSelection('child1')
    const parent = app.getState().editor!
    expect(parent.selectAllOnStart).toBe(true)
    expect(app.getState().doc!.topics.find(t => t.id === 'child1')?.parent_id).toBe(parent.nodeId)
    app.getState().updateDraft('New parent')
    app.getState().addFloatingTopic({ x: 90, y: 120 })
    const floating = app.getState().editor!
    expect(floating.selectAllOnStart).toBe(true)
    expect(floating.sessionId).not.toBe(parent.sessionId)
    expect(app.getState().doc!.topics.find(t => t.id === parent.nodeId)?.text).toBe('New parent')
    expect(app.getState().doc!.topics.find(t => t.id === floating.nodeId)).toMatchObject({ role: 'floating', parent_id: null, manual_position: { x: 90, y: 120 } })
    app.getState().cancelEdit()
    const count = app.getState().doc!.topics.length
    app.getState().undo()
    expect(app.getState().doc!.topics.length).toBe(count - 1)
    expect(app.getState().editor).toBeNull()
  })
})

describe('AG Batch A: data, import, commands, style & UTF-8 history', () => {
  test('AG-01 native open blocks collision across active, inactive, trash, equal-rev diff, and isolates retry by taskId', async () => {
    const active = app.getState().doc!
    const differentSameId = structuredClone(active)
    differentSameId.topics[1].text = 'Mutated'
    expect(await app.getState().openNativeDoc(differentSameId, { taskId: 't1' })).toBe(false)
    expect(app.getState().doc!.topics[1].text).toBe('Nhánh 1')

    // Equivalent content (even with different updated_at when ignored) succeeds without overwriting raw/revision
    const equivalent = structuredClone(active)
    equivalent.updated_at = '2099-01-01T00:00:00.000Z'
    expect(await app.getState().openNativeDoc(equivalent, { taskId: 't2', ignoreUpdatedAt: true })).toBe(true)
    expect(app.getState().doc!.document_revision).toBe(active.document_revision)

    // Trash collision is blocked
    const trashed = newProjectDoc('InTrash')
    trashed.topics.push(newTopic({ id: 'tr-c', parent_id: trashed.central_topic_id, text: 'Trash Child' }))
    pushTrash(trashed)
    const trashInspect = inspectNativeImportId(trashed)
    expect(trashInspect.kind).toBe('collision')
    expect(trashInspect.kind === 'collision' ? trashInspect.message : '').toMatch(/Thùng rác/i)
    expect(await app.getState().openNativeDoc(trashed, { taskId: 't3' })).toBe(false)

    // Retry bound strictly to taskId + exact candidate bytes: changing taskId fails as collision
    const incoming = newProjectDoc('FreshNative')
    failKey = K.registry
    expect(await app.getState().openNativeDoc(incoming, { taskId: 'retry-A' })).toBe(false)
    failKey = ''
    expect(await app.getState().openNativeDoc(incoming, { taskId: 'other-task' })).toBe(false)
    expect(await app.getState().openNativeDoc(incoming, { taskId: 'retry-A' })).toBe(true)
    expect(app.getState().doc!.project_id).toBe(incoming.project_id)
  })

  test('AG-02 / AG-08 / AG-09 / AG-10 / AG-12 / AG-14 command guards & integrity', () => {
    const doc = app.getState().doc!
    // AG-02: duplicateSelection ignores Central even via direct call or selection containing Central
    app.getState().setSelection([doc.central_topic_id])
    const revBefore = app.getState().doc!.document_revision
    app.getState().duplicateSelection()
    expect(app.getState().doc!.topics).toHaveLength(3)
    expect(app.getState().doc!.document_revision).toBe(revBefore)
    expect(app.getState().dispatch({ type: 'duplicateSubtree', id: doc.central_topic_id }, 'Dup Central')).toBe(false)
    expect(cmdBuilders.duplicateNodeOnly(doc, doc.central_topic_id)).toBeNull()

    // AG-10: addSibling before Central & reorderUpDown excluding Central
    expect(cmdBuilders.addSibling(doc, doc.central_topic_id, true)).toBeNull()
    expect(cmdBuilders.reorderUpDown(doc, doc.central_topic_id, -1)).toBeNull()

    // AG-09: addTopic into collapsed parent automatically uncollapses parent
    app.getState().dispatch({ type: 'setProps', id: 'child1', before: { collapsed: false }, after: { collapsed: true } }, 'Collapse')
    app.getState().dispatch({ type: 'addTopic', topic: newTopic({ id: 'grand1', parent_id: 'child1', text: 'Cháu' }), parentId: 'child1', index: null, focusEditor: false }, 'Add child')
    expect(app.getState().doc!.topics.find((t) => t.id === 'child1')!.collapsed).toBe(false)

    // AG-08 & AG-14: Freeform duplicateSubtree remaps internal crosslink & shifts manual_position +40,+40
    app.getState().dispatch({
      type: 'addCrosslink',
      crosslink: { id: 'cl1', source: 'child1', target: 'grand1', arrow_end: true, waypoints: [{ x: 100, y: 120 }] },
    }, 'Add internal link')
    app.getState().dispatch({ type: 'setLayout', before: doc.layout, after: { ...doc.layout, kind: 'freeform' } }, 'Freeform')
    const dupOnly = cmdBuilders.duplicateNodeOnly(app.getState().doc!, 'child1', { x: 200, y: 300 })!
    app.getState().dispatch(dupOnly, 'Dup node only')
    const onlyTopic = app.getState().doc!.topics.find((t) => t.id !== 'child1' && t.id !== 'child2' && t.id !== 'grand1' && t.id !== doc.central_topic_id)!
    expect(onlyTopic.manual_position).toEqual({ x: 240, y: 340 })

    const beforeIds = new Set(app.getState().doc!.topics.map((t) => t.id))
    app.getState().dispatch({
      type: 'duplicateSubtree',
      id: 'child1',
      resolvedPositions: { child1: { x: 200, y: 300 }, grand1: { x: 350, y: 300 } },
    }, 'Dup subtree')
    const latest = app.getState().doc!
    const clonedRoot = latest.topics.find((t) => !beforeIds.has(t.id) && t.text === 'Nhánh 1')!
    expect(clonedRoot.manual_position).toEqual({ x: 240, y: 340 })
    const clonedLink = latest.crosslinks.find((c) => c.id !== 'cl1')!
    expect(clonedLink.source).toBe(clonedRoot.id)
    expect(clonedLink.waypoints).toEqual([{ x: 140, y: 160 }])
  })

  test('AG-03 / AG-15 / AG-16 / AG-17 / AG-18 / AG-23 per-topic padding, UTF-8 byte cost, SHA-256 & nested branch inheritance', async () => {
    const doc = app.getState().doc!
    // AG-03: single command perTopic padding_world preserves 3 resolved sides on mixed selection
    app.getState().dispatch({
      type: 'setTextStyle',
      ids: ['child1'],
      before: {},
      after: { padding_world: [8, 14, 10, 14] },
    }, 'Pad 1')
    app.getState().dispatch({
      type: 'setTextStyle',
      ids: ['child2'],
      before: {},
      after: { padding_world: [12, 20, 14, 8] },
    }, 'Pad 2')
    const revBeforePad = app.getState().doc!.document_revision
    app.getState().dispatch({
      type: 'setTextStyle',
      ids: ['child1', 'child2'],
      before: {},
      after: {},
      perTopic: {
        child1: { padding_world: [16, 14, 10, 14] },
        child2: { padding_world: [16, 20, 14, 8] },
      },
    }, 'Edit padding top')
    expect(app.getState().doc!.document_revision).toBe(revBeforePad + 1)
    expect(app.getState().doc!.topics.find((t) => t.id === 'child1')!.style.text!.padding_world).toEqual([16, 14, 10, 14])
    expect(app.getState().doc!.topics.find((t) => t.id === 'child2')!.style.text!.padding_world).toEqual([16, 20, 14, 8])
    app.getState().undo()
    expect(app.getState().doc!.topics.find((t) => t.id === 'child1')!.style.text!.padding_world).toEqual([8, 14, 10, 14])

    // AG-16: UTF-8 byte cost vs UTF-16 code units across ASCII, Vietnamese, Emoji
    const enc = new TextEncoder()
    const ascii = 'HelloWorld'.repeat(100)
    const viet = 'Tiếng Việt có dấu'.repeat(60)
    const emoji = '🧠💡🚀'.repeat(80)
    expect(enc.encode(ascii).byteLength).toBe(ascii.length)
    expect(enc.encode(viet).byteLength).toBeGreaterThan(viet.length)
    expect(enc.encode(emoji).byteLength).toBeGreaterThan(emoji.length)
    app.getState().dispatch({ type: 'setText', id: 'child1', before: 'Nhánh 1', after: emoji }, 'Emoji text')
    const lastHistory = app.getState().past[app.getState().past.length - 1]
    expect(lastHistory.bytes).toBe(enc.encode(lastHistory.before).byteLength + enc.encode(lastHistory.after).byteLength)

    // AG-17: real SHA-256
    const sampleBytes = new TextEncoder().encode('OpenMindmap-PNG-bytes').buffer
    const digest = await sha256Hex(sampleBytes)
    expect(digest).toMatch(/^[0-9a-f]{64}$/)

    // AG-18: 31 unique icons with non-empty names
    expect(NODE_ICONS).toHaveLength(31)
    expect(new Set(NODE_ICONS.map((i) => i.id)).size).toBe(31)

    // AG-23: inner branch_style_override beats outer ancestor branch_style_override
    const nested = newProjectDoc('Nested')
    const b1 = newTopic({ id: 'b1', parent_id: nested.central_topic_id, text: 'B1', branch_style_override: { edge_color: '#DC2626', text_color: '#DC2626' } })
    const b2 = newTopic({ id: 'b2', parent_id: 'b1', text: 'B2', branch_style_override: { edge_color: '#16A34A', text_color: '#16A34A' } })
    const leaf = newTopic({ id: 'leaf', parent_id: 'b2', text: 'Leaf' })
    nested.topics.push(b1, b2, leaf)
    const resolvedLeaf = resolveStyle(nested, leaf)
    expect(resolvedLeaf.edge.color).toBe('#16A34A')
    expect(resolvedLeaf.text.color).toBe('#16A34A')
  })

  test('AG-04 / AG-05 / AG-06 importer strict validation (OPML DTD anywhere, JSON types & references)', () => {
    // AG-04: DTD past 2,000 chars rejected, comment with DOCTYPE allowed
    const padComment = '<!-- ' + 'x'.repeat(2500) + ' -->'
    expect(() => parseOPML(`<?xml version="1.0"?>${padComment}<!DOCTYPE opml><opml version="2.0"><body><outline text="A"/></body></opml>`)).toThrow(/DTD|ENTITY/i)
    const commentWithDtdExample = `<?xml version="1.0"?><!-- <!DOCTYPE example> --><opml version="2.0"><body><outline text="OK"><outline text="Child"/></outline></body></opml>`
    expect(parseOPML(commentWithDtdExample).roots[0].text).toBe('OK')

    // AG-05: non-string text rejected
    const base = newProjectDoc('BadType')
    const badText: any = structuredClone(base)
    badText.topics[0].text = 12345
    expect(() => parseProjectJSON(JSON.stringify(badText))).toThrow()

    // AG-06: broken parent, cycle, missing crosslink endpoint rejected without repair
    const missingParent: any = structuredClone(base)
    missingParent.topics.push(newTopic({ id: 'orphan', parent_id: 'nope', text: 'Orphan' }))
    expect(() => buildImportPreview('x.mindmap.json', JSON.stringify(missingParent))).toThrow()

    const badLink: any = structuredClone(base)
    badLink.topics.push(newTopic({ id: 'c1', parent_id: badLink.central_topic_id, text: 'C1' }))
    badLink.crosslinks.push({ id: 'l1', source: 'c1', target: 'missing-node' })
    expect(() => buildImportPreview('x.mindmap.json', JSON.stringify(badLink))).toThrow()
  })
})

describe('AG Batch C & D: layout, scene geometry & exports', () => {
  test('AG-24 / AG-25 / AG-26 / AG-37 / AG-38 no overlaps, balanced direction, gaps, org busY, timeline spacing', () => {
    const doc = newProjectDoc('Geom')
    for (let i = 0; i < 6; i++) {
      const p = newTopic({ id: `p${i}`, parent_id: doc.central_topic_id, order: i, text: `Nhánh dài cấp một số ${i} với tiêu đề rộng` })
      doc.topics.push(p)
      for (let j = 0; j < 2; j++) {
        doc.topics.push(newTopic({ id: `c${i}_${j}`, parent_id: p.id, order: j, text: `Con ${i}.${j}` }))
      }
    }
    const sizeOf = makeSizeOf(doc)

    // Tree, Organization, Fishbone, Radial: zero overlaps across all pairs
    for (const kind of ['tree', 'organization', 'fishbone', 'radial', 'logic', 'balanced'] as const) {
      const res = computeLayout(doc, sizeOf, { ...doc.layout, kind })
      const boxes = [...res.pos.entries()]
      let totalOverlap = 0
      for (let i = 0; i < boxes.length; i++) {
        for (let j = i + 1; j < boxes.length; j++) {
          totalOverlap += overlapBoxes(boxes[i][1], boxes[j][1])
        }
      }
      expect(totalOverlap).toBe(0)
    }

    // AG-25: balanced honors left vs right direction
    const balLeft = computeLayout(doc, sizeOf, { ...doc.layout, kind: 'balanced', direction: 'left' })
    const cLeft = balLeft.pos.get(doc.central_topic_id)!
    expect(balLeft.pos.get('p0')!.x + balLeft.pos.get('p0')!.w).toBeLessThan(cLeft.x)

    const balRight = computeLayout(doc, sizeOf, { ...doc.layout, kind: 'balanced', direction: 'right' })
    const cRight = balRight.pos.get(doc.central_topic_id)!
    expect(balRight.pos.get('p0')!.x).toBeGreaterThan(cRight.x + cRight.w)

    // AG-26: node_gap & level_gap move layout spacing strictly by delta
    const org1 = computeLayout(doc, sizeOf, { kind: 'organization', direction: 'both', node_gap: 20, level_gap: 40, branch_gap: 20, timeline_sort: 'manual' })
    const org2 = computeLayout(doc, sizeOf, { kind: 'organization', direction: 'both', node_gap: 60, level_gap: 90, branch_gap: 20, timeline_sort: 'manual' })
    const gap1 = org1.pos.get('c0_1')!.x - (org1.pos.get('c0_0')!.x + org1.pos.get('c0_0')!.w)
    const gap2 = org2.pos.get('c0_1')!.x - (org2.pos.get('c0_0')!.x + org2.pos.get('c0_0')!.w)
    expect(gap2 - gap1).toBeGreaterThanOrEqual(35)
    const lvl1 = org1.pos.get('c0_0')!.y - (org1.pos.get('p0')!.y + org1.pos.get('p0')!.h)
    const lvl2 = org2.pos.get('c0_0')!.y - (org2.pos.get('p0')!.y + org2.pos.get('p0')!.h)
    expect(lvl2 - lvl1).toBeCloseTo(50, 1)

    // AG-38: organization + elbow shares exact horizontal busY across siblings + center anchors
    const orgDoc = structuredClone(doc)
    orgDoc.layout.kind = 'organization'
    orgDoc.layout.routing = 'elbow'
    const orgScene = buildScene(orgDoc)
    const e0 = orgScene.edges.find((e) => e.to === 'p0')!
    const e1 = orgScene.edges.find((e) => e.to === 'p1')!
    const busY0 = Number(e0.d.split(' ')[5])
    const busY1 = Number(e1.d.split(' ')[5])
    expect(busY0).toBe(busY1)

    // AG-37: timeline equal spacing without quadratic accumulation
    const tlDoc = newProjectDoc('Timeline')
    for (let i = 0; i < 4; i++) tlDoc.topics.push(newTopic({ id: `m${i}`, parent_id: tlDoc.central_topic_id, order: i, text: `Mốc ${i}` }))
    const tlRes = computeLayout(tlDoc, makeSizeOf(tlDoc), { ...tlDoc.layout, kind: 'timeline', branch_gap: 36 })
    const d01 = tlRes.pos.get('m1')!.x - (tlRes.pos.get('m0')!.x + tlRes.pos.get('m0')!.w)
    const d12 = tlRes.pos.get('m2')!.x - (tlRes.pos.get('m1')!.x + tlRes.pos.get('m1')!.w)
    const d23 = tlRes.pos.get('m3')!.x - (tlRes.pos.get('m2')!.x + tlRes.pos.get('m2')!.w)
    expect(Math.abs(d01 - d12)).toBeLessThan(1)
    expect(Math.abs(d12 - d23)).toBeLessThan(1)
  })

  test('AG-27 / AG-35 / AG-36 / AG-39 / AG-42 / AG-43 / AG-44 / AG-49 / AG-50 / AG-52 scene & export fidelity', () => {
    const doc = newProjectDoc('SceneGeom')
    doc.theme_id = 'dark-map'
    doc.layout.kind = 'freeform'
    doc.layout.routing = 'elbow'
    doc.topics.push(
      newTopic({ id: 'n1', parent_id: doc.central_topic_id, manual_position: { x: 250, y: 120 }, text: 'Node có badges', notes: 'Ghi chú mẫu', url: 'https://example.com', checkbox: false }),
      newTopic({ id: 'n2', parent_id: doc.central_topic_id, manual_position: { x: 520, y: 260 }, text: 'Node Đích', checkbox: true }),
      newTopic({ id: 'mid', parent_id: doc.central_topic_id, manual_position: { x: 380, y: 190 }, text: 'Phần 29' }),
    )
    doc.crosslinks.push({ id: 'c1', source: 'n1', target: 'n2', label: 'Liên kết rất dài kiểm tránh Phần 29', arrow_end: true })
    doc.drawings.push(
      { id: 'd_front', kind: 'rect', points: [{ x: 0, y: 0 }, { x: 50, y: 50 }], color: '#000', fill: '#FEF08A', width_world: 2, opacity: 1, layer_order: 2 },
      { id: 'd_back', kind: 'rect', points: [{ x: 0, y: 0 }, { x: 50, y: 50 }], color: '#000', fill: '#E2E8F0', width_world: 2, opacity: 1, layer_order: -1 },
    )
    const scene = buildScene(doc)

    // AG-27: sorted ascending by layer_order (-1 before 2)
    expect(scene.drawings.map((d) => d.obj.id)).toEqual(['d_back', 'd_front'])

    // AG-36: freeform elbow has orthogonal L segments
    expect(scene.edges.find((e) => e.to === 'n1')!.d.split('L').length).toBeGreaterThanOrEqual(4)

    // AG-39: crosslink anchored on shape border (not box center) & label does not overlap mid node ("Phần 29")
    const cl = scene.crosslinks[0]
    const n1 = scene.byId.get('n1')!
    const nMid = scene.byId.get('mid')!
    const expectedBorder = shapeBorderAnchor(n1.box, n1.shape, n1.r, cl.ctrl)
    expect(Math.hypot(cl.p1.x - expectedBorder.x, cl.p1.y - expectedBorder.y)).toBeLessThan(0.1)
    expect(overlapBoxes(cl.labelBox!, nMid.box)).toBe(0)

    // AG-43 & AG-44: dark map theme resolves dark unchecked checkbox & dark crosslink label contrast
    expect(n1.checkbox!.uncheckedFill).toBe('#0F172A')
    expect(cl.labelBg).toBe('#1E293B')
    expect(cl.labelText).toBe('#F1F5F9')

    // AG-42: SVG contains recognizable link badge paths (<path> not empty <circle>) & bottom badge clearance
    const svg = sceneToSVG(scene, { background: 'canvas', padding: 16 })
    expect(svg).not.toContain('<circle cx="')
    expect(n1.textBounds.y + n1.textBounds.h).toBeLessThanOrEqual(n1.box.y + n1.box.h - 14)

    // AG-49: OPML branch export preserves root url
    const opmlBranch = exportOPML(doc, {
      format: 'opml', scope: 'branch', scopeRootId: 'n1', visibility: 'includeCollapsed',
      includeDrawings: true, excludedDrawingIds: [], background: 'canvas', autoFit: true,
      paddingPercent: 'auto', pngScale: 1, pdfPaper: 'content', pdfOrientation: 'landscape',
      pdfMode: 'onepage', fileName: 'branch',
    })
    expect(opmlBranch).toContain('url="https://example.com"')

    // AG-50: unified ceil((bounds + 2*pad)*scale) formula
    const est3 = estimatePNG(scene, 17, 3)
    const exact3 = pngDimensionsFromWorld(scene.bounds.w + 34, scene.bounds.h + 34, 3)
    expect(est3.w).toBe(exact3.w)
    expect(est3.h).toBe(exact3.h)
    expect(est3.exceedsLimit).toBe(false)

    // AG-52: PDF multipage plan returns safe cuts with zero overlap on protected nodes
    const pdfDoc = newProjectDoc('ManyPages')
    pdfDoc.layout.kind = 'freeform'
    for (let i = 0; i < 8; i++) {
      pdfDoc.topics.push(newTopic({ id: `k${i}`, parent_id: pdfDoc.central_topic_id, manual_position: { x: i * 320, y: (i % 2) * 260 }, text: `Node Trang ${i}` }))
    }
    const pdfScene = buildScene(pdfDoc)
    const plan = planPdfMultipage(pdfScene, { pdfPaper: 'a4', pdfOrientation: 'portrait', pngScale: 2 }, 20)
    expect(plan.ok).toBe(true)
    expect(plan.pageCount).toBeGreaterThan(1)
    for (const cut of plan.xSlices.slice(0, -1).map((s) => s.to)) {
      const worldX = plan.vb.x + cut / plan.scale
      for (const n of pdfScene.nodes) {
        expect(worldX <= n.box.x || worldX >= n.box.x + n.box.w).toBe(true)
      }
    }

    // Oversized single node > A4 portrait width returns ok=false instead of cutting through node text
    const hugeDoc = newProjectDoc('Huge')
    hugeDoc.layout.kind = 'freeform'
    hugeDoc.topics[0].text = 'NodeSiêuRộng'
    hugeDoc.topics[0].style.box_style = { size_mode: 'fixed', width_world: 1180, height_world: 90 }
    const hugeScene = buildScene(hugeDoc)
    const badPlan = planPdfMultipage(hugeScene, { pdfPaper: 'a4', pdfOrientation: 'portrait', pngScale: 2 }, 20)
    expect(badPlan.ok).toBe(false)
    expect(badPlan.error).toContain('Một trang')

    // AG-35: 64px Fixed box keeps emoji grapheme intact when wrapping
    const baseTextStyle = resolveStyle(hugeDoc, hugeDoc.topics[0]).text
    const wrap64 = layoutTextBlock('Quản lý dự án 🧠💡 thông minh', { ...baseTextStyle, wrap: true, wrapWidth: 48 }, 48)
    expect(wrap64.lines.map((l) => l.text).join('')).toContain('🧠')
    expect(wrap64.lines.map((l) => l.text).join('')).toContain('💡')
  })
})

test('H6 Markdown and OPML retain notes and respect root visibility', async () => {
  const { exportMarkdown, exportOPML } = await import('../lib/io/exporters')
  const { parseMarkdown, parseOPML, outlineToTopics } = await import('../lib/io/importers')
  const doc = newProjectDoc('Dự án')
  doc.topics[0].text = 'Gốc'
  doc.topics[0].collapsed = true
  doc.topics[0].notes = 'Dòng 1\n<!-- mindmap-note:end -->\nDòng 2'
  doc.topics[0].url = 'https://example.com/t?a=1&b=2'
  doc.topics.push(newTopic({ id: 'child-visible', text: 'Nhánh ẩn', parent_id: doc.central_topic_id }))
  const options = { scope: 'entire', visibility: 'visibleOnly' } as Parameters<typeof exportMarkdown>[1]
  const md = parseMarkdown(exportMarkdown(doc, options)).roots
  expect(md[0].notes).toBe(doc.topics[0].notes)
  expect(md[0].children).toHaveLength(0)
  expect(parseMarkdown('## A\n## B').roots.map(t => t.text)).toEqual(['A', 'B'])
  const opml = outlineToTopics(parseOPML(exportOPML(doc, options)).roots).topics
  expect(opml[0].notes).toBe(doc.topics[0].notes)
  expect(opml[0].url).toBe(doc.topics[0].url)
  expect(opml).toHaveLength(1)
})

test('H15 import rejects invalid identity and excessive depth before preview', () => {
  const doc = newProjectDoc('Test')
  expect(() => parseProjectJSON(JSON.stringify({ ...doc, project_id: '' }))).toThrow(/ID dự án/)
  doc.topics[0].branch_color_seed = -1
  expect(() => parseProjectJSON(JSON.stringify(doc))).toThrow(/Màu nhánh/)
  doc.topics[0].branch_color_seed = 256
  expect(() => parseProjectJSON(JSON.stringify(doc))).toThrow(/Màu nhánh/)
  doc.topics[0].branch_color_seed = null
  expect(() => parseProjectJSON(JSON.stringify({ ...doc, layout: { ...doc.layout, direction: 'unknown' } }))).toThrow(/Hướng bố cục/)
  const content = Array.from({ length: 310 }, (_, i) => '\t'.repeat(i) + 'Node ' + i).join('\n')
  expect(() => buildImportPreview('deep.txt', content)).toThrow(/độ sâu/)
})

test('Pasting a Freeform branch remaps its endpoints and translates its bend with the branch', () => {
  const doc = newProjectDoc('Clipboard')
  doc.layout.kind = 'freeform'
  doc.topics.push(newTopic({ id: 'branch', parent_id: doc.central_topic_id, manual_position: { x: 10, y: 20 } }))
  doc.topics.push(newTopic({ id: 'leaf', parent_id: 'branch', manual_position: { x: 50, y: 60 } }))
  doc.crosslinks.push({ id: 'bend', source: 'branch', target: 'leaf', waypoints: [{ x: 30, y: 40 }] })
  const command = pasteBranch(doc, copyBranch(doc, 'branch')!, doc.central_topic_id, { x: 110, y: 220 })
  if (command.type !== 'addSubtree') throw new Error('Expected a subtree paste')
  const [branch, leaf] = command.topics
  expect(branch.id).not.toBe('branch')
  expect(leaf.parent_id).toBe(branch.id)
  expect(leaf.manual_position).toEqual({ x: 150, y: 260 })
  expect(command.crosslinks?.[0]).toMatchObject({ source: branch.id, target: leaf.id, waypoints: [{ x: 130, y: 240 }] })
  expect(doc.crosslinks[0].waypoints).toEqual([{ x: 30, y: 40 }])
})

test('M2 and M9.4 use unique deletable IDs and validate the resulting parent graph', async () => {
  const { applyCommand, deletionIds } = await import('../lib/core/commands')
  const doc = newProjectDoc('Test')
  const root = doc.central_topic_id
  doc.topics.push(
    newTopic({ id: 'a', text: 'A', parent_id: root, order: 0 }),
    newTopic({ id: 'b', text: 'B', parent_id: root, order: 0 }),
    newTopic({ id: 'leaf', text: 'C', parent_id: 'a' }),
  )
  expect([...deletionIds(doc, [root, 'a', 'leaf'])]).toEqual(['a', 'leaf'])
  const before = JSON.stringify(doc)
  expect(applyCommand(doc, { type: 'reparent', items: [
    { id: 'a', oldParentId: root, oldOrder: 0, newParentId: 'b', newOrder: 0 },
    { id: 'b', oldParentId: root, oldOrder: 0, newParentId: 'a', newOrder: 0 },
  ] }).ok).toBe(false)
  expect(JSON.stringify(doc)).toBe(before)
  const reorder = cmdBuilders.reorderUpDown(doc, 'b', -1)!
  expect(applyCommand(doc, reorder).ok).toBe(true)
  expect(doc.topics.find(t => t.id === 'b')?.order).toBe(0)
  expect(cmdBuilders.attachFloating(doc, root, 'a')).toBeNull()
})

test('R7 automatic layout paste retains points and remaps both internal endpoints', () => {
  const doc = newProjectDoc('Clipboard')
  doc.topics.push(newTopic({ id: 'branch', text: 'Branch', parent_id: doc.central_topic_id }))
  doc.topics.push(newTopic({ id: 'leaf', text: 'Leaf', parent_id: 'branch' }))
  doc.crosslinks.push({ id: 'bend', source: 'branch', target: 'leaf', waypoints: [{ x: 100, y: 120 }] })
  const command = pasteBranch(doc, copyBranch(doc, 'branch')!, doc.central_topic_id)
  if (command.type !== 'addSubtree') throw new Error('Expected a subtree paste')
  expect(command.crosslinks?.[0]).toMatchObject({
    source: command.topics[0].id, target: command.topics[1].id, waypoints: [{ x: 100, y: 120 }],
  })
  expect(command.crosslinks?.[0].waypoints).not.toBe(doc.crosslinks[0].waypoints)
})

test('R8 V3 schema and Project JSON both accept zero branch gap', async () => {
  const { default: schema } = await import('../docs/project-format-v3.schema.json')
  const { exportJSON } = await import('../lib/io/exporters')
  const { defaultLayout } = await import('../lib/core/types')
  expect(schema.$defs.layout.properties.branch_gap.minimum).toBe(0)
  for (const kind of ['balanced', 'fishbone'] as const) {
    const doc = newProjectDoc(kind)
    doc.layout = defaultLayout(kind)
    for (const gap of [0, 8, doc.layout.branch_gap]) {
      doc.layout.branch_gap = gap
      const raw = exportJSON(doc, { scope: 'entire' } as Parameters<typeof exportJSON>[1])
      expect(parseProjectJSON(raw).doc.layout.branch_gap).toBe(gap)
    }
  }
})

// Regression coverage for the 13 independently verified Antigravity findings.
import { effectiveSaveStatus, hasUnsaved } from '../lib/store'
import { prepareOPML, exportMarkdown, exportSVG, analyzeExport, exportPDF, MAX_PDF_PAGES, type ExportOptions } from '../lib/io/exporters'
import { parseMarkdown } from '../lib/io/importers'
import { buildMenuStateSnapshot } from '../lib/core/menuCatalog'
import { mountNativeBridge } from '../lib/native/bridge'
const verifiedOptions: ExportOptions = {
  format: 'svg', scope: 'entire', visibility: 'includeCollapsed', includeDrawings: true,
  excludedDrawingIds: [], background: 'white', autoFit: true, paddingPercent: 'auto',
  pngScale: 2, pdfPaper: 'a4', pdfOrientation: 'portrait', pdfMode: 'multipage', fileName: 'fixture',
}

test.each(['title', 'notes'] as const)('AG13-1 manual Save applies %s once and preserves linked data', async field => {
  const source = app.getState().doc!
  source.crosslinks.push({ id: 'linked', source: 'child1', target: 'child2', label: 'original', arrow_end: true })
  source.topics[2].notes = 'Other note'
  const other = structuredClone(source.topics[2])
  const links = structuredClone(source.crosslinks)
  app.getState().startEdit('child1', field)
  app.getState().updateDraft('Nội dung vừa nhập')
  expect(effectiveSaveStatus(app.getState())).toBe('dirty')
  expect(buildMenuStateSnapshot('test', app.getState()).saveStatus).toBe('dirty')
  const result = await app.getState().saveNow()
  expect(result).toMatchObject({ kind: 'saved', stillDirty: false })
  const now = app.getState()
  expect(now.editor).toBeNull()
  expect(now.doc!.topics[1][field === 'title' ? 'text' : 'notes']).toBe('Nội dung vừa nhập')
  expect(JSON.parse(memory.get(K.project(source.project_id))!).topics[1][field === 'title' ? 'text' : 'notes']).toBe('Nội dung vừa nhập')
  expect(now.doc!.topics[2]).toEqual(other)
  expect(now.doc!.crosslinks).toEqual(links)
  expect(now.past).toHaveLength(1)
  expect(hasUnsaved(now)).toBe(false)
  await now.saveNow()
  expect(app.getState().past).toHaveLength(1)
  app.getState().undo()
  expect(app.getState().doc!.topics[1][field === 'title' ? 'text' : 'notes']).toBe(source.topics[1][field === 'title' ? 'text' : 'notes'])
  app.getState().redo()
  expect(app.getState().doc!.topics[1][field === 'title' ? 'text' : 'notes']).toBe('Nội dung vừa nhập')
})

test('AG13-1 autosave keeps an active draft; composition is dirty even before text changes', async () => {
  app.getState().startEdit('child1', 'notes')
  const session = app.getState().editor!.sessionId
  app.getState().setEditorComposing(session, true)
  expect(hasUnsaved(app.getState())).toBe(true)
  expect((await app.getState().saveNow()).kind).toBe('cancelled')
  expect(app.getState().editor?.sessionId).toBe(session)
  app.getState().setEditorComposing(session, false)
  app.getState().updateDraft('Pending note')
  expect(await app.getState().saveNow(true)).toMatchObject({ kind: 'saved', stillDirty: true })
  expect(app.getState().doc!.topics[1].notes).toBeNull()
  expect(app.getState().editor?.draft).toBe('Pending note')
  for (const status of ['saving', 'error', 'conflict'] as const) {
    app.setState({ saveStatus: status })
    expect(effectiveSaveStatus(app.getState())).toBe(status)
  }
})

test.each(['payload', 'metadata'] as const)('AG13-1 %s write failure retains committed RAM and retries without extra history', async stage => {
  const id = app.getState().doc!.project_id
  app.getState().startEdit('child1', 'title'); app.getState().updateDraft('Retry title')
  failKey = stage === 'payload' ? K.project(id) : K.registry
  expect((await app.getState().saveNow()).kind).toBe('error')
  expect(app.getState().doc!.topics[1].text).toBe('Retry title')
  expect(app.getState().saveStatus).toBe('error')
  if (stage === 'metadata') expect(app.getState().persistedRaw).toBe(memory.get(K.project(id))!)
  failKey = ''
  expect(await app.getState().saveNow()).toMatchObject({ kind: 'saved', stillDirty: false })
  expect(app.getState().past).toHaveLength(1)
})

test('AG13-1 an in-flight save does not consume a newer editor session', async () => {
  let release!: () => void
  lockTail = new Promise<void>(resolve => { release = resolve })
  app.getState().startEdit('child1', 'title'); app.getState().updateDraft('Snapshot')
  const saving = app.getState().saveNow()
  app.getState().startEdit('child2', 'notes'); app.getState().updateDraft('Later draft')
  const session = app.getState().editor!.sessionId
  release()
  expect(await saving).toMatchObject({ kind: 'saved', stillDirty: true })
  expect(app.getState().editor?.sessionId).toBe(session)
  expect(app.getState().editor?.draft).toBe('Later draft')
  expect(app.getState().doc!.topics[2].notes).toBeNull()
  expect(effectiveSaveStatus(app.getState())).toBe('dirty')
})

test('AG13-1 a queued second manual save commits once, serializes new content, and a stale save cannot update a new project', async () => {
  let release!: () => void
  lockTail = new Promise<void>(resolve => { release = resolve })
  app.getState().startEdit('child1', 'title'); app.getState().updateDraft('First')
  const first = app.getState().saveNow()
  app.getState().startEdit('child2', 'notes'); app.getState().updateDraft('Second')
  const second = app.getState().saveNow()
  release(); await first
  expect(await second).toMatchObject({ kind: 'saved', stillDirty: false })
  expect(app.getState().past).toHaveLength(2)
  const id = app.getState().doc!.project_id
  expect(JSON.parse(memory.get(K.project(id))!).topics[2].notes).toBe('Second')
  lockTail = new Promise<void>(resolve => { release = resolve })
  app.getState().startEdit('child1', 'title'); app.getState().updateDraft('Old project')
  const stale = app.getState().saveNow()
  const next = newProjectDoc('New project')
  app.setState({ doc: next, generation: app.getState().generation + 1, persistedRaw: null, saveStatus: 'clean' })
  release(); expect((await stale).kind).toBe('cancelled')
  expect(app.getState().doc).toBe(next)
  expect(app.getState().saveStatus).toBe('clean')
  expect(app.getState().persistedRaw).toBeNull()
})

test('AG13-2 OPML strips invalid XML characters only from serialized fields and keeps empty-title subtrees', () => {
  const doc = app.getState().doc!
  doc.name = '\u0000Name'
  doc.topics[1].text = '\u000b\ud800'
  doc.topics[1].notes = 'Việt 😀\t\r\n\u000c\ufffe\uffff'
  doc.topics[1].checkbox = false
  doc.topics.push(newTopic({ id: 'nested', parent_id: 'child1', text: 'Keep subtree' }))
  const before = JSON.stringify(doc)
  const prepared = prepareOPML(doc, verifiedOptions)
  expect(prepared.removedCharacters).toBe(6)
  expect(prepared.affectedFields).toBe(3)
  expect(prepared.emptyTitles).toBe(1)
  expect(prepared.xml).toContain('text=""')
  expect(prepared.xml).toContain('Việt 😀&#9;&#13;&#10;')
  expect(exportOPML(doc, verifiedOptions)).toBe(prepared.xml)
  const parsed = parseOPML(prepared.xml).roots
  expect(parsed[0].children[0].text).toBe('')
  expect(parsed[0].children[0].children[0].text).toBe('Keep subtree')
  expect(parsed[0].children[0].checked).toBe(false)
  expect(JSON.stringify(doc)).toBe(before)
  const branch = prepareOPML(doc, { ...verifiedOptions, scope: 'branch', scopeRootId: 'child2' })
  expect(branch.removedCharacters).toBe(1) // head title remains in scoped output
  doc.topics[1].collapsed = true
  doc.topics[3].notes = '\u0000hidden'
  const visible = prepareOPML(doc, { ...verifiedOptions, visibility: 'visibleOnly' })
  expect(visible.xml).not.toContain('Keep subtree')
  expect(visible.removedCharacters).toBe(6)
})

test('AG13-3 PDF accepts 64 pages, rejects 65 and extreme bounds before rasterization', async () => {
  const scene = buildScene(app.getState().doc!)
  scene.nodes = []; scene.crosslinks = []
  scene.bounds = { x: 0, y: 0, w: 793 * 8, h: 1122 * 8 }
  expect(MAX_PDF_PAGES).toBe(64)
  expect(planPdfMultipage(scene, verifiedOptions, 0)).toMatchObject({ ok: true, pageCount: 64 })
  scene.bounds = { x: 0, y: 0, w: 793 * 65, h: 100 }
  expect(planPdfMultipage(scene, verifiedOptions, 0).ok).toBe(false)
  await expect(exportPDF(scene, verifiedOptions, 0)).rejects.toThrow('64')
  for (const width of [1e300, Infinity, NaN, -1, 0]) {
    scene.bounds.w = width
    expect(planPdfMultipage(scene, verifiedOptions, 0).ok).toBe(false)
  }
  scene.bounds = { x: 0, y: 0, w: 200, h: 100 }
  for (const pdfPaper of ['a4', 'a3'] as const) for (const pdfOrientation of ['portrait', 'landscape'] as const) {
    expect(planPdfMultipage(scene, { ...verifiedOptions, pdfPaper, pdfOrientation }, 10)).toMatchObject({ ok: true, pageCount: 1 })
  }
})

test('AG13-4 numbering obeys inheritance, explicit none and local-only overrides', () => {
  const doc = app.getState().doc!
  const root = doc.topics[0], child = doc.topics[1]
  doc.topics.push(newTopic({ id: 'grand', parent_id: child.id, text: 'Grand' }))
  for (const inherited of [false, true]) {
    root.numbering = { format: 'decimal', apply_to_subtree: inherited }
    for (const own of [null, ...(['none', 'alpha', 'dotted', 'decimal'] as const).flatMap(format => [false, true].map(apply_to_subtree => ({ format, apply_to_subtree })))]) {
      child.numbering = own
      const before = JSON.stringify(doc)
      const scene = buildScene(doc, { includeCollapsed: true })
      const number = (id: string) => scene.byId.get(id)?.numbering?.text ?? null
      const current = own ? own.format : inherited ? 'decimal' : 'none'
      const descendant = own?.apply_to_subtree ? current : inherited ? 'decimal' : 'none'
      expect(number(root.id)).toBeNull()
      expect(number(child.id) !== null).toBe(current !== 'none')
      expect(number('grand') !== null).toBe(descendant !== 'none')
      if (current === 'alpha') expect(number(child.id)).toContain('A')
      const svg = sceneToSVG(scene, { background: 'white', padding: 0 })
      if (current === 'alpha') expect(svg).toContain('A.')
      expect(JSON.stringify(doc)).toBe(before)
    }
  }
  doc.topics.push(newTopic({ id: 'float', role: 'floating', parent_id: null, text: 'Float', numbering: { format: 'alpha', apply_to_subtree: false } }), newTopic({ id: 'fchild', parent_id: 'float', text: 'F child' }))
  expect(buildScene(doc).byId.get('float')?.numbering).toBeUndefined()
  expect(buildScene(doc).byId.get('fchild')?.numbering).toBeUndefined()
})

test('AG13-5 Markdown notes stay exact across three roundtrips, including blank whitespace and legacy markers', () => {
  const doc = app.getState().doc!
  const samples = ['Line 1\n  Indented\n\nLine 3', '\n\n  code\n\tcode\n   \n\n', '  all indented\n    more', 'A\r\nB\rC', '<!-- mindmap-note:end -->', '   ', '\t\n\t']
  for (const original of samples) {
    doc.topics[0].notes = original; doc.topics[1].notes = original
    for (let i = 0; i < 3; i++) {
      const parsed = parseMarkdown(exportMarkdown(doc, verifiedOptions)).roots
      expect(parsed[0].notes).toBe(original)
      expect(parsed[0].children[0].notes).toBe(original)
      doc.topics[0].notes = parsed[0].notes; doc.topics[1].notes = parsed[0].children[0].notes
    }
  }
  expect(parseMarkdown('# Root\n- Child\n  <!-- mindmap-note:start topic-path="0.0" -->\n  Old note\n  <!-- mindmap-note:end -->\n').roots[0].children[0].notes).toBe('Old note')
})

test('AG13-6/10 export options keep canonical bounds; exclusion is reversible and leaves all linked source data unchanged', () => {
  const doc = app.getState().doc!
  doc.drawings.push({ id: 'far', kind: 'pen', points: [{ x: 20000, y: 20000 }, { x: 20100, y: 20100 }], color: '#ff0000', width_world: 2, opacity: 1, layer_order: 0 })
  const before = JSON.stringify(doc)
  const all = analyzeExport(doc, verifiedOptions)
  const off = analyzeExport(doc, { ...verifiedOptions, autoFit: false })
  expect(exportSVG(all.scene, verifiedOptions, all.padding)).toBe(exportSVG(off.scene, verifiedOptions, off.padding))
  expect(planPdfMultipage(all.scene, verifiedOptions, all.padding).ok).toBe(false)
  const excluded = analyzeExport(doc, { ...verifiedOptions, excludedDrawingIds: ['far', 'far'] })
  expect(excluded.scene.bounds.w).toBeLessThan(all.scene.bounds.w)
  expect(excluded.outliers.some(o => o.id === 'far')).toBe(true)
  expect(planPdfMultipage(excluded.scene, verifiedOptions, excluded.padding).ok).toBe(true)
  expect(analyzeExport(doc, verifiedOptions).scene.bounds).toEqual(all.scene.bounds)
  expect(JSON.stringify(doc)).toBe(before)
})

// P1: completed notes IME must remain recoverable without one more keystroke.
import { collectRecoveryCandidates, auxiliaryKeyForWrite, type DraftJournalRecord } from '../lib/storage/projects'
import { withStorageWrite } from '../lib/storage/persistence'
import { cancelNativeClose, commitAndFlushNativeClose, discardAndPrepareNativeClose, finalizeNativeCleanClose, hasUnsaved, effectiveSaveStatus, inspectNativeCloseState, type NotesCompositionTarget } from '../lib/store'

function beginNotesIME(): NotesCompositionTarget {
  app.getState().startEdit('child1', 'notes')
  const st = app.getState(), editor = st.editor!
  st.setEditorComposing(editor.sessionId, true)
  return { projectId: st.doc!.project_id, generation: st.generation, sessionId: editor.sessionId, nodeId: editor.nodeId }
}
function notesJournalKey(id: string): string {
  const epoch = JSON.parse(memory.get(K.registry) ?? '[]').find((row: { id: string }) => row.id === id)?.storageEpoch
  const doc = JSON.parse(memory.get(K.project(id))!)
  return auxiliaryKeyForWrite('journal', doc, epoch) ?? K.journal(id)
}
async function waitNotesJournal(text: string, key = notesJournalKey(app.getState().doc!.project_id)): Promise<DraftJournalRecord> {
  const deadline = Date.now() + 1800
  while (Date.now() < deadline) {
    const raw = memory.get(key)
    if (raw && JSON.parse(raw).draft_text === text) {
      await withStorageWrite(() => {})
      return JSON.parse(memory.get(key)!)
    }
    await Bun.sleep(25)
  }
  throw new Error(`Journal did not reach ${JSON.stringify(text)}; actual=${memory.get(key)}`)
}
async function linkedNotesFixture() {
  const doc = app.getState().doc!
  const image = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg=='
  doc.assets.push({ id: 'ime-image', mime: 'image/png', width: 1, height: 1, hash: 'ime-image-hash', data_url: image })
  doc.topics[1].image = { asset_id: 'ime-image', fit: 'contain', placement: 'above' }
  doc.topics[1].checkbox = false
  doc.topics[1].style.text = { italic: true }
  doc.topics.push(newTopic({ id: 'ime-leaf', parent_id: 'child1', text: 'Linked leaf' }))
  doc.crosslinks.push({ id: 'ime-link', source: 'ime-leaf', target: 'child2', label: 'Keep link', arrow_end: true })
  const raw = JSON.stringify(doc)
  memory.set(K.project(doc.project_id), raw)
  app.setState({ persistedRaw: raw, savedHash: simpleHash(raw) })
  app.setState({ doc: null, persistedRaw: null, saveStatus: 'none' })
  expect(await app.getState().openProject(doc.project_id)).toBe(true)
  return structuredClone(app.getState().doc!)
}
const finalIMENote = '**Ghi chú tiếng Việt**\n\n  Thụt lề\n- [x] hoàn tất 😀'

test.each(['leave', 'native'] as const)('P2 reverted notes reconcile the owned journal after cancelling %s', async route => {
  const source = await linkedNotesFixture(), raw = memory.get(K.project(source.project_id))!
  app.getState().startEdit('child1', 'notes')
  app.getState().updateDraft('Old intermediate note'); await waitNotesJournal('Old intermediate note')
  const target = beginNotesIME()
  let moving: Promise<boolean> | undefined
  if (route === 'leave') moving = app.getState().createProject('Do not leave')
  else expect(inspectNativeCloseState('p2-cancel').decision).toBe('confirm-dirty')
  expect(app.getState().finishNotesComposition(target, '')).toBe(true)
  if (route === 'leave') { await app.getState().chooseLeave('cancel'); expect(await moving).toBe(false) }
  else cancelNativeClose('p2-cancel')
  await withStorageWrite(() => {}); await Bun.sleep(10)
  expect(memory.get(notesJournalKey(source.project_id))).toBeUndefined()
  expect(collectRecoveryCandidates().filter(c => c.kind === 'draft')).toHaveLength(0)
  expect(hasUnsaved(app.getState())).toBe(false)
  expect(app.getState().doc).toEqual(source)
  expect(memory.get(K.project(source.project_id))).toBe(raw)
  expect(app.getState().past).toHaveLength(0)
  if (route === 'native') {
    expect(inspectNativeCloseState('p2-clean').decision).toBe('allow-clean')
    expect((await finalizeNativeCleanClose('p2-clean')).ok).toBe(true)
  }
})

async function prepareRevertedNotes(unsaved = false) {
  const source = await linkedNotesFixture()
  if (unsaved) expect(app.getState().dispatch({ type: 'setProps', id: 'child1', before: { notes: null }, after: { notes: 'Unsaved base' } }, 'Existing edit')).toBe(true)
  app.getState().startEdit('child1', 'notes')
  const base = app.getState().editor!.baseText
  app.getState().updateDraft('Old intermediate note'); await waitNotesJournal('Old intermediate note')
  const key = notesJournalKey(source.project_id), journal = memory.get(key)!
  const target = beginNotesIME()
  return { source, base, key, journal, target, finish: () => app.getState().finishNotesComposition(target, base) }
}

test('P2 transition failure resumes a reverted notes reconciliation without another input', async () => {
  const f = await prepareRevertedNotes()
  const moving = app.getState().openProject('does-not-exist')
  let release!: () => void
  lockTail = new Promise<void>(resolve => { release = resolve })
  const choice = app.getState().chooseLeave('discard')
  f.finish()
  expect(memory.get(f.key)).toBe(f.journal)
  release(); await choice; expect(await moving).toBe(false)
  await withStorageWrite(() => {}); await Bun.sleep(10)
  expect(memory.get(f.key)).toBeUndefined()
  expect(hasUnsaved(app.getState())).toBe(false)
})

test.each(['commit', 'cancel', 'new-editor'] as const)('P2 pending reconciliation survives %s without false clean', async mode => {
  const f = await prepareRevertedNotes()
  let release!: () => void
  lockTail = new Promise<void>(resolve => { release = resolve })
  try {
    f.finish()
    if (mode === 'cancel') app.getState().cancelEdit()
    else expect(app.getState().commitEdit()).toBe(true)
    expect(app.getState().editor).toBeNull()
    expect(effectiveSaveStatus(app.getState())).toBe('dirty')
    expect(inspectNativeCloseState('p2-pending-close').decision).toBe('confirm-dirty')
    cancelNativeClose('p2-pending-close')
    if (mode === 'new-editor') {
      app.getState().startEdit('child2', 'notes'); app.getState().updateDraft('New session note')
      const next = { ...JSON.parse(f.journal), editor_session_id: app.getState().editor!.sessionId, node_id: 'child2', draft_text: 'New session note' }
      memory.set(f.key, JSON.stringify(next))
    }
    release(); await withStorageWrite(() => {}); await Bun.sleep(10)
    if (mode === 'new-editor') {
      expect(JSON.parse(memory.get(f.key)!).draft_text).toBe('New session note')
      expect(app.getState().editor?.draft).toBe('New session note')
    } else {
      expect(memory.get(f.key)).toBeUndefined(); expect(hasUnsaved(app.getState())).toBe(false)
    }
  } finally { release() }
})

test.each(['input', 'composition', 'generation', 'project', 'epoch'] as const)('P2 late reconciliation cannot erase data after %s changes', async mode => {
  const f = await prepareRevertedNotes()
  let release!: () => void
  lockTail = new Promise<void>(resolve => { release = resolve })
  try {
    f.finish()
    if (mode === 'input') app.getState().updateDraft('Latest input')
    if (mode === 'composition') app.getState().setEditorComposing(f.target.sessionId, true)
    if (mode === 'generation') app.setState({ generation: app.getState().generation + 1 })
    if (mode === 'project') app.setState({ doc: newProjectDoc('Other project') })
    if (mode === 'epoch') {
      const rows = JSON.parse(memory.get(K.registry)!)
      memory.set(K.registry, JSON.stringify(rows.map((m: { id: string }) => m.id === f.source.project_id ? { ...m, storageEpoch: 'new-epoch' } : m)))
    }
    release(); await withStorageWrite(() => {}); await Bun.sleep(10)
    expect(memory.get(f.key)).toBe(f.journal)
    expect(app.getState().toasts.some(t => t.text === 'Chưa đồng bộ được bản nháp')).toBe(false)
  } finally { release() }
})

test.each(['save', 'native-close'] as const)('P2 a new editor can %s while an older cleanup waits', async mode => {
  const f = await prepareRevertedNotes()
  let release!: () => void
  lockTail = new Promise<void>(resolve => { release = resolve })
  try {
    f.finish(); expect(app.getState().commitEdit()).toBe(true)
    app.getState().startEdit('child2', 'notes'); app.getState().updateDraft('Newest committed note')
    if (mode === 'native-close') expect(inspectNativeCloseState('p2-new-session-save').decision).toBe('confirm-dirty')
    const saving = mode === 'save' ? app.getState().saveNow() : commitAndFlushNativeClose('p2-new-session-save')
    release()
    const result = await saving
    if ('kind' in result) expect(result.kind).toBe('saved')
    else expect(result.ok).toBe(true)
    expect(JSON.parse(memory.get(K.project(f.source.project_id))!).topics.find((t: { id: string }) => t.id === 'child2').notes).toBe('Newest committed note')
    expect(memory.get(f.key)).toBeUndefined()
    expect(hasUnsaved(app.getState())).toBe(false)
    expect(app.getState().past).toHaveLength(1)
  } finally { release(); cancelNativeClose('p2-new-session-save') }
})

test.each(['absent', 'foreign', 'malformed', 'malformed-owned', 'disabled'] as const)('P2 reverted notes preserve ownership with %s journal', async mode => {
  const f = await prepareRevertedNotes()
  if (mode === 'absent') memory.delete(f.key)
  if (mode === 'foreign') memory.set(f.key, JSON.stringify({ ...JSON.parse(f.journal), editor_session_id: 'someone-else' }))
  if (mode === 'malformed') memory.set(f.key, '{broken')
  if (mode === 'malformed-owned') { const broken = JSON.parse(f.journal); delete broken.draft_text; memory.set(f.key, JSON.stringify(broken)) }
  if (mode === 'disabled') app.setState({ settings: { ...app.getState().settings, draftJournalEnabled: false } })
  const before = memory.get(f.key)
  f.finish(); await withStorageWrite(() => {}); await Bun.sleep(10)
  expect(memory.get(f.key)).toBe(mode === 'disabled' ? undefined : before)
  expect(hasUnsaved(app.getState())).toBe(false)
})

test.each(['before-remove', 'silent-remove', 'remove-reply-lost', 'readback'] as const)('P2 reconciliation retries %s without recreating the journal', async mode => {
  const f = await prepareRevertedNotes()
  const erase = localStorage.removeItem, read = localStorage.getItem
  let removed = false
  localStorage.removeItem = key => {
    if (key === f.key && mode === 'silent-remove') return
    if (key === f.key && mode === 'before-remove') throw Error('TEST_REMOVE')
    erase(key)
    if (key === f.key) { removed = true; if (mode === 'remove-reply-lost') throw Error('TEST_ACK') }
  }
  localStorage.getItem = key => { if (key === f.key && removed && mode === 'readback') throw Error('TEST_READBACK'); return read(key) }
  try {
    f.finish(); await withStorageWrite(() => {}); await Bun.sleep(10)
    expect(effectiveSaveStatus(app.getState())).toBe('error')
    expect(hasUnsaved(app.getState())).toBe(true)
    expect(memory.get(f.key)).toBe(mode === 'before-remove' || mode === 'silent-remove' ? f.journal : undefined)
  } finally { localStorage.removeItem = erase; localStorage.getItem = read }
  expect((await app.getState().saveNow()).kind).toBe('saved')
  expect(memory.get(f.key)).toBeUndefined(); expect(hasUnsaved(app.getState())).toBe(false)
  expect(app.getState().doc).toEqual(f.source); expect(app.getState().past).toHaveLength(0)
})

test.each(['success', 'payload', 'metadata', 'metadata-reply-lost'] as const)('P2 unsaved base waits for a verified save and retries %s', async stage => {
  const f = await prepareRevertedNotes(true)
  const before = structuredClone(app.getState().doc), history = [...app.getState().past]
  f.finish(); await withStorageWrite(() => {}); await Bun.sleep(10)
  expect(app.getState()._notesJournalReconciliations[0]?.phase).toBe('waiting-save')
  expect(memory.get(f.key)).toBe(f.journal)
  expect(app.getState().commitEdit()).toBe(true)
  await withStorageWrite(() => {}); await Bun.sleep(10)
  expect(memory.get(f.key)).toBe(f.journal)
  const write = localStorage.setItem
  localStorage.setItem = (key, value) => {
    if ((stage === 'payload' && key === K.project(f.source.project_id)) || (stage.startsWith('metadata') && key === K.registry)) {
      if (stage === 'metadata-reply-lost') write(key, value)
      throw Error('TEST_SAVE_STAGE')
    }
    write(key, value)
  }
  try {
    const result = await app.getState().saveNow()
    expect(result.kind).toBe(stage === 'success' ? 'saved' : 'error')
    if (stage !== 'success') expect(memory.get(f.key)).toBe(f.journal)
  } finally { localStorage.setItem = write }
  if (stage !== 'success') expect((await app.getState().saveNow()).kind).toBe('saved')
  expect(memory.get(f.key)).toBeUndefined()
  expect(JSON.parse(memory.get(K.project(f.source.project_id))!)).toEqual(before)
  expect(app.getState().past).toEqual(history)
  expect(hasUnsaved(app.getState())).toBe(false)
})

for (const newerInput of [false, true]) test(`P2 autosave settles a deferred journal without hiding newer input=${newerInput}`, async () => {
  const f = await prepareRevertedNotes(true), history = [...app.getState().past]
  let release!: () => void
  lockTail = new Promise<void>(resolve => { release = resolve })
  try {
    f.finish()
    app.setState({ settings: { ...app.getState().settings, autosaveEnabled: true, autosaveIntervalMs: 5 } })
    app.getState().scheduleAutosave()
    await Bun.sleep(20)
    expect(app.getState().saveStatus).toBe('saving')
    if (newerInput) app.getState().updateDraft('Latest after autosave started')
    release(); await withStorageWrite(() => {}); await Bun.sleep(20)
    expect(JSON.parse(memory.get(K.project(f.source.project_id))!).topics.find((t: { id: string }) => t.id === 'child1').notes).toBe(f.base)
    expect(app.getState().past).toEqual(history)
    if (newerInput) {
      expect(hasUnsaved(app.getState())).toBe(true)
      expect(app.getState().editor?.draft).toBe('Latest after autosave started')
      await waitNotesJournal('Latest after autosave started')
    } else {
      expect(memory.get(f.key)).toBeUndefined(); expect(hasUnsaved(app.getState())).toBe(false)
      expect(app.getState().editor?.draft).toBe(f.base)
    }
  } finally { release() }
})

for (const previous of [null, 'Old note']) test(`P1 IME journal replaces ${previous === null ? 'absent' : 'old'} draft atomically`, async () => {
  const source = app.getState().doc!, id = source.project_id
  app.getState().startEdit('child1', 'notes')
  if (previous) { app.getState().updateDraft(previous); await waitNotesJournal(previous) }
  const target = beginNotesIME()
  app.getState().updateDraft('Ghi chu')
  const observed: { draft: string; composing?: boolean }[] = []
  const unsubscribe = app.subscribe(st => { if (st.editor) observed.push(st.editor) })
  expect(app.getState().finishNotesComposition(target, finalIMENote)).toBe(true)
  unsubscribe()
  expect(observed.every(editor => editor.draft === finalIMENote && editor.composing === false)).toBe(true)
  const journal = await waitNotesJournal(finalIMENote)
  expect(journal).toMatchObject({ project_id: id, node_id: 'child1', field: 'notes', editor_session_id: target.sessionId, base_document_revision: source.document_revision, base_field_value: '' })
  expect(app.getState().past).toHaveLength(0)
  expect(JSON.stringify(app.getState().doc)).toBe(JSON.stringify(source))
})

test('P1 IME no final onChange, following input, duplicate end and repeated compositions use the newest text', async () => {
  const first = beginNotesIME()
  expect(app.getState().finishNotesComposition(first, 'final without onChange')).toBe(true)
  app.getState().updateDraft('following input')
  expect(app.getState().finishNotesComposition(first, 'stale duplicate end')).toBe(false)
  expect(app.getState().editor?.draft).toBe('following input')
  const next = beginNotesIME()
  app.getState().updateDraft('intermediate')
  expect(app.getState().finishNotesComposition(next, finalIMENote)).toBe(true)
  await waitNotesJournal(finalIMENote)
})

test.each(['project', 'generation', 'session', 'node', 'field'] as const)('P1 IME rejects stale %s identity', async mismatch => {
  const target = beginNotesIME()
  const bad = { ...target }
  if (mismatch === 'project') bad.projectId = 'other'
  if (mismatch === 'generation') bad.generation++
  if (mismatch === 'session') bad.sessionId = 'other'
  if (mismatch === 'node') bad.nodeId = 'child2'
  if (mismatch === 'field') app.setState({ editor: { ...app.getState().editor!, field: 'title' } })
  const editor = app.getState().editor
  expect(app.getState().finishNotesComposition(bad, 'must not enter new editor')).toBe(false)
  expect(app.getState().editor).toBe(editor)
  expect(app.getState()._journalTimer).toBeNull()
})

test.each(['cancel', 'commit', 'new-session'] as const)('P1 IME timer cannot recreate a journal after %s', async action => {
  const target = beginNotesIME()
  app.getState().finishNotesComposition(target, finalIMENote)
  if (action === 'commit') {
    expect((await app.getState().saveNow()).kind).toBe('saved')
  } else {
    app.getState().cancelEdit()
    if (action === 'new-session') {
      app.getState().startEdit('child2', 'notes');app.getState().updateDraft('new session')
      await waitNotesJournal('new session')
    }
  }
  await Bun.sleep(550);await withStorageWrite(() => {})
  const raw = memory.get(K.journal(target.projectId))
  if (action === 'new-session') expect(JSON.parse(raw!).node_id).toBe('child2')
  else expect(raw).toBeUndefined()
})

test.each(['cancel', 'save', 'discard'] as const)('P1 IME finishing during leave prompt respects %s', async choice => {
  const source = app.getState().doc!, target = beginNotesIME()
  app.getState().updateDraft('before prompt')
  const moving = app.getState().createProject('Next project')
  expect(app.getState().leavePrompt).not.toBeNull()
  expect(app.getState().finishNotesComposition(target, finalIMENote)).toBe(true)
  await Bun.sleep(550);await withStorageWrite(() => {})
  expect(memory.get(K.journal(source.project_id))).toBeUndefined()
  await app.getState().chooseLeave(choice)
  expect(await moving).toBe(choice !== 'cancel')
  if (choice === 'cancel') {
    expect(app.getState().editor?.draft).toBe(finalIMENote)
    await waitNotesJournal(finalIMENote)
  } else {
    expect(app.getState().editor).toBeNull()
    expect(JSON.parse(memory.get(K.project(source.project_id))!).topics[1].notes).toBe(choice === 'save' ? finalIMENote : null)
    await Bun.sleep(550);await withStorageWrite(() => {})
    expect(memory.get(K.journal(source.project_id))).toBeUndefined()
  }
})

test('P1 IME finishing while a transition waits for a lock resumes journal only after failure', async () => {
  const target = beginNotesIME()
  const moving = app.getState().openProject('missing-project')
  let release!: () => void
  lockTail = new Promise<void>(resolve => { release = resolve })
  const decision = app.getState().chooseLeave('discard')
  expect(app.getState().transitionBusy).toBe(true)
  app.getState().finishNotesComposition(target, finalIMENote)
  await Bun.sleep(550)
  expect(memory.get(K.journal(target.projectId))).toBeUndefined()
  release();await decision;expect(await moving).toBe(false)
  expect(app.getState().editor?.draft).toBe(finalIMENote)
  await waitNotesJournal(finalIMENote)
})

test.each(['cancel', 'failure'] as const)('P1 IME native close %s keeps completion and rearms a missing timer', async outcome => {
  const target = beginNotesIME()
  expect(inspectNativeCloseState('ime-close').decision).toBe('confirm-dirty')
  expect(app.getState().finishNotesComposition(target, finalIMENote)).toBe(true)
  expect(app.getState()._journalTimer).toBeNull()
  if (outcome === 'cancel') cancelNativeClose('ime-close')
  else expect((await commitAndFlushNativeClose('ime-close')).ok).toBe(false)
  expect(app.getState().editor?.draft).toBe(finalIMENote)
  await waitNotesJournal(finalIMENote)
  expect(inspectNativeCloseState('ime-close-retry').decision).toBe('confirm-dirty')
  expect((await commitAndFlushNativeClose('ime-close-retry')).ok).toBe(true)
  expect(JSON.parse(memory.get(K.project(target.projectId))!).topics[1].notes).toBe(finalIMENote)
})

for (const previous of [null, 'Old note']) for (const asCopy of [false, true]) test(`P1 IME recovery ${asCopy ? 'copy' : 'in place'}, prior journal ${previous !== null}`, async () => {
  const source = await linkedNotesFixture(), raw = memory.get(K.project(source.project_id))!
  app.getState().startEdit('child1', 'notes')
  if (previous) { app.getState().updateDraft(previous); await waitNotesJournal(previous) }
  const target = beginNotesIME();app.getState().finishNotesComposition(target, finalIMENote)
  await waitNotesJournal(finalIMENote)
  app.setState({ editor: null, saveStatus: 'clean' }) // lost RAM; no blur/commit/save
  const candidates = collectRecoveryCandidates()
  expect(candidates).toHaveLength(1);expect(candidates[0].draft?.draft_text).toBe(finalIMENote)
  app.setState({ recovery: { open: true, candidates } })
  expect(await app.getState().applyRecovery(0, asCopy)).toBe(true)
  const recovered = app.getState().doc!
  expect(recovered.topics).toEqual(source.topics.map(t => t.id === 'child1' ? { ...t, notes: finalIMENote } : t))
  expect(recovered.crosslinks).toEqual(source.crosslinks);expect(recovered.assets).toEqual(source.assets)
  expect(recovered.drawings).toEqual(source.drawings);expect(recovered.layout).toEqual(source.layout)
  expect(recovered.document_revision).toBe(source.document_revision + 1)
  if (asCopy) { expect(recovered.project_id).not.toBe(source.project_id);expect(memory.get(K.project(source.project_id))).toBe(raw) }
  else expect(recovered.project_id).toBe(source.project_id)
  expect(memory.get(notesJournalKey(source.project_id))).toBeUndefined()
})

for (const asCopy of [false, true]) for (const stage of ['payload', 'metadata', 'metadata-reply-lost'] as const) test(`P1 IME recovery retries ${stage}, copy=${asCopy} without another ID or revision`, async () => {
  const source = await linkedNotesFixture(), sourceRaw = memory.get(K.project(source.project_id))!
  const target = beginNotesIME();app.getState().finishNotesComposition(target, finalIMENote);await waitNotesJournal(finalIMENote)
  app.setState({ editor: null, saveStatus: 'clean' })
  const candidates = collectRecoveryCandidates(), journal = memory.get(notesJournalKey(source.project_id))!
  app.setState({ recovery: { open: true, candidates } })
  let destination = '', attemptedRaw = '', blocked = false
  const write = localStorage.setItem
  localStorage.setItem = (key, value) => {
    if (key.startsWith('omm.project.')) { destination = key; attemptedRaw = value; if (stage === 'payload') { blocked = true;throw Error('TEST_PAYLOAD') } }
    if (key === K.registry && stage !== 'payload') {
      blocked = true
      if (stage === 'metadata-reply-lost') write(key, value)
      throw Error('TEST_METADATA')
    }
    write(key, value)
  }
  try { expect(await app.getState().applyRecovery(0, asCopy)).toBe(false) }
  finally { localStorage.setItem = write }
  expect(blocked).toBe(true);expect(destination).not.toBe('')
  expect(memory.get(notesJournalKey(source.project_id))).toBe(journal)
  expect(app.getState().recovery.candidates).toEqual(candidates)
  if (stage === 'payload') expect(memory.get(destination)).toBe(asCopy ? undefined : sourceRaw)
  else expect(memory.get(destination)).toBe(attemptedRaw)
  const retried = app.getState().applyRecovery(0, asCopy)
  if (app.getState().leavePrompt) await app.getState().chooseLeave('discard')
  expect(await retried).toBe(true)
  const recovered = app.getState().doc!, candidate = JSON.parse(attemptedRaw)
  expect(recovered.project_id).toBe(candidate.project_id)
  expect(recovered.document_revision).toBe(candidate.document_revision)
  expect(recovered.updated_at).toBe(candidate.updated_at)
  expect(memory.get(destination)).toBe(attemptedRaw)
  expect([...memory.keys()].filter(k => k.startsWith('omm.project.'))).toHaveLength(asCopy ? 2 : 1)
  expect(recovered.topics[1].notes).toBe(finalIMENote)
  expect(recovered.crosslinks).toEqual(source.crosslinks);expect(recovered.assets).toEqual(source.assets)
  expect(memory.get(notesJournalKey(source.project_id))).toBeUndefined()
  if (asCopy) expect(memory.get(K.project(source.project_id))).toBe(sourceRaw)
})

test.each(['disabled', 'quota'] as const)('P1 IME %s keeps RAM and avoids unsafe journal writes', async mode => {
  const target = beginNotesIME()
  if (mode === 'disabled') app.setState({ settings: { ...app.getState().settings, draftJournalEnabled: false } })
  else failKey = K.journal(target.projectId)
  app.getState().finishNotesComposition(target, finalIMENote)
  await Bun.sleep(550);await withStorageWrite(() => {})
  expect(app.getState().editor?.draft).toBe(finalIMENote)
  expect(memory.get(K.journal(target.projectId))).toBeUndefined()
  failKey = ''
  expect((await app.getState().saveNow()).kind).toBe('saved')
  expect(app.getState().doc!.topics[1].notes).toBe(finalIMENote)
  expect(app.getState().past).toHaveLength(1)
  app.getState().undo();expect(app.getState().doc!.topics[1].notes).toBeNull()
  app.getState().redo();expect(app.getState().doc!.topics[1].notes).toBe(finalIMENote)
})

// Regression coverage for the three remaining journal/native review findings.
test('JR3 native snapshot settles after delayed journal reconciliation', async () => {
  const f = await prepareRevertedNotes(), published: ReturnType<typeof buildMenuStateSnapshot>[] = []
  const win = window as unknown as Record<string, unknown>
  const oldWebkit = win.webkit, oldObserver = globalThis.MutationObserver
  win.webkit = { messageHandlers: { ommMenuState: { postMessage: (snap: ReturnType<typeof buildMenuStateSnapshot>) => published.push(snap) } } }
  globalThis.MutationObserver = class { observe() {} disconnect() {} } as unknown as typeof MutationObserver
  let release!: () => void
  lockTail = new Promise<void>(resolve => { release = resolve })
  const unmount = mountNativeBridge()
  try {
    f.finish(); await Bun.sleep(40)
    expect(published.at(-1)?.dirty).toBe(true)
    release(); await withStorageWrite(() => {}); await Bun.sleep(50)
    const actual = buildMenuStateSnapshot(published[0].viewSession)
    expect(published.at(-1)).toEqual(actual)
    expect(actual.dirty).toBe(false)
  } finally { release(); unmount(); win.webkit = oldWebkit; globalThis.MutationObserver = oldObserver }
})

test.each(['cancel', 'input-cancel'] as const)('JR3 metadata failure retains the journal through %s until verified save', async action => {
  const f = await prepareRevertedNotes(true)
  f.finish(); await withStorageWrite(() => {}); await Bun.sleep(10)
  failKey = K.registry
  expect((await app.getState().saveNow(true)).kind).toBe('error')
  expect(memory.get(f.key)).toBe(f.journal)
  failKey = ''
  if (action === 'input-cancel') app.getState().updateDraft('New uncommitted input')
  app.getState().cancelEdit()
  await withStorageWrite(() => {}); await Bun.sleep(10)
  expect(memory.get(f.key)).toBe(f.journal)
  expect(app.getState().saveStatus).toBe('error')
  expect((await app.getState().saveNow()).kind).toBe('saved')
  expect(memory.get(f.key)).toBeUndefined()
  expect(hasUnsaved(app.getState())).toBe(false)
})

test('JR3 Undo during detached cleanup leaves no obsolete recovery after save', async () => {
  const f = await prepareRevertedNotes(true)
  let release!: () => void
  lockTail = new Promise<void>(resolve => { release = resolve })
  try {
    f.finish(); expect(app.getState().commitEdit()).toBe(true)
    app.getState().undo()
    release(); await withStorageWrite(() => {}); await Bun.sleep(10)
    expect(await app.getState().saveNow()).toMatchObject({ kind: 'saved', stillDirty: false })
    expect(memory.get(f.key)).toBeUndefined()
    expect(collectRecoveryCandidates()).toHaveLength(0)
    expect(app.getState().doc!.topics.find(t => t.id === 'child1')?.notes).toBeNull()
  } finally { release() }
})

test.each(['blur', 'new-session', 'input-journal-cancel'] as const)('JR3 incomplete metadata survives %s and retries without history changes', async action => {
  const f = await prepareRevertedNotes(true)
  f.finish(); await withStorageWrite(() => {}); await Bun.sleep(10)
  failKey = K.registry
  expect((await app.getState().saveNow(true)).kind).toBe('error'); failKey = ''
  const proof = app.getState()._notesSaveVerification, history = [...app.getState().past]
  let expected = f.journal
  if (action === 'input-journal-cancel') {
    app.getState().updateDraft('Later journaled input'); await waitNotesJournal('Later journaled input')
    expected = memory.get(f.key)!
    app.getState().cancelEdit()
  } else {
    expect(app.getState().commitEdit()).toBe(true)
    if (action === 'new-session') app.getState().startEdit('child2', 'notes')
  }
  await withStorageWrite(() => {}); await Bun.sleep(10)
  expect(memory.get(f.key)).toBe(expected)
  expect(app.getState()._notesSaveVerification).toEqual(proof)
  expect((await app.getState().saveNow()).kind).toBe('saved')
  expect(memory.get(f.key)).toBeUndefined()
  expect(app.getState()._notesSaveVerification).toBeNull()
  expect(app.getState().past).toEqual(history)
})

test.each(['undo-redo', 'deleted-node'] as const)('JR3 detached ownership survives %s until a verified snapshot', async action => {
  const f = await prepareRevertedNotes(true)
  let release!: () => void
  lockTail = new Promise<void>(resolve => { release = resolve })
  try {
    f.finish(); app.getState().commitEdit()
    if (action === 'undo-redo') { app.getState().undo(); app.getState().redo() }
    else expect(app.getState().dispatch({ type: 'deleteTopics', ids: ['child1'] }, 'Existing delete')).toBe(true)
    const expected = structuredClone(app.getState().doc), history = [...app.getState().past]
    release(); await withStorageWrite(() => {}); await Bun.sleep(10)
    expect(memory.get(f.key)).toBe(f.journal)
    expect(await app.getState().saveNow()).toMatchObject({ kind: 'saved', stillDirty: false })
    expect(memory.get(f.key)).toBeUndefined()
    expect(app.getState().doc).toEqual(expected); expect(app.getState().past).toEqual(history)
    expect(collectRecoveryCandidates()).toHaveLength(0)
  } finally { release() }
})

test.each(['absent', 'different-raw'] as const)('JR3 bound journal %s settles without adopting changed bytes', async mode => {
  const f = await prepareRevertedNotes(true)
  f.finish(); await withStorageWrite(() => {}); await Bun.sleep(10)
  app.getState().commitEdit(); await withStorageWrite(() => {}); await Bun.sleep(10)
  expect(app.getState()._notesJournalReconciliations[0]?.journal).toEqual({ key: f.key, raw: f.journal })
  const replacement = JSON.stringify({ ...JSON.parse(f.journal), draft_text: 'Unverified replacement with same session' })
  if (mode === 'absent') memory.delete(f.key)
  else memory.set(f.key, replacement)
  expect(await app.getState().saveNow()).toMatchObject({ kind: 'saved', stillDirty: false })
  expect(memory.get(f.key)).toBe(mode === 'absent' ? undefined : replacement)
  expect(app.getState()._notesJournalReconciliations).toHaveLength(0)
  expect(hasUnsaved(app.getState())).toBe(false)
})

test('JR3 an older save snapshot cannot settle cleanup for a newer document', async () => {
  const f = await prepareRevertedNotes(true)
  f.finish(); await withStorageWrite(() => {}); await Bun.sleep(10); app.getState().commitEdit()
  await withStorageWrite(() => {}); await Bun.sleep(10)
  let release!: () => void
  lockTail = new Promise<void>(resolve => { release = resolve })
  try {
    const saving = app.getState().saveNow()
    app.getState().undo()
    release()
    expect(await saving).toMatchObject({ kind: 'saved', stillDirty: true })
    expect(memory.get(f.key)).toBe(f.journal)
    expect(app.getState()._notesJournalReconciliations[0]?.phase).toBe('waiting-save')
    expect(await app.getState().saveNow()).toMatchObject({ kind: 'saved', stillDirty: false })
    expect(memory.get(f.key)).toBeUndefined();expect(hasUnsaved(app.getState())).toBe(false)
  } finally { release() }
})

test.each(['discard', 'cancel', 'dismiss-recovery'] as const)('JR3 explicit %s has distinct semantics after failed metadata', async action => {
  const f = await prepareRevertedNotes(true)
  f.finish(); await withStorageWrite(() => {}); await Bun.sleep(10)
  failKey = K.registry; expect((await app.getState().saveNow(true)).kind).toBe('error');failKey = ''
  const proof = app.getState()._notesSaveVerification
  if (action === 'dismiss-recovery') {
    app.setState({ recovery: { open: true, candidates: collectRecoveryCandidates() } })
    await app.getState().dismissRecovery(0)
    expect(memory.get(f.key)).toBeUndefined()
    expect(app.getState()._notesJournalReconciliations).toHaveLength(0)
    expect(app.getState()._notesSaveVerification).toEqual(proof)
    expect(hasUnsaved(app.getState())).toBe(true)
    expect((await app.getState().saveNow()).kind).toBe('saved')
    return
  }
  const moving = app.getState().createProject('Explicit choice')
  await app.getState().chooseLeave(action)
  expect(await moving).toBe(action === 'discard')
  if (action === 'discard') {
    expect(memory.get(f.key)).toBeUndefined();expect(app.getState()._notesSaveVerification).toBeNull()
  } else {
    await withStorageWrite(() => {});await Bun.sleep(10)
    expect(memory.get(f.key)).toBe(f.journal);expect(app.getState()._notesSaveVerification).toEqual(proof)
  }
})

test('JR3 lost metadata acknowledgement cannot be cleared by Cancel or an absent journal', async () => {
  const f = await prepareRevertedNotes(true)
  f.finish(); await withStorageWrite(() => {}); await Bun.sleep(10)
  const write = localStorage.setItem
  localStorage.setItem = (key, value) => { write(key, value); if (key === K.registry) throw Error('TEST_LOST_METADATA_ACK') }
  try { expect((await app.getState().saveNow(true)).kind).toBe('error') }
  finally { localStorage.setItem = write }
  const proof = app.getState()._notesSaveVerification
  expect(proof).not.toBeNull()
  app.getState().cancelEdit(); await withStorageWrite(() => {}); await Bun.sleep(10)
  expect(memory.get(f.key)).toBe(f.journal)
  memory.delete(f.key)
  app.getState().startEdit('child2', 'notes'); app.getState().cancelEdit()
  await withStorageWrite(() => {}); await Bun.sleep(10)
  expect(app.getState()._notesSaveVerification).toEqual(proof)
  expect(hasUnsaved(app.getState())).toBe(true)
  expect((await app.getState().saveNow()).kind).toBe('saved')
  expect(app.getState()._notesSaveVerification).toBeNull()
  expect(memory.get(f.key)).toBeUndefined()
})

test('JR3 a cancelled old save cannot clear a newer verification identity', async () => {
  const f = await prepareRevertedNotes(true)
  f.finish(); await withStorageWrite(() => {}); await Bun.sleep(10)
  let release!: () => void
  lockTail = new Promise<void>(resolve => { release = resolve })
  try {
    const saving = app.getState().saveNow()
    const doc = newProjectDoc('New identity'), generation = app.getState().generation + 1
    const proof = { id: 'new-verification', projectId: doc.project_id, generation, raw: JSON.stringify(doc) }
    app.setState({ doc, generation, persistedRaw: null, editor: null, saveStatus: 'saving', _notesSaveVerification: proof, _notesJournalReconciliations: [] })
    release(); expect((await saving).kind).toBe('cancelled')
    expect(app.getState()._notesSaveVerification).toEqual(proof)
    expect(app.getState().saveStatus).toBe('saving')
  } finally { release() }
})

test('JR3 completing an older task cannot publish clean over a newer draft', async () => {
  const f = await prepareRevertedNotes(), published: ReturnType<typeof buildMenuStateSnapshot>[] = []
  const win = window as unknown as Record<string, unknown>, oldWebkit = win.webkit, oldObserver = globalThis.MutationObserver
  win.webkit = { messageHandlers: { ommMenuState: { postMessage: (snap: ReturnType<typeof buildMenuStateSnapshot>) => published.push(snap) } } }
  globalThis.MutationObserver = class { observe() {} disconnect() {} } as unknown as typeof MutationObserver
  let release!: () => void
  lockTail = new Promise<void>(resolve => { release = resolve })
  const unmount = mountNativeBridge()
  try {
    f.finish(); app.getState().commitEdit()
    app.getState().startEdit('child2', 'notes'); app.getState().updateDraft('Latest native draft')
    await Bun.sleep(40)
    release(); await withStorageWrite(() => {}); await Bun.sleep(50)
    expect(published.at(-1)?.dirty).toBe(true)
    expect(published.at(-1)?.saveStatus).toBe('dirty')
    expect(app.getState().editor?.draft).toBe('Latest native draft')
  } finally { release(); unmount(); win.webkit = oldWebkit; globalThis.MutationObserver = oldObserver }
})

test.each(['reload', 'native-save', 'native-discard'] as const)('JR3 %s handles the incomplete verification explicitly', async action => {
  const f = await prepareRevertedNotes(true)
  f.finish(); await withStorageWrite(() => {}); await Bun.sleep(10)
  failKey = K.registry; expect((await app.getState().saveNow(true)).kind).toBe('error'); failKey = ''
  if (action === 'reload') {
    expect(await app.getState().resolveConflictReload()).toBe(true)
  } else {
    expect(inspectNativeCloseState('jr3-incomplete-close').decision).toBe('confirm-dirty')
    const result = action === 'native-save' ? await commitAndFlushNativeClose('jr3-incomplete-close') : await discardAndPrepareNativeClose('jr3-incomplete-close')
    expect(result.ok).toBe(true)
  }
  expect(memory.get(f.key)).toBeUndefined()
  expect(app.getState()._notesSaveVerification).toBeNull()
  expect(app.getState().doc!.topics.find(t => t.id === 'child1')!.notes).toBe(f.base)
  if (action !== 'native-discard') expect(JSON.parse(memory.get(K.registry)!).find((m: { id: string }) => m.id === f.source.project_id).revision).toBe(app.getState().doc!.document_revision)
})

test('JR3 a formatted saved document reconciles without rewriting or becoming dirty', async () => {
  const source = await linkedNotesFixture(), raw = JSON.stringify(source, null, 2)
  memory.set(K.project(source.project_id), raw)
  app.setState({ doc: null, persistedRaw: null, saveStatus: 'none' })
  expect(await app.getState().openProject(source.project_id)).toBe(true)
  const f = beginNotesIME()
  app.getState().updateDraft('Transient note');await waitNotesJournal('Transient note')
  app.getState().finishNotesComposition(f, '')
  await withStorageWrite(() => {});await Bun.sleep(10)
  expect(memory.get(notesJournalKey(source.project_id))).toBeUndefined()
  expect(memory.get(K.project(source.project_id))).toBe(raw)
  expect(app.getState().doc).toEqual(source)
  expect(hasUnsaved(app.getState())).toBe(false)
  expect(app.getState().past).toHaveLength(0)
})

// AG12: timestamp boundaries, legacy copies and shared URL geometry.
for (const field of ['created_at', 'updated_at'] as const) test.each(['', '   ', 'not-a-date', '2026-02-30T10:00:00Z', null, 123])(`AG12 rejects explicit invalid ${field}: %s without writes`, value => {
  const doc = newProjectDoc('Invalid timestamp')
  const before = [...memory]
  expect(() => parseProjectJSON(JSON.stringify({ ...doc, [field]: value }))).toThrow()
  expect([...memory]).toEqual(before)
})

test('AG12 preserves valid offset dates and missing-date V3 provenance', () => {
  const doc = newProjectDoc('Dates')
  doc.created_at = '2024-02-29T01:02:03+07:00'
  expect(parseProjectJSON(JSON.stringify(doc)).doc.created_at).toBe(doc.created_at)
  const { updated_at: _updated, ...missing } = doc
  for (const revision of [0, 1]) {
    const result = parseProjectJSON(JSON.stringify({ ...missing, document_revision: revision }))
    expect(result.synthesizedUpdatedAt).toBe(true)
    expect(result.normalizedV3RevisionZero).toBe(revision === 0 ? true : undefined)
    expect(result.doc.document_revision).toBe(1)
  }
})

test('AG12 direct native commit rejects invalid dates before any write', async () => {
  const { commitNativeOpen } = await import('../lib/storage/persistence')
  const doc = newProjectDoc('Invalid direct open'); doc.updated_at = ''
  const before = [...memory]
  expect((await commitNativeOpen(doc)).kind).toBe('error')
  expect([...memory]).toEqual(before)
})

test('AG12 OLD-M repairs metadata under open without rewriting main or history', async () => {
  const source = await seed(), raw = memory.get(K.project(source.project_id))!
  const rows = JSON.parse(memory.get(K.registry)!)
  rows[0].updatedAt = ''; rows[0].storageEpoch = 'old-m-epoch'; rows[0].ignoreLegacyAuxiliary = true
  memory.set(K.registry, JSON.stringify(rows)); app.setState({ doc: null, saveStatus: 'none' })
  expect(await app.getState().openProject(source.project_id)).toBe(true)
  const meta = JSON.parse(memory.get(K.registry)!)[0]
  expect(meta.updatedAt).toBe(source.updated_at); expect(meta.storageEpoch).toBe('old-m-epoch')
  expect(meta.ignoreLegacyAuxiliary).toBe(true); expect(memory.get(K.project(source.project_id))).toBe(raw)
  expect(app.getState().past).toHaveLength(0)
})

async function legacyDateFixture() {
  const source = await linkedNotesFixture()
  source.created_at = ''; source.updated_at = 'bad-date'
  source.topics[1].image!.width_fraction = .5
  source.drawings.push({ id: 'legacy-drawing', kind: 'pen', points: [{ x: 1, y: 2 }, { x: 9, y: 8 }], color: '#123456', opacity: .5, width_world: 2, layer_order: 0 })
  const raw = JSON.stringify(source)
  memory.set(K.project(source.project_id), raw)
  const rows = JSON.parse(memory.get(K.registry)!)
  rows[0].createdAt = ''; rows[0].updatedAt = 'bad-date'; rows[0].storageEpoch = 'old-p-epoch'
  memory.set(K.registry, JSON.stringify(rows))
  app.setState({ doc: null, persistedRaw: null, registry: rows, saveStatus: 'none' })
  expect(await app.getState().openProject(source.project_id)).toBe(true)
  return { source: app.getState().doc!, raw }
}

test.each(['duplicate', 'saveas'] as const)('AG12 OLD-P %s normalizes copy dates only and retries the same candidate', async route => {
  const { setSystemTime } = await import('bun:test')
  const { source, raw } = await legacyDateFixture()
  const run = () => route === 'duplicate' ? app.getState().duplicateProject(source.project_id) : app.getState().resolveConflictSaveAs()
  failKey = K.registry
  try {
    setSystemTime(new Date('2027-01-01T00:00:00Z'))
    expect(await run()).toBe(false)
    const destination = [...memory.keys()].find(k => k.startsWith('omm.project.') && k !== K.project(source.project_id))!
    expect(destination).toBeDefined()
    const attempted = memory.get(destination)!, copy = JSON.parse(attempted)
    expect(Number.isFinite(Date.parse(copy.created_at))).toBe(true)
    expect(Number.isFinite(Date.parse(copy.updated_at))).toBe(true)
    expect(copy.topics).toEqual(source.topics); expect(copy.crosslinks).toEqual(source.crosslinks)
    expect(copy.assets).toEqual(source.assets); expect(copy.drawings).toEqual(source.drawings)
    failKey = ''; setSystemTime(new Date('2027-02-01T00:00:00Z'))
    expect(await run()).toBe(true)
    expect(memory.get(destination)).toBe(attempted)
    expect(memory.get(K.project(source.project_id))).toBe(raw)
    expect([...memory.keys()].filter(k => k.startsWith('omm.project.'))).toHaveLength(2)
  } finally { failKey = ''; setSystemTime() }
})

test.each(['raw', 'epoch', 'created-identity'] as const)('AG12 OLD-U rejects changed %s while legacy copy waits for lock', async changed => {
  const { source } = await legacyDateFixture()
  let release!: () => void
  lockTail = new Promise<void>(resolve => { release = resolve })
  const pending = app.getState().duplicateProject(source.project_id)
  if (changed === 'raw') memory.set(K.project(source.project_id), JSON.stringify({ ...source, name: 'Another writer' }))
  else {
    const rows = JSON.parse(memory.get(K.registry)!)
    if (changed === 'epoch') rows[0].storageEpoch = 'different-epoch'
    else rows[0].createdAt = '2026-01-01T00:00:00Z'
    memory.set(K.registry, JSON.stringify(rows))
  }
  const before = [...memory]
  release()
  expect(await pending).toBe(false)
  expect([...memory]).toEqual(before)
})

test('AG12 invalid topic URL reserves no badge geometry and preserves the document', async () => {
  const doc = await seed()
  const node = doc.topics[1]; node.url = 'javascript:alert(1)'
  const raw = JSON.stringify(doc), invalid = buildScene(doc).byId.get(node.id)!
  expect(invalid.hasUrl).toBe(false); expect(invalid.urlPos).toBeUndefined()
  node.url = null
  const absent = buildScene(doc).byId.get(node.id)!
  expect(invalid.box).toEqual(absent.box)
  node.url = 'javascript:alert(1)'; expect(JSON.stringify(doc)).toBe(raw)
})

test.each(['payload', 'metadata', 'metadata-reply-lost'] as const)('AG12 OLD-P Recovery copy retries %s, retains backup and linked source', async stage => {
  const { source, raw } = await legacyDateFixture()
  const backupKey = generationAuxiliaryKey('backup', source.project_id, 'old-p-epoch')
  const newer = { ...source, document_revision: source.document_revision + 1 }
  const backup = JSON.stringify([{ rev: newer.document_revision, json: JSON.stringify(newer) }]); memory.set(backupKey, backup)
  const candidate = collectRecoveryCandidates().find(c => c.kind === 'backup')!
  expect(candidate).toBeDefined(); app.setState({ recovery: { open: true, candidates: [candidate] } })
  const write = localStorage.setItem
  let attempted = '', destination = ''
  localStorage.setItem = (key, value) => {
    if (key.startsWith('omm.project.') && key !== K.project(source.project_id)) {
      attempted = value; destination = key
      if (stage === 'payload') throw new Error('TEST_PAYLOAD')
    }
    if (key === K.registry && stage !== 'payload') {
      if (stage === 'metadata-reply-lost') write(key, value)
      throw new Error('TEST_METADATA')
    }
    write(key, value)
  }
  try { expect(await app.getState().applyRecovery(0, true)).toBe(false) }
  finally { localStorage.setItem = write }
  expect(attempted).not.toBe(''); expect(memory.get(backupKey)).toBe(backup)
  expect(await app.getState().applyRecovery(0, true)).toBe(true)
  const copy = app.getState().doc!
  expect(memory.get(destination)).toBe(attempted)
  expect(parseProjectJSON(attempted).doc.created_at).toBe(copy.created_at)
  expect(copy.topics).toEqual(source.topics); expect(copy.crosslinks).toEqual(source.crosslinks)
  expect(copy.assets).toEqual(source.assets); expect(copy.drawings).toEqual(source.drawings)
  expect(memory.get(K.project(source.project_id))).toBe(raw); expect(memory.get(backupKey)).toBe(backup)
})

test.each(['unavailable', 'protected', 'free'] as const)('AG12 legacy copy native protection %s is checked under lock', async mode => {
  const { source } = await legacyDateFixture()
  const journalKey = K.journal(source.project_id); memory.set(journalKey, 'retained journal bytes')
  const win = window as unknown as Record<string, any>, previous = win.webkit
  win.webkit = { messageHandlers: { ommTransfer: { postMessage: (msg: { reqId: string }) => {
    win.__ommResolveNativeTransfer({ reqId: msg.reqId, result: mode === 'unavailable' ? { ok: false } : { ok: true, legacyKeys: mode === 'protected' ? [journalKey] : [] } })
  } } } }
  const before = [...memory]
  try { expect(await app.getState().duplicateProject(source.project_id)).toBe(mode === 'free') }
  finally { win.webkit = previous }
  if (mode !== 'free') expect([...memory]).toEqual(before)
  expect(memory.get(journalKey)).toBe('retained journal bytes')
})

test('AG12 OLD-P preserves a valid timestamp and blocks stale active identity', async () => {
  const { source, raw } = await legacyDateFixture()
  source.updated_at = '2025-01-01T00:00:00+07:00'
  const changed = JSON.stringify(source); memory.set(K.project(source.project_id), changed)
  app.setState({ doc: source, persistedRaw: changed })
  expect(await app.getState().duplicateProject(source.project_id)).toBe(true)
  const copy = [...memory].filter(([key]) => key.startsWith('omm.project.') && key !== K.project(source.project_id)).map(([, value]) => JSON.parse(value))[0]
  expect(copy.updated_at).toBe(source.updated_at); expect(memory.get(K.project(source.project_id))).toBe(changed)
  const rows = JSON.parse(memory.get(K.registry)!); rows.find((row: { id: string }) => row.id === source.project_id).createdAt = '2026-01-01T00:00:00Z'
  memory.set(K.registry, JSON.stringify(rows)); memory.set(K.project(source.project_id), raw)
  const before = [...memory]
  expect(await app.getState().duplicateProject(source.project_id)).toBe(false)
  expect([...memory]).toEqual(before)
})

test('IO8 BUG08 loss disclosures match supported metadata for MD OPML TXT', async () => {
  const { buildImportPreview } = await import('../lib/io/importers')
  const { exportMarkdown, exportOPML, exportTXT, LOSS_REPORT_TEXT } = await import('../lib/io/exporters')
  const d = app.getState().doc!; const t = d.topics[0]
  Object.assign(t, { url: 'https://example.com/', date: '2026-12-29', icon: { icon_id: 'star', size: 'm', position: 'before_title' },
    numbering: { format: 'decimal', apply_to_subtree: true }, checkbox: false, notes: 'Keep this note' })
  const options = { scope: 'entire', visibility: 'includeCollapsed' } as ExportOptions
  for (const format of ['md', 'opml', 'txt'] as const) {
    const text = format === 'md' ? exportMarkdown(d, options) : format === 'opml' ? exportOPML(d, options) : exportTXT(d, options)
    const p = buildImportPreview('metadata.' + format, text), root = p.roots[0], loss = p.lossReport.join(' ')
    expect(loss).toContain('ngày'); expect(loss).toContain('icon'); expect(loss).toContain('đánh số')
    const exportLoss = (LOSS_REPORT_TEXT as unknown as Record<string, string[]>)[format]?.join(' ') ?? ''
    expect(exportLoss).toContain('ngày'); expect(exportLoss).toContain('icon'); expect(exportLoss).toContain('đánh số')
    if (format === 'txt') {
      expect(root.notes).toBeNull(); expect(root.checked).toBeNull(); expect(loss).toContain('checkbox'); expect(loss).toContain('notes')
    } else { expect(root.notes).toBe(t.notes); expect(root.checked).toBe(false); expect(loss).not.toContain('checkbox') }
    if (format === 'opml') { expect(root.url).toBe(t.url); expect(loss).not.toContain('URL'); expect(exportLoss).not.toContain('URL') }
    else { expect(root.url ?? null).toBeNull(); expect(loss).toContain('URL'); expect(exportLoss).toContain('URL') }
  }
})
