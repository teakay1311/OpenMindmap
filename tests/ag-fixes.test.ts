import { describe, test, expect, beforeEach } from 'bun:test'
import { DOMParser as TestDOMParser } from '@xmldom/xmldom'
import { useApp as app } from '../lib/store'
import { newProjectDoc, newTopic, parseProjectJSON } from '../lib/core/types'
import { defaultSettings, STORAGE_KEYS as K, simpleHash, pushTrash } from '../lib/storage/projects'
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
import { exportOPML, estimatePNG, pngDimensionsFromWorld, planPdfMultipage } from '../lib/io/exporters'
import { layoutTextBlock } from '../lib/scene/text'
import { requestInitialTitleSelection } from '../components/CanvasView'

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
