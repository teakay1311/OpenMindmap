import assert from 'node:assert/strict'
import { describe, expect, it, beforeEach } from 'bun:test'
import { LIMITS, newProjectDoc, newTopic, parseProjectJSON, type ProjectDocV3 } from '../lib/core/types'
import { collectRecoveryCandidates, generationAuxiliaryKey, loadUnprotectedSession, defaultSettings, loadProject, loadRegistry, metaFromDoc, pushTrash, isTrashRestorePending, retireVerifiedRestore, STORAGE_KEYS, trashList, visibleRegistry } from '../lib/storage/projects'
import { withStorageWrite } from '../lib/storage/persistence'
import {
  buildCatalogItems,
  buildMenuStateSnapshot,
  copySelection,
  pasteFromClipboard,
} from '../lib/core/menuCatalog'
import { mountNativeBridge } from '../lib/native/bridge'
import {
  useApp,
  inspectNativeCloseState,
  finalizeNativeCleanClose,
  commitAndFlushNativeClose,
  discardAndPrepareNativeClose,
  cancelNativeClose,
  effectiveSaveStatus,
} from '../lib/store'
import {
  EXPECTED_LOCAL_ORIGIN,
  exportWorkspaceReadonly,
  prepareWorkspaceExport,
  sha256Hex,
  validateTransferPackage,
  computePackageDigest,
  importWorkspaceTransactional,
  type StorageLike,
  type TransferJournalHooks,
  type TransferJournalState,
} from '../lib/transfer/workspaceTransfer'

function createMemoryStorage(initial: Record<string, string> = {}): StorageLike & { dump: () => Record<string, string> } {
  const map = new Map<string, string>(Object.entries(initial))
  return {
    get length() { return map.size },
    key(index: number) { return Array.from(map.keys())[index] ?? null },
    getItem(key: string) { return map.has(key) ? map.get(key)! : null },
    setItem(key: string, value: string) { map.set(key, String(value)) },
    removeItem(key: string) { map.delete(key) },
    dump() { return Object.fromEntries(map.entries()) },
  }
}

function setupBrowserGlobals(storage: StorageLike) {
  const listeners = new Map<string, Set<(e: unknown) => void>>()
  const winObj: Record<string, unknown> = {
    location: { origin: EXPECTED_LOCAL_ORIGIN },
    addEventListener(type: string, fn: (e: unknown) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type)!.add(fn)
    },
    removeEventListener(type: string, fn: (e: unknown) => void) {
      listeners.get(type)?.delete(fn)
    },
    dispatchEvent() { return true },
    matchMedia() { return { matches: false, addEventListener() {}, removeEventListener() {} } },
    __OMM_NATIVE_MACOS__: { platform: 'macos', appVersion: '0.2.1' },
    webkit: { messageHandlers: { ommMenuState: { postMessage() {} } } },
  }
  const bodyEl = {
    style: {},
    classList: { toggle() {} },
    appendChild() {},
  }
  const docObj = {
    documentElement: bodyEl,
    body: bodyEl,
    activeElement: null,
    visibilityState: 'visible',
    querySelector: () => null,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() { return true },
    createElement: () => ({ style: {}, click() {}, remove() {}, setAttribute() {}, getContext: () => ({
      font: '', textAlign: '', textBaseline: '', save() {}, restore() {},
      measureText: (text: string) => ({ width: text.length * 8, actualBoundingBoxAscent: 9, actualBoundingBoxDescent: 3, actualBoundingBoxLeft: 0, actualBoundingBoxRight: text.length * 8 }),
    }) }),
  }
  Object.defineProperty(globalThis, 'window', { value: winObj, writable: true, configurable: true })
  Object.defineProperty(globalThis, 'document', { value: docObj, writable: true, configurable: true })
  Object.defineProperty(globalThis, 'localStorage', { value: storage, writable: true, configurable: true })
  ;(globalThis as unknown as { MutationObserver: unknown }).MutationObserver = class {
    observe() {}
    disconnect() {}
  }
  ;(globalThis as unknown as { navigator: unknown }).navigator = {
    userAgent: 'BunTest',
    locks: {
      request: async (_name: string, _opts: unknown, cb?: () => unknown) => {
        const fn = typeof _opts === 'function' ? _opts : cb
        return await fn!()
      },
    },
  }
}

describe('macOS Menu Catalog & Bridge Guards', () => {
  let storage: ReturnType<typeof createMemoryStorage>

  beforeEach(() => {
    storage = createMemoryStorage()
    setupBrowserGlobals(storage)
    useApp.setState({
      hydrated: true,
      doc: null,
      generation: 1,
      persistedRaw: null,
      savedHash: null,
      saveStatus: 'none',
      saveError: null,
      past: [],
      future: [],
      selection: [],
      editor: null,
      crosslinkEditor: null,
      transitionBusy: false,
      leavePrompt: null,
      registry: [],
    })
  })

  it('native Copy accepts multiple roots while Cut stays single-root and Paste dispatches one forest', () => {
    const doc = newProjectDoc('Native forest')
    doc.topics.push(newTopic({ id: 'alpha', parent_id: doc.central_topic_id, order: 0, text: 'Alpha' }))
    doc.topics.push(newTopic({ id: 'beta', parent_id: doc.central_topic_id, order: 1, text: 'Beta' }))
    useApp.setState({ doc, generation: 22, selection: ['beta', 'alpha'], saveStatus: 'clean', settings: { ...defaultSettings(), autosaveEnabled: false } })
    const unmount = mountNativeBridge()
    try {
      const bridge = (window as unknown as { __ommBridge: NonNullable<Window['__ommBridge']> }).__ommBridge
      expect(bridge.getState().commands.A12.enabled).toBe(true)
      expect(bridge.getState().commands.EDIT_CUT.enabled).toBe(false)
      expect(bridge.executeCommand({ commandId: 'A12', requestId: 'forest-copy', expectedProjectGeneration: 22 }).handled).toBe(true)
      expect(bridge.getState().commands.EDIT_PASTE.enabled).toBe(true)
      useApp.getState().setSelection([doc.central_topic_id])
      expect(bridge.executeCommand({ commandId: 'EDIT_PASTE', requestId: 'forest-paste', expectedProjectGeneration: 22 }).handled).toBe(true)
      expect(useApp.getState().doc?.topics.length).toBe(5)
      expect(useApp.getState().past.length).toBe(1)
      expect(useApp.getState().editor).toBeNull()
    } finally { unmount() }
  })

  it('builds A01-A43 predicates, caps recent projects to 8, and deduplicates requestId', async () => {
    const doc = newProjectDoc('Dự án Tiếng Việt 🌳')
    doc.topics.push({
      id: 'c1', role: 'branch', parent_id: doc.central_topic_id, order: 0, text: 'Nhánh 1',
      collapsed: false, branch_side: 'auto', branch_color_seed: null, style: {}, branch_style_override: null,
      image: null, icon: null, checkbox: null, url: null, date: null, numbering: null, manual_position: null, notes: null,
    })
    const reg = Array.from({ length: 12 }, (_, i) => ({
      id: `p-${i}`,
      name: `Dự án ${i}`,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      revision: 1,
      lastOpened: new Date().toISOString(),
      nodeCount: 2,
    }))
    useApp.setState({
      doc,
      generation: 5,
      persistedRaw: JSON.stringify(doc),
      saveStatus: 'clean',
      registry: reg,
      selection: [doc.central_topic_id],
    })

    const snapCentral = buildMenuStateSnapshot('vs-1', useApp.getState())
    expect(snapCentral.recentProjects.length).toBe(8)
    expect(snapCentral.commands.A18.label).toBe('Thêm nhánh chính')
    expect(snapCentral.commands.A13.enabled).toBe(false)
    expect(snapCentral.commands.EDIT_CUT.enabled).toBe(false)
    expect(snapCentral.commands.A12.enabled).toBe(true)

    useApp.setState({ selection: ['c1'] })
    const snapChild = buildMenuStateSnapshot('vs-1', useApp.getState())
    expect(snapChild.commands.A18.label).toBe('Chủ đề ngang hàng')
    expect(snapChild.commands.A13.enabled).toBe(true)
    expect(snapChild.commands.EDIT_CUT.enabled).toBe(true)

    const unmount = mountNativeBridge()
    try {
      const bridge = (window as unknown as { __ommBridge: NonNullable<Window['__ommBridge']> }).__ommBridge
      const stale = bridge.executeCommand({ commandId: 'A30', requestId: 'r-stale', expectedProjectGeneration: 4 })
      expect(stale.ok).toBe(false)
      expect(stale.reason).toBe('stale_generation')

      const ok1 = bridge.executeCommand({ commandId: 'A30', requestId: 'r-1', expectedProjectGeneration: 5 })
      expect(ok1.ok).toBe(true)
      expect(ok1.handled).toBe(true)
      expect(useApp.getState().doc?.topics.find((t) => t.id === 'c1')?.checkbox).toBe(true)

      const dup = bridge.executeCommand({ commandId: 'A30', requestId: 'r-1', expectedProjectGeneration: 5 })
      expect(dup.deduplicated).toBe(true)
      expect(useApp.getState().doc?.topics.find((t) => t.id === 'c1')?.checkbox).toBe(true)

      // Copy + Paste branch
      copySelection(false)
      expect(buildMenuStateSnapshot('vs-1', useApp.getState()).commands.EDIT_PASTE.enabled).toBe(true)
      pasteFromClipboard()
      expect(useApp.getState().doc?.topics.length).toBe(3)
    } finally {
      unmount()
    }
  })

  it('handles native close save/discard/conflict while preserving lastProjectId', async () => {
    const doc = newProjectDoc('Bản đồ Lưu An Toàn')
    const raw = JSON.stringify(doc)
    storage.setItem(STORAGE_KEYS.project(doc.project_id), raw)
    storage.setItem(STORAGE_KEYS.registry, JSON.stringify([{
      id: doc.project_id, name: doc.name, createdAt: doc.created_at, updatedAt: doc.updated_at,
      revision: doc.document_revision, lastOpened: doc.updated_at, nodeCount: doc.topics.length,
    }]))
    storage.setItem(STORAGE_KEYS.settings, JSON.stringify({ lastProjectId: doc.project_id }))

    useApp.setState({
      doc,
      generation: 2,
      persistedRaw: raw,
      saveStatus: 'clean',
      camera: { x: 120, y: -45, zoom: 1.25 },
      settings: { ...useApp.getState().settings, lastProjectId: doc.project_id },
    })

    // 1. Clean close preserves lastProjectId and marks cleanShutdown
    expect(inspectNativeCloseState('close-test').decision).toBe('allow-clean')
    await finalizeNativeCleanClose('close-test')
    expect(storage.getItem(STORAGE_KEYS.cleanShutdown)).toBe('1')
    expect(JSON.parse(storage.getItem(STORAGE_KEYS.settings)!).lastProjectId).toBe(doc.project_id)
    expect(JSON.parse(storage.getItem(STORAGE_KEYS.session(doc.project_id))!).camera).toEqual({ x: 120, y: -45, zoom: 1.25 })

    // 2. Dirty inline editor prompts confirm-dirty -> Save commits + writes + clears journal + preserves lastProjectId
    storage.removeItem(STORAGE_KEYS.cleanShutdown)
    storage.setItem(STORAGE_KEYS.journal(doc.project_id), JSON.stringify({
      journal_schema_version: 1, project_id: doc.project_id, node_id: doc.central_topic_id, field: 'title',
      base_document_revision: 1, base_field_value: doc.name, draft_text: 'Tên Mới Đã Lưu', timestamp: new Date().toISOString(),
    }))
    useApp.setState({
      editor: { sessionId: 'close-test-editor', nodeId: doc.central_topic_id, field: 'title', baseText: doc.name, draft: 'Tên Mới Đã Lưu' },
      saveStatus: 'clean',
    })
    expect(inspectNativeCloseState('close-test').decision).toBe('confirm-dirty')
    const saveRes = await commitAndFlushNativeClose('close-test')
    expect(saveRes.ok).toBe(true)
    expect(storage.getItem(STORAGE_KEYS.cleanShutdown)).toBe('1')
    expect(storage.getItem(STORAGE_KEYS.journal(doc.project_id))).toBeNull()
    const savedDoc = JSON.parse(storage.getItem(STORAGE_KEYS.project(doc.project_id))!) as ProjectDocV3
    expect(savedDoc.topics[0].text).toBe('Tên Mới Đã Lưu')
    expect(JSON.parse(storage.getItem(STORAGE_KEYS.settings)!).lastProjectId).toBe(doc.project_id)

    // 3. Conflict blocks closing cleanly
    const curRaw = storage.getItem(STORAGE_KEYS.project(doc.project_id))!
    storage.setItem(STORAGE_KEYS.project(doc.project_id), curRaw.replace('Tên Mới Đã Lưu', 'Xung đột từ tab khác'))
    expect(inspectNativeCloseState('close-test').decision).toBe('conflict')

    // 4. Discard clears draft journal and keeps last saved raw + lastProjectId
    storage.setItem(STORAGE_KEYS.project(doc.project_id), curRaw)
    storage.setItem(STORAGE_KEYS.journal(doc.project_id), JSON.stringify({
      journal_schema_version: 1, project_id: doc.project_id, node_id: doc.central_topic_id, field: 'title',
      base_document_revision: savedDoc.document_revision, base_field_value: 'Tên Mới Đã Lưu',
      editor_session_id: 'close-test-editor', draft_text: 'Bỏ đi', timestamp: new Date().toISOString(),
    }))
    useApp.setState({
      persistedRaw: curRaw,
      saveStatus: 'dirty',
      editor: { sessionId: 'close-test-editor', nodeId: doc.central_topic_id, field: 'title', baseText: 'Tên Mới Đã Lưu', draft: 'Bỏ đi' },
    })
    expect(inspectNativeCloseState('close-test').decision).toBe('confirm-dirty')
    await discardAndPrepareNativeClose('close-test')
    expect(storage.getItem(STORAGE_KEYS.journal(doc.project_id))).toBeNull()
    expect(storage.getItem(STORAGE_KEYS.cleanShutdown)).toBe('1')
    expect(JSON.parse(storage.getItem(STORAGE_KEYS.settings)!).lastProjectId).toBe(doc.project_id)
    expect((JSON.parse(storage.getItem(STORAGE_KEYS.project(doc.project_id))!) as ProjectDocV3).topics[0].text).toBe('Tên Mới Đã Lưu')
    cancelNativeClose('close-test')
  })
  it('close tolerates only camera failure and rejects a changed document or editor while waiting', async () => {
    const doc = newProjectDoc('Native close')
    const raw = JSON.stringify(doc)
    const id = doc.project_id
    const projectKey = STORAGE_KEYS.project(id)
    const settingKey = STORAGE_KEYS.cleanShutdown
    storage.setItem(projectKey, raw)
    storage.setItem(STORAGE_KEYS.registry, JSON.stringify([{ id, storageEpoch: 'native-close-epoch' }]))
    useApp.setState({ doc, persistedRaw: raw, saveStatus: 'clean', registry: [{ id, storageEpoch: 'native-close-epoch' }] as ReturnType<typeof useApp.getState>['registry'] })
    const write = storage.setItem
    storage.setItem = (key, value) => {
      if (key === STORAGE_KEYS.session(id)) throw new Error('TEST_CAMERA_QUOTA')
      write(key, value)
    }
    expect(inspectNativeCloseState('camera-quota').decision).toBe('allow-clean')
    expect(await finalizeNativeCleanClose('camera-quota')).toMatchObject({ ok: true, sessionWarning: expect.any(String) })
    expect(storage.getItem(projectKey)).toBe(raw)
    expect(storage.getItem(settingKey)).toBe('1')
    storage.removeItem(settingKey)

    const external = structuredClone(doc)
    external.topics[0].text = 'New disk text'
    storage.setItem = (key, value) => {
      if (key === STORAGE_KEYS.session(id)) {
        write(projectKey, JSON.stringify(external))
        throw new Error('TEST_CAMERA_QUOTA')
      }
      write(key, value)
    }
    expect(inspectNativeCloseState('new-disk').decision).toBe('allow-clean')
    expect((await finalizeNativeCleanClose('new-disk')).ok).toBe(false)
    expect(storage.getItem(projectKey)).toBe(JSON.stringify(external))
    expect(storage.getItem(settingKey)).toBeNull()
    write(projectKey, raw)

    expect(inspectNativeCloseState('new-editor').decision).toBe('allow-clean')
    const close = finalizeNativeCleanClose('new-editor')
    useApp.setState({ editor: { sessionId: 'close-test-editor', nodeId: doc.central_topic_id, field: 'title', baseText: doc.name, draft: 'New editor text' } })
    expect((await close).ok).toBe(false)
    expect(useApp.getState().editor?.draft).toBe('New editor text')
    expect(storage.getItem(settingKey)).toBeNull()
  })

  it('discard keeps the window open until removal of the approved draft is verified', async () => {
    const doc = newProjectDoc('Discard on quota')
    const id = doc.project_id
    const raw = JSON.stringify(doc)
    const journalKey = STORAGE_KEYS.journal(id)
    storage.setItem(STORAGE_KEYS.project(id), raw)
    storage.setItem(STORAGE_KEYS.registry, JSON.stringify([{ id }]))
    useApp.setState({ doc, persistedRaw: raw, saveStatus: 'clean',
      editor: { sessionId: 'close-test-editor', nodeId: doc.central_topic_id, field: 'title', baseText: doc.name, draft: 'Approved draft' } })
    const journal = JSON.stringify({
      journal_schema_version: 1, project_id: id, node_id: doc.central_topic_id, field: 'title',
      base_document_revision: doc.document_revision, base_field_value: doc.name, editor_session_id: 'close-test-editor', draft_text: 'Approved draft',
    })
    storage.setItem(journalKey, journal)
    const write = storage.setItem
    storage.setItem = (key, value) => {
      if (key === STORAGE_KEYS.session(id)) throw new Error('TEST_CAMERA_QUOTA')
      write(key, value)
    }
    const remove = storage.removeItem
    storage.removeItem = key => { if (key !== journalKey) remove(key) }
    expect(inspectNativeCloseState('blocked-discard').decision).toBe('confirm-dirty')
    expect((await discardAndPrepareNativeClose('blocked-discard')).ok).toBe(false)
    expect(storage.getItem(journalKey)).toBe(journal)
    expect(storage.getItem(STORAGE_KEYS.cleanShutdown)).toBeNull()
    expect(useApp.getState().editor?.draft).toBe('Approved draft')

    storage.removeItem = remove
    expect(inspectNativeCloseState('allowed-discard').decision).toBe('confirm-dirty')
    expect(await discardAndPrepareNativeClose('allowed-discard')).toMatchObject({ ok: true, sessionWarning: expect.any(String) })
    expect(storage.getItem(journalKey)).toBeNull()
    expect(storage.getItem(STORAGE_KEYS.project(id))).toBe(raw)
  })
  it('discard clears a journal written by the approved editor before or during the confirmation', async () => {
    const doc = newProjectDoc('Discard session')
    const raw = JSON.stringify(doc)
    const key = STORAGE_KEYS.journal(doc.project_id)
    storage.setItem(STORAGE_KEYS.project(doc.project_id), raw)
    storage.setItem(STORAGE_KEYS.registry, JSON.stringify([{ id: doc.project_id }]))
    useApp.setState({ doc, persistedRaw: raw, saveStatus: 'clean' })
    useApp.getState().startEdit(doc.central_topic_id, 'title')
    useApp.getState().updateDraft('A')
    const firstEditor = useApp.getState().editor!
    expect(inspectNativeCloseState('late-draft').decision).toBe('confirm-dirty')
    expect(storage.getItem(key)).toBeNull()
    const waitForDraft = async () => {
      for (let n = 0; n < 50 && !storage.getItem(key); n++) await new Promise(resolve => setTimeout(resolve, 20))
      expect(JSON.parse(storage.getItem(key)!).editor_session_id).toBe(useApp.getState().editor?.sessionId)
    }
    await waitForDraft()
    expect((await discardAndPrepareNativeClose('late-draft')).ok).toBe(true)
    expect(storage.getItem(key)).toBeNull()

    useApp.getState().startEdit(doc.central_topic_id, 'title')
    useApp.getState().updateDraft('Previous autosaved draft')
    expect(useApp.getState().editor?.sessionId).not.toBe(firstEditor.sessionId)
    await waitForDraft()
    useApp.getState().updateDraft('Latest draft before debounce')
    expect(inspectNativeCloseState('older-draft').decision).toBe('confirm-dirty')
    expect((await discardAndPrepareNativeClose('older-draft')).ok).toBe(true)
    expect(storage.getItem(key)).toBeNull()
    expect(storage.getItem(STORAGE_KEYS.project(doc.project_id))).toBe(raw)
  })

  it('discard refuses a different editor journal arriving during camera save and keeps both drafts safe', async () => {
    const doc = newProjectDoc('Foreign draft')
    const id = doc.project_id
    const raw = JSON.stringify(doc)
    storage.setItem(STORAGE_KEYS.project(id), raw)
    storage.setItem(STORAGE_KEYS.registry, JSON.stringify([{ id }]))
    useApp.setState({ doc, persistedRaw: raw, saveStatus: 'clean' })
    useApp.getState().startEdit(doc.central_topic_id, 'title')
    useApp.getState().updateDraft('Current unsaved text')
    expect(inspectNativeCloseState('different-writer').decision).toBe('confirm-dirty')
    const journalKey = STORAGE_KEYS.journal(id)
    const foreign = JSON.stringify({
      journal_schema_version: 1, editor_session_id: 'other-editor', project_id: id, node_id: doc.central_topic_id,
      field: 'title', base_document_revision: doc.document_revision, base_field_value: doc.name,
      draft_text: 'Current unsaved text', timestamp: new Date().toISOString(),
    })
    const write = storage.setItem
    storage.setItem = (key, value) => {
      if (key === STORAGE_KEYS.session(id)) write(journalKey, foreign)
      write(key, value)
    }
    expect((await discardAndPrepareNativeClose('different-writer')).ok).toBe(false)
    expect(storage.getItem(STORAGE_KEYS.cleanShutdown)).toBeNull()
    expect(storage.getItem(journalKey)).toBe(foreign)
    expect(useApp.getState().editor?.draft).toBe('Current unsaved text')
    await new Promise(resolve => setTimeout(resolve, 550))
    expect(storage.getItem(journalKey)).toBe(foreign)
    expect(storage.getItem(STORAGE_KEYS.project(id))).toBe(raw)
  })
  it.each(['foreign journal', 'own journal', 'journal disabled', 'old request', 'different generation', 'different epoch', 'different editor'])(
    'cancelling close handles a reverted editor with %s', async (scenario) => {
      const doc = newProjectDoc('Reverted editor')
      const id = doc.project_id
      const raw = JSON.stringify(doc)
      const key = STORAGE_KEYS.journal(id)
      const meta = metaFromDoc(doc)
      storage.setItem(STORAGE_KEYS.project(id), raw)
      storage.setItem(STORAGE_KEYS.registry, JSON.stringify([meta]))
      useApp.setState({
        doc, persistedRaw: raw, registry: [meta], saveStatus: 'clean', _journalTimer: null,
        settings: { ...defaultSettings(), autosaveEnabled: false, draftJournalEnabled: true },
      })
      expect(useApp.getState().renameProject('Pending project rename')).toBe(true)
      useApp.getState().startEdit(doc.central_topic_id, 'title')
      const editor = useApp.getState().editor!
      const baseline = JSON.stringify({
        journal_schema_version: 1, project_id: id, node_id: editor.nodeId, field: editor.field,
        base_document_revision: doc.document_revision, base_field_value: editor.baseText,
        editor_session_id: scenario === 'own journal' ? editor.sessionId : 'other-editor',
        draft_text: 'Previously journaled text', timestamp: new Date().toISOString(),
      })
      storage.setItem(key, baseline)
      const originalTimeout = globalThis.setTimeout
      const callbacks = new Map<ReturnType<typeof setTimeout>, () => void>()
      const writes: string[] = []
      const setItem = storage.setItem
      storage.setItem = (name, value) => {
        if (name === key) writes.push(value)
        setItem(name, value)
      }
      globalThis.setTimeout = ((callback: () => void, ms?: number) => {
        if (ms !== 500) return originalTimeout(callback, ms)
        const timer = originalTimeout(() => {}, 30_000)
        callbacks.set(timer, callback)
        return timer
      }) as typeof setTimeout

      const requestId = 'reverted-editor-close'
      try {
        useApp.getState().updateDraft('Temporary text')
        useApp.getState().updateDraft(editor.baseText)
        const oldTimer = useApp.getState()._journalTimer!
        expect(callbacks.has(oldTimer)).toBe(true)
        expect(inspectNativeCloseState(requestId).decision).toBe('confirm-dirty')
        const st = useApp.getState()
        if (scenario === 'journal disabled') useApp.setState({ settings: { ...st.settings, draftJournalEnabled: false } })
        if (scenario === 'different generation') useApp.setState({ generation: st.generation + 1 })
        if (scenario === 'different epoch') useApp.setState({ registry: [{ ...meta, storageEpoch: 'replacement-epoch' }] })
        if (scenario === 'different editor') useApp.setState({ editor: { ...st.editor!, sessionId: 'new-editor' } })

        const beforeCancel = useApp.getState()
        const invalid = scenario === 'old request' || scenario.startsWith('different')
        expect(cancelNativeClose(scenario === 'old request' ? 'old-close' : requestId)).toEqual({ ok: true })
        const currentTimer = useApp.getState()._journalTimer
        if (invalid) {
          expect(currentTimer).toBe(oldTimer)
          expect(writes).toEqual([])
          expect(storage.getItem(key)).toBe(baseline)
        } else {
          // Exercise a callback that was already queued to run before Cancel replaced or cleared it.
          callbacks.get(oldTimer)!()
          await withStorageWrite(() => {})
          if (scenario === 'journal disabled') {
            expect(useApp.getState()._journalTimer).toBeNull()
            expect(writes).toEqual([])
            expect(storage.getItem(key)).toBe(baseline)
          } else {
            expect(currentTimer).not.toBeNull()
            expect(currentTimer).not.toBe(oldTimer)
            expect(useApp.getState()._journalTimer).toBe(currentTimer)
            expect(writes).toEqual([])
            callbacks.get(currentTimer!)!()
            await withStorageWrite(() => {})
            if (scenario === 'own journal') {
              expect(writes).toHaveLength(1)
              expect(JSON.parse(storage.getItem(key)!)).toMatchObject({
                draft_text: editor.baseText, editor_session_id: editor.sessionId,
              })
            } else {
              expect(writes).toEqual([])
              expect(storage.getItem(key)).toBe(baseline)
            }
            expect(useApp.getState()._journalTimer).toBeNull()
          }
        }
        expect(useApp.getState().editor).toBe(beforeCancel.editor)
        expect(useApp.getState().doc).toBe(beforeCancel.doc)
        expect(useApp.getState().saveStatus).toBe('dirty')
        expect(storage.getItem(STORAGE_KEYS.project(id))).toBe(raw)
        expect(storage.getItem(STORAGE_KEYS.cleanShutdown)).toBeNull()
      } finally {
        globalThis.setTimeout = originalTimeout
        for (const timer of callbacks.keys()) clearTimeout(timer)
        useApp.setState({ _journalTimer: null })
        cancelNativeClose(requestId)
      }
    },
  )

  it.each(['discard', 'cancel before timer', 'cancel after delayed enqueue', 'cancel after enqueue', 'expired discard'])(
    'a queued draft preserves a different session on %s', async (scenario) => {
      const doc = newProjectDoc('Deferred native journal')
      const id = doc.project_id
      const raw = JSON.stringify(doc)
      const key = STORAGE_KEYS.journal(id)
      storage.setItem(STORAGE_KEYS.project(id), raw)
      storage.setItem(STORAGE_KEYS.registry, JSON.stringify([{ id }]))
      useApp.setState({ doc, persistedRaw: raw, saveStatus: 'clean' })

      const locks = navigator.locks
      const request = locks.request
      let tail = Promise.resolve()
      let release!: () => void
      let queued = 0
      locks.request = ((_name: string, _options: LockOptions, action: LockGrantedCallback) => {
        queued++
        const result = tail.then(() => action(null))
        tail = result.then(() => {}, () => {})
        return result
      }) as LockManager['request']
      const foreign = JSON.stringify({
        journal_schema_version: 1, editor_session_id: 'different-session', project_id: id, node_id: doc.central_topic_id,
        field: 'title', base_document_revision: doc.document_revision, draft_text: 'Other session', timestamp: new Date().toISOString(),
      })
      const now = performance.now
      const hold = withStorageWrite(() => new Promise<void>(resolve => { release = resolve }))
      await Promise.resolve()
      try {
        const other = withStorageWrite(() => storage.setItem(key, foreign))
        useApp.getState().startEdit(doc.central_topic_id, 'title')
        useApp.getState().updateDraft('Current session')
        const requestId = 'queued-foreign'
        const cancelBeforeTimer = scenario === 'cancel before timer'
        const inspectBeforeEnqueue = cancelBeforeTimer || scenario === 'cancel after delayed enqueue'
        if (inspectBeforeEnqueue) expect(inspectNativeCloseState(requestId).decision).toBe('confirm-dirty')
        if (cancelBeforeTimer) expect(cancelNativeClose(requestId).ok).toBe(true)
        for (let n = 0; n < 50 && queued < 3; n++) await new Promise(resolve => setTimeout(resolve, 20))
        expect(queued).toBe(3)
        if (!inspectBeforeEnqueue) expect(inspectNativeCloseState(requestId).decision).toBe('confirm-dirty')
        expect(storage.getItem(key)).toBeNull()
        const cancelling = scenario.startsWith('cancel')
        const discard = cancelling ? null : discardAndPrepareNativeClose(requestId)
        if (cancelling && !cancelBeforeTimer) expect(cancelNativeClose(requestId).ok).toBe(true)
        if (scenario === 'expired discard') performance.now = () => now.call(performance) + 6000
        release()
        await other
        await tail
        if (discard) expect((await discard).ok).toBe(false)
        expect(storage.getItem(key)).toBe(foreign)
        expect(useApp.getState().editor?.draft).toBe('Current session')
        expect(storage.getItem(STORAGE_KEYS.cleanShutdown)).toBeNull()
        // The resumed timer must still leave the other session's journal intact.
        await new Promise(resolve => setTimeout(resolve, 550))
        await withStorageWrite(() => expect(storage.getItem(key)).toBe(foreign))
        expect(storage.getItem(STORAGE_KEYS.project(id))).toBe(raw)
      } finally {
        release()
        await hold
        await tail
        performance.now = now
        locks.request = request
      }
    },
  )
})

function createMemoryJournal(): TransferJournalHooks & { state: () => TransferJournalState | null } {
  let journal: TransferJournalState | null = null
  return {
    state: () => journal,
    async getState() { return journal },
    async prepareRollback(_transferId, pending) {
      if (!journal) return { ok: false, error: 'Missing' }
      if (journal.version === 4) return { ok: true }
      const scope = pending.removeCleanShutdown ? [...pending.keys, STORAGE_KEYS.cleanShutdown] : pending.keys
      const removals = journal.rollbackPending ? Object.fromEntries(scope.map(key => [key, 'intent' as const])) : {}
      journal.version = 4
      journal.rollbackPending = { ...pending, removals }
      return { ok: true }
    },
    async recordRollbackKey(transferId, key, phase) {
      const pending = journal?.rollbackPending
      if (journal?.transferId !== transferId || !pending?.removals
        || !(pending.keys.includes(key) || pending.removeCleanShutdown && key === STORAGE_KEYS.cleanShutdown)
        || phase === 'intent' && pending.removals[key] === 'absent') return { ok: false, error: 'Not active' }
      pending.removals[key] = phase
      return { ok: true }
    },
    async prepareFinalFlag() {
      if (!journal) return { ok: false, error: 'Missing' }
      journal.finalFlagOwned = true
      return { ok: true }
    },
    async beginOrResume(packageSha256, totalKeys, replaceLegacyId) {
      if (journal?.status === 'completed') return { ok: false, error: 'Already completed' }
      if (journal?.status === 'in_progress' && journal.transferId !== replaceLegacyId) {
        if (journal.packageSha256 !== packageSha256) return { ok: false, error: 'Mismatch' }
        return { ok: true }
      }
      journal = {
        version: 2, transferId: crypto.randomUUID(), packageSha256, status: 'in_progress',
        startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        completedKeys: [], keyDigests: {}, totalKeys, lastError: null,
      }
      return { ok: true }
    },
    async blockIntent(_transferId, key) {
      if (!journal) return { ok: false, error: 'Missing' }
      journal.blockedKey = key
      return { ok: true }
    },
    async prepareKey(intent) {
      if (!journal || journal.transferId !== intent.transferId) return { ok: false, error: 'Not active' }
      journal.pendingKey = intent
      return { ok: true }
    },
    async markKey(intent) {
      if (!journal || journal.pendingKey?.key !== intent.key || journal.pendingKey.sha256 !== intent.sha256) {
        return { ok: false, error: 'Not active' }
      }
      journal.completedKeys.push(intent.key)
      journal.keyDigests[intent.key] = intent.sha256
      delete journal.pendingKey
      return { ok: true }
    },
    async complete() {
      if (!journal) return { ok: false, error: 'Missing' }
      journal.status = 'completed'
      return { ok: true }
    },
    async rollback(_transferId, reason) {
      if (journal) {
        journal.status = 'rolled_back'
        journal.lastError = reason
        delete journal.rollbackPending
        delete journal.finalFlagOwned
        delete journal.pendingKey
      }
      return { ok: true }
    },
  }
}

function transferProject(id: string, name: string): string {
  return JSON.stringify({ ...newProjectDoc(name), project_id: id })
}

describe('Workspace Transfer v1 Integrity, Resume & Rollback', () => {
  it('P2 gap transfer preserves stored-compatible overflow raw without using import preflight', async () => {
    const doc = newProjectDoc('Stored gap transfer'); doc.layout.kind = 'logic'; doc.layout.level_gap = 1e308
    let parent = doc.central_topic_id
    for (let i = 0; i < 5; i++) { const t = newTopic({ id: `transfer-gap-${i}`, parent_id: parent, text: 'Child' }); doc.topics.push(t); parent = t.id }
    const raw = JSON.stringify(doc)
    const source = createMemoryStorage({ [STORAGE_KEYS.project(doc.project_id)]: raw, [STORAGE_KEYS.registry]: JSON.stringify([metaFromDoc(doc)]) })
    setupBrowserGlobals(source)
    const before = source.dump(), pkg = await exportWorkspaceReadonly(source, EXPECTED_LOCAL_ORIGIN)
    expect((await validateTransferPackage(JSON.stringify(pkg), EXPECTED_LOCAL_ORIGIN)).ok).toBe(true)
    const target = createMemoryStorage()
    expect((await importWorkspaceTransactional(pkg, target, createMemoryJournal())).ok).toBe(true)
    expect(target.getItem(STORAGE_KEYS.project(doc.project_id))).toBe(raw)
    expect(source.dump()).toEqual(before)
    const { buildImportPreview } = await import('../lib/io/importers')
    expect(() => buildImportPreview('new-file.json', raw)).toThrow(/hình học/)
  })
  it('T01 + T02: read-only export, SHA-256 tamper guard, non-empty guard, interrupt+resume, and cancel rollback', async () => {
    const doc = newProjectDoc('Dự án Nguồn 🚀')
    const trashed = newProjectDoc('Thùng rác cũ')
    const sourceStorage = createMemoryStorage({
      [STORAGE_KEYS.registry]: JSON.stringify([{ id: doc.project_id, name: doc.name, createdAt: doc.created_at, updatedAt: doc.updated_at, revision: 1, lastOpened: doc.updated_at, nodeCount: 1 }]),
      [STORAGE_KEYS.settings]: JSON.stringify({ lastProjectId: doc.project_id }),
      [STORAGE_KEYS.project(doc.project_id)]: JSON.stringify(doc),
      [STORAGE_KEYS.backup(doc.project_id)]: JSON.stringify([{ rev: doc.document_revision, json: JSON.stringify(doc) }]),
      [STORAGE_KEYS.journal(doc.project_id)]: JSON.stringify({ journal_schema_version: 1, project_id: doc.project_id, node_id: doc.central_topic_id, field: 'title', base_document_revision: 1, draft_text: 'Draft Recovery', timestamp: new Date().toISOString() }),
      [STORAGE_KEYS.session(doc.project_id)]: JSON.stringify({ camera: { x: 42, y: 84, zoom: 1.5 } }),
      [STORAGE_KEYS.trash]: JSON.stringify([{ id: trashed.project_id, name: trashed.name, deletedAt: new Date().toISOString(), doc: trashed }]),
    })
    setupBrowserGlobals(sourceStorage)

    const pkg = await exportWorkspaceReadonly(sourceStorage, EXPECTED_LOCAL_ORIGIN)
    expect(pkg.format).toBe('openmindmap-workspace-transfer')
    expect(pkg.cleanShutdown).toBeNull()
    expect(pkg.summary.projects).toBe(1)
    expect(pkg.summary.journals).toBe(1)
    expect(pkg.summary.trashCount).toBe(1)
    expect(sourceStorage.getItem(STORAGE_KEYS.cleanShutdown)).toBeNull() // read-only: did not mutate source

    // 1. Corrupt SHA-256 detection
    const tampered = JSON.parse(JSON.stringify(pkg)) as typeof pkg
    tampered.entries[0].value = tampered.entries[0].value + ' '
    const tamperRes = await validateTransferPackage(JSON.stringify(tampered), EXPECTED_LOCAL_ORIGIN)
    expect(tamperRes.ok).toBe(false)
    if (!tamperRes.ok) expect(tamperRes.code).toBe('digest_mismatch')

    // 2. Non-empty target rejected cleanly
    const nonEmptyTarget = createMemoryStorage({ [STORAGE_KEYS.registry]: '[{"id":"x"}]' })
    const j1 = createMemoryJournal()
    const nonEmptyRes = await importWorkspaceTransactional(pkg, nonEmptyTarget, j1)
    expect(nonEmptyRes.ok).toBe(false)
    expect(nonEmptyRes.code).toBe('non_empty_target')
    expect(nonEmptyTarget.getItem(STORAGE_KEYS.registry)).toBe('[{"id":"x"}]')

    // 3. Interrupt mid-transfer -> Resume completes cleanly
    const targetStorage = createMemoryStorage()
    const j2 = createMemoryJournal()
    const interrupted = await importWorkspaceTransactional(pkg, targetStorage, j2, {
      shouldAbortBeforeKey: (_k, count) => (count === 3 ? 'interrupt' : false),
    })
    expect(interrupted.ok).toBe(false)
    expect(interrupted.code).toBe('interrupted')
    expect(j2.state()?.status).toBe('in_progress')
    expect(j2.state()?.completedKeys.length).toBe(3)

    const resumed = await importWorkspaceTransactional(pkg, targetStorage, j2)
    expect(resumed.ok).toBe(true)
    expect(resumed.resumedFromKeys).toBe(3)
    expect(resumed.writtenKeys).toBe(pkg.entries.length - 3)
    expect(j2.state()?.status).toBe('completed')
    expect(targetStorage.getItem(STORAGE_KEYS.cleanShutdown)).toBeNull()
    expect(targetStorage.getItem(STORAGE_KEYS.journal(doc.project_id))).toContain('Draft Recovery')

    // 4. Already-completed guard
    const replay = await importWorkspaceTransactional(pkg, targetStorage, j2)
    expect(replay.ok).toBe(false)
    expect(replay.code).toBe('already_completed')

    // 5. Cancel rollback leaves target completely clean
    const cancelTarget = createMemoryStorage()
    const j3 = createMemoryJournal()
    const cancelled = await importWorkspaceTransactional(pkg, cancelTarget, j3, {
      shouldAbortBeforeKey: (_k, count) => (count === 2 ? 'cancel' : false),
    })
    expect(cancelled.ok).toBe(false)
    expect(cancelled.code).toBe('cancelled')
    expect(cancelled.rolledBackKeys).toBe(2)
    expect(Object.keys(cancelTarget.dump())).toEqual([])
    expect(j3.state()?.status).toBe('rolled_back')
  })
})


it('transfer resumes the unacknowledged next key and rejects a different value', async () => {
  const clean = STORAGE_KEYS.cleanShutdown
  const a = STORAGE_KEYS.project('a')
  const b = STORAGE_KEYS.project('b')
  const projectA = transferProject('a', 'project A')
  const source = createMemoryStorage({ [a]: projectA, [b]: transferProject('b', 'project B'), [clean]: '1' })
  const pkg = await exportWorkspaceReadonly(source, EXPECTED_LOCAL_ORIGIN)
  const journal = createMemoryJournal()
  const target = createMemoryStorage()
  await journal.beginOrResume(pkg.digestSha256, pkg.entries.length)
  target.setItem(a, 'foreign value')
  expect((await importWorkspaceTransactional(pkg, target, journal)).code).toBe('non_empty_target')
  expect(target.dump()).toEqual({ [a]: 'foreign value' })
  target.setItem(a, projectA)
  expect((await importWorkspaceTransactional(pkg, target, journal)).code).toBe('non_empty_target')
  expect(journal.state()?.completedKeys).toEqual([])
  target.removeItem(a)
  const entry = pkg.entries.find(entry => entry.key === a)!
  await journal.prepareKey({ transferId: journal.state()!.transferId, key: a, sha256: entry.sha256 })
  target.setItem(a, entry.value)
  const result = await importWorkspaceTransactional(pkg, target, journal)
  expect(result.ok).toBe(true)
  expect(result.resumedFromKeys).toBe(1)
  expect(result.writtenKeys).toBe(1)
  expect(target.dump()).toEqual(source.dump())
})

it('transfer persists rollback intent and resumes cleanup after a removal fails', async () => {
  const clean = STORAGE_KEYS.cleanShutdown
  const a = STORAGE_KEYS.project('a')
  const b = STORAGE_KEYS.project('b')
  const foreign = 'unrelated'
  const projectA = transferProject('a', 'project A')
  const source = createMemoryStorage({ [a]: projectA, [b]: transferProject('b', 'project B'), [clean]: '1' })
  const pkg = await exportWorkspaceReadonly(source, EXPECTED_LOCAL_ORIGIN)
  const journal = createMemoryJournal()
  const target = createMemoryStorage({ [foreign]: 'keep' })
  const write = target.setItem
  target.setItem = (key, value) => {
    if (key === clean) throw new Error('TEST_FLAG_QUOTA')
    write(key, value)
  }
  const remove = target.removeItem
  target.removeItem = key => {
    if (key === a) throw new Error('TEST_ROLLBACK_REMOVE')
    remove(key)
  }
  const failed = await importWorkspaceTransactional(pkg, target, journal)
  expect(failed.code).toBe('rollback_pending')
  expect(journal.state()?.rollbackPending?.keys).toEqual([a, b])
  expect(journal.state()?.status).toBe('in_progress')
  expect(target.dump()).toEqual({ [foreign]: 'keep', [a]: projectA })
  target.setItem = write
  target.removeItem = remove
  target.setItem(a, 'external edit')
  expect((await importWorkspaceTransactional(pkg, target, journal)).code).toBe('rollback_pending')
  expect(target.getItem(a)).toBe('external edit')
  target.setItem(a, projectA)
  expect((await importWorkspaceTransactional(pkg, target, journal)).code).toBe('rollback_pending')
  expect(target.getItem(a)).toBe(projectA)
  target.removeItem(a)
  expect((await importWorkspaceTransactional(pkg, target, journal)).code).toBe('write_verify_failed')
  expect(journal.state()?.status).toBe('rolled_back')
  expect(target.dump()).toEqual({ [foreign]: 'keep' })
  expect((await importWorkspaceTransactional(pkg, target, journal)).ok).toBe(true)
  expect(target.dump()).toEqual({ [foreign]: 'keep', ...source.dump() })
})

it('transfer reconciles a lost completion reply against the exact stored package', async () => {
  const project = STORAGE_KEYS.project('note')
  const source = createMemoryStorage({ [project]: transferProject('note', 'note') })
  const pkg = await exportWorkspaceReadonly(source, EXPECTED_LOCAL_ORIGIN)
  const journal = createMemoryJournal()
  const complete = journal.complete
  journal.complete = async args => {
    await complete(args)
    throw new Error('TEST_LOST_REPLY')
  }
  const target = createMemoryStorage()
  expect((await importWorkspaceTransactional(pkg, target, journal)).ok).toBe(true)
  expect(target.dump()).toEqual(source.dump())
  const verified = await importWorkspaceTransactional(pkg, target, journal)
  expect(verified.code).toBe('already_completed')
  expect(verified.verifiedComplete).toBe(true)
  target.setItem(project, 'edited')
  expect((await importWorkspaceTransactional(pkg, target, journal)).verifiedComplete).toBe(false)
  expect(target.getItem(project)).toBe('edited')
})

it('transfer leaves a nonempty target and journal untouched before beginning, including legacy state', async () => {
  const a = STORAGE_KEYS.project('identical')
  const clean = STORAGE_KEYS.cleanShutdown
  const existing = transferProject('identical', 'existing bytes')
  const source = createMemoryStorage({ [a]: existing, [clean]: '1' })
  const pkg = await exportWorkspaceReadonly(source, EXPECTED_LOCAL_ORIGIN)
  const journal = createMemoryJournal()
  const target = createMemoryStorage({ [a]: existing })
  expect((await importWorkspaceTransactional(pkg, target, journal)).code).toBe('non_empty_target')
  expect(journal.state()).toBeNull()
  expect(target.dump()).toEqual({ [a]: existing })
  target.removeItem(a)
  target.setItem(clean, '1')
  expect((await importWorkspaceTransactional(pkg, target, journal)).code).toBe('non_empty_target')
  expect(journal.state()).toBeNull()
  target.removeItem(clean)

  await journal.beginOrResume(pkg.digestSha256, pkg.entries.length)
  const legacy = journal.state()!
  legacy.version = 1
  target.setItem(a, existing)
  expect((await importWorkspaceTransactional(pkg, target, journal)).code).toBe('resume_integrity_failed')
  expect(journal.state()).toBe(legacy)
  expect(target.dump()).toEqual({ [a]: existing })
  target.removeItem(a)
  expect((await importWorkspaceTransactional(pkg, target, journal)).ok).toBe(true)
  expect(journal.state()?.version).toBe(2)
  expect(journal.state()?.transferId).not.toBe(legacy.transferId)
  expect(target.dump()).toEqual(source.dump())
})

it('transfer reconciles lost begin, prepare, ACK, and clean-flag replies by reading durable state', async () => {
  const a = STORAGE_KEYS.project('reply-loss')
  const source = createMemoryStorage({ [a]: transferProject('reply-loss', 'written one time'), [STORAGE_KEYS.cleanShutdown]: '1' })
  const pkg = await exportWorkspaceReadonly(source, EXPECTED_LOCAL_ORIGIN)
  const target = createMemoryStorage()
  const journal = createMemoryJournal()
  const begin = journal.beginOrResume
  const prepareKey = journal.prepareKey
  const markKey = journal.markKey
  const prepareFinalFlag = journal.prepareFinalFlag
  const simulateLostReply = () => { throw new Error('TEST_LOST_REPLY') }
  journal.beginOrResume = async (...args) => { await begin(...args); return simulateLostReply() }
  journal.prepareKey = async (...args) => { await prepareKey(...args); return simulateLostReply() }
  journal.markKey = async (...args) => { await markKey(...args); return simulateLostReply() }
  journal.prepareFinalFlag = async (...args) => { await prepareFinalFlag(...args); return simulateLostReply() }
  expect(await importWorkspaceTransactional(pkg, target, journal)).toMatchObject({ ok: true, writtenKeys: 1 })
  expect(journal.state()?.pendingKey).toBeUndefined()
  expect(journal.state()?.completedKeys).toEqual([a])
  expect(target.dump()).toEqual(source.dump())
})

it('transfer keeps data that appears after reservation and refuses to claim equal bytes on retry', async () => {
  const key = STORAGE_KEYS.project('external-write')
  const sameBytes = transferProject('external-write', 'same bytes')
  const source = createMemoryStorage({ [key]: sameBytes })
  const pkg = await exportWorkspaceReadonly(source, EXPECTED_LOCAL_ORIGIN)
  const target = createMemoryStorage()
  const journal = createMemoryJournal()
  const prepare = journal.prepareKey
  journal.prepareKey = async intent => {
    const result = await prepare(intent)
    target.setItem(key, sameBytes)
    return result
  }
  expect((await importWorkspaceTransactional(pkg, target, journal)).code).toBe('non_empty_target')
  expect(journal.state()?.blockedKey).toBe(key)
  expect((await importWorkspaceTransactional(pkg, target, journal)).code).toBe('non_empty_target')
  expect(journal.state()?.completedKeys).toEqual([])
  expect(target.dump()).toEqual(source.dump())
})

it('C3 rolls back owned keys even when a mismatched value is retained, then resumes safely', async () => {
  const a = STORAGE_KEYS.project('a'), b = STORAGE_KEYS.project('b')
  const source = createMemoryStorage({ [a]: transferProject('a', 'A'), [b]: transferProject('b', 'B') })
  const pkg = await exportWorkspaceReadonly(source, EXPECTED_LOCAL_ORIGIN)
  const target = createMemoryStorage()
  const write = target.setItem
  target.setItem = (key, value) => write(key, key === b ? 'foreign-or-uncertain' : value)
  const journal = createMemoryJournal()
  expect((await importWorkspaceTransactional(pkg, target, journal)).code).toBe('rollback_pending')
  expect(target.dump()).toEqual({ [b]: 'foreign-or-uncertain' })
  target.removeItem(b)
  target.setItem = write
  expect((await importWorkspaceTransactional(pkg, target, journal)).code).toBe('write_verify_failed')
  expect((await importWorkspaceTransactional(pkg, target, journal)).ok).toBe(true)
  expect(target.dump()).toEqual(source.dump())
})

it('H15 derives the transfer summary and rejects a project under a different key', async () => {
  const doc = newProjectDoc('Package')
  const raw = JSON.stringify(doc)
  const pkg = await exportWorkspaceReadonly(createMemoryStorage({ [STORAGE_KEYS.project(doc.project_id)]: raw }), EXPECTED_LOCAL_ORIGIN)
  const validated = await validateTransferPackage(JSON.stringify({ ...pkg, summary: null }), EXPECTED_LOCAL_ORIGIN)
  expect(validated.ok && validated.pkg.summary.projects).toBe(1)
  const mismatch = await exportWorkspaceReadonly(createMemoryStorage({ [STORAGE_KEYS.project('another-id')]: raw }), EXPECTED_LOCAL_ORIGIN)
  expect(await validateTransferPackage(JSON.stringify(mismatch), EXPECTED_LOCAL_ORIGIN)).toMatchObject({ ok: false, code: 'invalid_format' })
})

it('R5 a package from an interrupted deletion imports byte-for-byte, then restores a single linked project', async () => {
  const doc = newProjectDoc('Partial deletion')
  const source = createMemoryStorage({
    [STORAGE_KEYS.project(doc.project_id)]: JSON.stringify(doc),
    [STORAGE_KEYS.registry]: JSON.stringify([metaFromDoc(doc)]),
  })
  setupBrowserGlobals(source)
  useApp.setState({ doc: null, generation: 401, leavePrompt: null, transitionBusy: false, editor: null, crosslinkEditor: null })
  const write = source.setItem
  source.setItem = (key, value) => {
    if (key === STORAGE_KEYS.registry) throw new Error('QA registry write refused')
    write(key, value)
  }
  useApp.getState().deleteProject(doc.project_id)
  expect(await useApp.getState().confirm?.onOk()).toBe(false)
  source.setItem = write
  const original = source.dump()
  const pkg = await exportWorkspaceReadonly(source, EXPECTED_LOCAL_ORIGIN)
  const result = await validateTransferPackage(JSON.stringify(pkg))
  if (!result.ok) throw new Error(result.message)
  expect(source.dump()).toEqual(original)
  expect(result.pkg.digestSha256).toBe(pkg.digestSha256)
  const mismatched = createMemoryStorage(original)
  const badItem = JSON.parse(original[STORAGE_KEYS.trash])[0]
  mismatched.setItem(STORAGE_KEYS.trash, JSON.stringify([{ ...badItem, sourceStorageEpoch: 'another-epoch' }]))
  expect(await validateTransferPackage(JSON.stringify(await exportWorkspaceReadonly(mismatched, EXPECTED_LOCAL_ORIGIN)))).toMatchObject({ ok: false })
  const legacy = createMemoryStorage(original)
  legacy.setItem(STORAGE_KEYS.trash, JSON.stringify([{ ...badItem, sourceStorageEpoch: undefined }]))
  expect(await validateTransferPackage(JSON.stringify(await exportWorkspaceReadonly(legacy, EXPECTED_LOCAL_ORIGIN)))).toMatchObject({ ok: true })
  const target = createMemoryStorage()
  expect(await importWorkspaceTransactional(result.pkg, target, createMemoryJournal())).toMatchObject({ ok: true })
  expect(target.dump()).toEqual(original)
  setupBrowserGlobals(target)
  expect(visibleRegistry(loadRegistry())).toEqual([])
  expect(await useApp.getState().restoreTrash(trashList()[0])).toBe(true)
  expect(loadRegistry().map(meta => meta.id)).toEqual([doc.project_id])
  expect(loadProject(doc.project_id)?.topics).toEqual(doc.topics)
  expect(trashList()).toEqual([])
})

it('R2 Transfer validates an existing deep workspace without truncating its topology', async () => {
  const doc = newProjectDoc('Legacy depth')
  let parent = doc.central_topic_id
  for (let depth = 1; depth <= LIMITS.depth; depth++) {
    const id = 'link-' + depth
    doc.topics.push(newTopic({ id, parent_id: parent, text: id }))
    parent = id
  }
  const storage = createMemoryStorage({
    [STORAGE_KEYS.project(doc.project_id)]: JSON.stringify(doc),
    [STORAGE_KEYS.registry]: JSON.stringify([metaFromDoc(doc)]),
  })
  const pkg = await exportWorkspaceReadonly(storage, EXPECTED_LOCAL_ORIGIN)
  const validated = await validateTransferPackage(JSON.stringify(pkg))
  expect(validated).toMatchObject({ ok: true, pkg: { entries: pkg.entries, digestSha256: pkg.digestSha256 } })
})

it('R5 rejects both versions of a mismatched restore and only rolls back the matching interrupted transfer', async () => {
  const doc = newProjectDoc('Original restore')
  const unrelated = { ...doc, name: 'Unrelated project', created_at: '2001-01-01T00:00:00.000Z' }
  const marker = { id: doc.project_id, name: doc.name, doc, deletedAt: doc.created_at,
    restoreId: doc.project_id, restoreEpoch: 'restore-identity', restorePrepared: true }
  const projectKey = STORAGE_KEYS.project(doc.project_id)
  const source = createMemoryStorage({
    [projectKey]: JSON.stringify(unrelated),
    [STORAGE_KEYS.registry]: '[]',
    [STORAGE_KEYS.trash]: JSON.stringify([marker]),
  })
  setupBrowserGlobals(source)
  useApp.setState({ doc: null, transitionBusy: false, leavePrompt: null, crosslinkEditor: null })
  const validateSource = async () => validateTransferPackage(JSON.stringify(await exportWorkspaceReadonly(source, EXPECTED_LOCAL_ORIGIN)))
  expect(await validateSource()).toMatchObject({ ok: false, code: 'invalid_format' })
  source.setItem(STORAGE_KEYS.registry, JSON.stringify([{ ...metaFromDoc(doc), storageEpoch: marker.restoreEpoch }]))
  const before = source.dump()
  const checked = await validateSource()
  if (checked.ok || !checked.rollbackPackage) throw new Error('Expected a rollback-only transfer')
  expect(await useApp.getState().restoreTrash(trashList()[0])).toBe(false)
  expect(source.dump()).toEqual(before)

  const pkg = checked.rollbackPackage
  const input = { rollbackPackage: pkg, expectedOrigin: EXPECTED_LOCAL_ORIGIN }
  const journal = createMemoryJournal()
  const target = createMemoryStorage()
  expect(await importWorkspaceTransactional(input, target, journal)).toMatchObject({ ok: false, writtenKeys: 0 })
  expect(target.dump()).toEqual({})
  expect(journal.state()).toBeNull()

  expect(await journal.beginOrResume(pkg.digestSha256, pkg.entries.length)).toMatchObject({ ok: true })
  const transferId = journal.state()!.transferId
  const written = pkg.entries.find(entry => entry.key === projectKey)!
  const pending = pkg.entries.find(entry => entry.key === STORAGE_KEYS.trash)!
  const intent = { transferId, key: written.key, sha256: written.sha256 }
  await journal.prepareKey(intent)
  await journal.markKey(intent)
  await journal.prepareKey({ transferId, key: pending.key, sha256: pending.sha256 })
  target.setItem(written.key, written.value)
  target.setItem(pending.key, 'changed-by-another-session')
  target.setItem(STORAGE_KEYS.settings, 'independent-settings')
  expect(await importWorkspaceTransactional(input, target, journal)).toMatchObject({ code: 'rollback_pending', writtenKeys: 0 })
  expect(target.dump()).toEqual({ [pending.key]: 'changed-by-another-session', [STORAGE_KEYS.settings]: 'independent-settings' })
  target.setItem(pending.key, pending.value)
  expect(await importWorkspaceTransactional(input, target, journal)).toMatchObject({ code: 'rollback_pending', writtenKeys: 0 })
  expect(target.getItem(pending.key)).toBe(pending.value)
  target.removeItem(pending.key)
  expect(await importWorkspaceTransactional(input, target, journal)).toMatchObject({ code: 'cancelled', writtenKeys: 0, rolledBackKeys: 2 })
  expect(journal.state()?.status).toBe('rolled_back')
  expect(target.dump()).toEqual({ [STORAGE_KEYS.settings]: 'independent-settings' })
  expect(source.dump()).toEqual(before)
})

it('R3 clean read-only close preserves auxiliary keys and rejects bytes changed after inspection', async () => {
  const doc = newProjectDoc('Read only')
  const projectKey = STORAGE_KEYS.project(doc.project_id)
  const raw = JSON.stringify(doc, null, 2)
  const storage = createMemoryStorage({
    [projectKey]: raw, [STORAGE_KEYS.registry]: '{broken',
    [STORAGE_KEYS.settings]: JSON.stringify({ ...defaultSettings(), lastProjectId: doc.project_id }),
    [STORAGE_KEYS.session(doc.project_id)]: 'existing-camera',
  })
  setupBrowserGlobals(storage)
  useApp.setState({ hydrated: false, doc: null, persistedRaw: null, saveStatus: 'none',
    transitionBusy: false, leavePrompt: null, editor: null, crosslinkEditor: null })
  useApp.getState().init()
  await Promise.resolve()
  await Promise.resolve()
  expect(useApp.getState().doc?.project_id).toBe(doc.project_id)
  const before = storage.dump()
  expect(inspectNativeCloseState('read-only').decision).toBe('allow-clean')
  expect(await finalizeNativeCleanClose('read-only')).toEqual({ ok: true })
  expect(storage.dump()).toEqual(before)
  expect(inspectNativeCloseState('external-write').decision).toBe('allow-clean')
  storage.setItem(projectKey, JSON.stringify({ ...doc, name: 'Changed externally' }))
  expect(await finalizeNativeCleanClose('external-write')).toMatchObject({ ok: false })
  expect(storage.getItem(projectKey)).toContain('Changed externally')
  expect(storage.getItem(STORAGE_KEYS.cleanShutdown)).toBeNull()
})

it('R4 native close waits for the right composition without losing draft or writing intermediate text', async () => {
  const doc = newProjectDoc('IME')
  doc.topics.push(newTopic({ id: 'child', parent_id: doc.central_topic_id, text: 'Child' }))
  doc.crosslinks.push({ id: 'link', source: doc.central_topic_id, target: 'child', label: 'Old' })
  const meta = metaFromDoc(doc)
  const raw = JSON.stringify(doc)
  const key = STORAGE_KEYS.project(doc.project_id)
  const storage = createMemoryStorage({ [key]: raw, [STORAGE_KEYS.registry]: JSON.stringify([meta]) })
  setupBrowserGlobals(storage)
  useApp.setState({ doc, generation: 7101, persistedRaw: raw, saveStatus: 'clean', registry: [meta],
    settings: { ...defaultSettings(), autosaveEnabled: false }, past: [], future: [], transitionBusy: false,
    leavePrompt: null, editor: null, crosslinkEditor: null })
  const session = useApp.getState().updateCrosslinkDraft('link', 'Intermediate', true)!
  expect(inspectNativeCloseState('early-save').decision).toBe('confirm-dirty')
  expect(await commitAndFlushNativeClose('early-save')).toMatchObject({ ok: false })
  expect(storage.getItem(key)).toBe(raw)
  expect(useApp.getState().crosslinkEditor?.sessionId).toBe(session)
  expect(inspectNativeCloseState('next-save').decision).toBe('confirm-dirty')
  useApp.getState().finishCrosslinkComposition(session, 'Đã nhập')
  expect(useApp.getState().crosslinkEditor?.composing).toBe(true)
  expect(await commitAndFlushNativeClose('next-save')).toMatchObject({ ok: true })
  expect(loadProject(doc.project_id)?.crosslinks[0].label).toBe('Đã nhập')
  expect(useApp.getState().past).toHaveLength(1)
})

it('R5 rejects a prepared restore with the original revision but different content', async () => {
  const doc = newProjectDoc('Original restore')
  const divergent = { ...doc, name: 'Different content' }
  const marker = { id: doc.project_id, name: doc.name, doc, deletedAt: doc.created_at,
    restoreId: doc.project_id, restoreEpoch: 'restore-epoch', restorePrepared: true }
  const key = STORAGE_KEYS.project(doc.project_id)
  const source = createMemoryStorage({
    [key]: JSON.stringify(divergent),
    [STORAGE_KEYS.registry]: JSON.stringify([{ ...metaFromDoc(doc), storageEpoch: marker.restoreEpoch }]),
    [STORAGE_KEYS.trash]: JSON.stringify([marker]),
  })
  setupBrowserGlobals(source)
  useApp.setState({ doc: null, leavePrompt: null, transitionBusy: false, crosslinkEditor: null })
  const before = source.dump()
  const check = await validateTransferPackage(JSON.stringify(await exportWorkspaceReadonly(source, EXPECTED_LOCAL_ORIGIN)))
  if (check.ok || !check.rollbackPackage) throw new Error('Expected rejection and a rollback-only package')
  const target = createMemoryStorage()
  expect(await importWorkspaceTransactional({ rollbackPackage: check.rollbackPackage, expectedOrigin: EXPECTED_LOCAL_ORIGIN },
    target, createMemoryJournal())).toMatchObject({ ok: false, writtenKeys: 0 })
  expect(target.dump()).toEqual({})
  expect(await useApp.getState().restoreTrash(trashList()[0])).toBe(false)
  expect(source.dump()).toEqual(before)
})

it('H1 acknowledges an already executed native request across UI and generation changes', () => {
  const storage = createMemoryStorage()
  setupBrowserGlobals(storage)
  const doc = newProjectDoc('Bridge')
  useApp.setState({ doc, generation: 8201, transitionBusy: false, leavePrompt: null, selection: [], editor: null })
  const unmount = mountNativeBridge()
  try {
    const bridge = window.__ommBridge!
    const request = { commandId: 'A02' as const, requestId: 'repeat-native', viewSession: bridge.viewSession, expectedProjectGeneration: 8201 }
    expect(bridge.executeCommand(request)).toMatchObject({ ok: true, handled: true })
    useApp.setState({ transitionBusy: true, generation: 8202 })
    expect(bridge.executeCommand(request)).toMatchObject({ ok: true, deduplicated: true, generation: 8202 })
    expect(bridge.executeCommand({ ...request, commandId: 'A03' })).toMatchObject({ ok: false, reason: 'request_id_conflict' })
    expect(bridge.executeCommand({ ...request, viewSession: 'closed-view' })).toMatchObject({ ok: false, reason: 'stale_view_session' })
    expect(bridge.executeCommand({ ...request, requestId: 'new-native', expectedProjectGeneration: 8202 })).toMatchObject({ ok: false, reason: 'ui_locked' })
  } finally {
    unmount()
    useApp.setState({ transitionBusy: false })
  }
})

it('M3 keeps single-node commands disabled when several nodes are selected', () => {
  const doc = newProjectDoc('Content menu')
  const child = newTopic({ id: 'menu-child', parent_id: doc.central_topic_id, text: 'Child' })
  doc.topics.push(child)
  useApp.setState({ doc, selection: [doc.central_topic_id, child.id], editor: null })
  const menu = buildCatalogItems()
  for (const id of ['A29', 'A31', 'A32', 'A33']) expect(menu.find(item => item.id === id)?.disabled).toBe(true)
  menu.find(item => item.id === 'A29')?.run()
  expect(useApp.getState().editor).toBeNull()
  expect(buildMenuStateSnapshot('checkbox-test').commands.A30.enabled).toBe(true)
  menu.find(item => item.id === 'A30')?.run()
  expect(useApp.getState().doc?.topics.map(topic => topic.checkbox)).toEqual([true, null])
  useApp.getState().undo()
  expect(useApp.getState().doc?.topics.map(topic => topic.checkbox)).toEqual([null, null])
  useApp.setState({ selection: ['drawing:shape', child.id] })
  expect(buildMenuStateSnapshot('checkbox-test').commands.A30.enabled).toBe(false)
  menu.find(item => item.id === 'A30')?.run()
  expect(useApp.getState().doc?.topics.map(topic => topic.checkbox)).toEqual([null, null])
  useApp.setState({ selection: [child.id] })
  expect(buildCatalogItems().find(item => item.id === 'A29')?.disabled).toBe(false)
})

it('M6 transfer digest is independent of file order and resumes a verified legacy journal prefix', async () => {
  const a = STORAGE_KEYS.project('a')
  const b = STORAGE_KEYS.project('Á')
  const source = createMemoryStorage({ [a]: transferProject('a', 'A'), [b]: transferProject('Á', 'B') })
  const pkg = await exportWorkspaceReadonly(source, EXPECTED_LOCAL_ORIGIN)
  expect(pkg.entries.map(entry => entry.key)).toEqual([a, b])
  expect(await computePackageDigest(pkg.origin, null, [...pkg.entries].reverse())).toBe(pkg.digestSha256)
  const journal = createMemoryJournal()
  const target = createMemoryStorage()
  await journal.beginOrResume(pkg.digestSha256, pkg.entries.length)
  const intent = { transferId: journal.state()!.transferId, key: b, sha256: pkg.entries[1].sha256 }
  await journal.prepareKey(intent)
  target.setItem(b, pkg.entries[1].value)
  await journal.markKey(intent)
  expect(await importWorkspaceTransactional(pkg, target, journal)).toMatchObject({ ok: true, resumedFromKeys: 1 })
  expect(target.dump()).toEqual(source.dump())
})

it('M7 correctly hashed but invalid auxiliary records are rejected before reserving or writing', async () => {
  const doc = newProjectDoc('Auxiliary shape')
  const id = doc.project_id
  const sources = [
    [STORAGE_KEYS.settings, '{"gridSpacing":0}'],
    [STORAGE_KEYS.backup(id), JSON.stringify([{ rev: 2, json: JSON.stringify(doc) }])],
    [STORAGE_KEYS.session(id), '{"camera":{"x":5,"y":7,"zoom":0}}'],
    [STORAGE_KEYS.journal(id), '{"journal_schema_version":1}'],
  ]
  for (const [key, bad] of sources) {
    const snapshot = createMemoryStorage({ [STORAGE_KEYS.project(id)]: JSON.stringify(doc), [key]: bad })
    const packageData = await exportWorkspaceReadonly(snapshot, EXPECTED_LOCAL_ORIGIN)
    expect(await validateTransferPackage(JSON.stringify(packageData))).toMatchObject({ ok: false, code: 'invalid_format' })
    const target = createMemoryStorage()
    const journal = createMemoryJournal()
    expect(await importWorkspaceTransactional(packageData, target, journal)).toMatchObject({ ok: false, writtenKeys: 0 })
    expect(journal.state()).toBeNull()
    expect(target.dump()).toEqual({})
  }
})

it.each(['{"broken":', '{"gridSpacing":0,"backupCount":0,"sessionByProject":{"keep":{},"bad":{"camera":{"zoom":0}}}}'])(
  'prepares a readable transfer with invalid source settings without writing the source %s', async settings => {
    const doc = newProjectDoc('Valid live map')
    const K = STORAGE_KEYS
    const source = createMemoryStorage({ [K.project(doc.project_id)]: JSON.stringify(doc), [K.settings]: settings })
    const before = source.dump()
    const oldPackage = await exportWorkspaceReadonly(source, EXPECTED_LOCAL_ORIGIN)
    const { pkg, settingsChange } = await prepareWorkspaceExport(source, EXPECTED_LOCAL_ORIGIN)
    expect(source.dump()).toEqual(before)
    expect(settingsChange).toBe(settings.endsWith(':') ? 'omitted' : 'normalized')
    expect(pkg.digestSha256).not.toBe(oldPackage.digestSha256)
    const newSettings = pkg.entries.find(entry => entry.key === K.settings)
    if (newSettings) expect(JSON.parse(newSettings.value)).toMatchObject({ gridSpacing: 24, backupCount: 0, sessionByProject: { keep: {} } })
    const target = createMemoryStorage()
    expect(await importWorkspaceTransactional(pkg, target, createMemoryJournal())).toMatchObject({ ok: true })
    expect(target.getItem(K.project(doc.project_id))).toBe(before[K.project(doc.project_id)])
    const pendingTarget = createMemoryStorage({ [K.project(doc.project_id)]: before[K.project(doc.project_id)] })
    const pending = createMemoryJournal()
    await pending.beginOrResume(oldPackage.digestSha256, oldPackage.entries.length)
    const projectEntry = oldPackage.entries.find(entry => entry.key === K.project(doc.project_id))!
    const intent = { transferId: pending.state()!.transferId, key: projectEntry.key, sha256: projectEntry.sha256 }
    await pending.prepareKey(intent)
    await pending.markKey(intent)
    expect(await importWorkspaceTransactional(pkg, pendingTarget, pending)).toMatchObject({ ok: false, code: 'mismatch_in_progress', writtenKeys: 0 })
    expect(pendingTarget.getItem(projectEntry.key)).toBe(projectEntry.value)
    expect(await importWorkspaceTransactional({ rollbackPackage: oldPackage, expectedOrigin: EXPECTED_LOCAL_ORIGIN },
      pendingTarget, pending)).toMatchObject({ code: 'cancelled' })
    expect(pendingTarget.dump()).toEqual({})
  },
)

it('writes purge retention before auxiliary data and keeps it until related rollback data is removed', async () => {
  const doc = newProjectDoc('Deleted workspace data')
  const id = doc.project_id
  const K = STORAGE_KEYS
  const backup = JSON.stringify([{ rev: doc.document_revision, json: JSON.stringify(doc) }])
  const draft = JSON.stringify({ journal_schema_version: 1, project_id: id, project_created_at: doc.created_at,
    node_id: doc.central_topic_id, field: 'title', base_document_revision: doc.document_revision,
    draft_text: 'Retained draft', timestamp: doc.updated_at })
  const marker = JSON.stringify([{ id, deletionId: 'deleted', createdAt: doc.created_at, storageEpoch: null,
    journal: await sha256Hex(draft), session: null, backups: [await sha256Hex(JSON.stringify(doc))] }])
  const source = createMemoryStorage({ [K.purgeRetention]: marker, [K.backup(id)]: backup, [K.journal(id)]: draft })
  const { pkg } = await prepareWorkspaceExport(source, EXPECTED_LOCAL_ORIGIN)
  const journal = createMemoryJournal()
  const target = createMemoryStorage()
  expect(await importWorkspaceTransactional(pkg, target, journal, {
    shouldAbortBeforeKey: (_key, count) => count === 1 ? 'interrupt' : false,
  })).toMatchObject({ code: 'interrupted', writtenKeys: 1 })
  expect(target.dump()).toEqual({ [K.purgeRetention]: marker })
  const acknowledged = journal.markKey
  journal.markKey = async intent => intent.key === K.journal(id) ? { ok: false, error: 'lost acknowledgment' } : acknowledged(intent)
  expect(await importWorkspaceTransactional(pkg, target, journal)).toMatchObject({ code: 'interrupted' })
  expect(journal.state()?.pendingKey?.key).toBe(K.journal(id))
  expect(target.getItem(K.journal(id))).toBe(draft)
  journal.markKey = acknowledged
  expect(await importWorkspaceTransactional(pkg, target, journal)).toMatchObject({ ok: true })
  setupBrowserGlobals(target)
  expect(target.dump()).toEqual(source.dump())
  expect(collectRecoveryCandidates()).toEqual([])

  const rollback = createMemoryJournal()
  const rollbackTarget = createMemoryStorage()
  const failing = rollbackTarget.setItem
  rollbackTarget.setItem = (key, value) => failing(key, key === K.journal(id) ? 'foreign' : value)
  expect(await importWorkspaceTransactional(pkg, rollbackTarget, rollback)).toMatchObject({ code: 'rollback_pending' })
  expect(rollbackTarget.dump()).toEqual({ [K.purgeRetention]: marker, [K.journal(id)]: 'foreign' })
  rollbackTarget.setItem = failing
  rollbackTarget.removeItem(K.journal(id))
  expect(await importWorkspaceTransactional(pkg, rollbackTarget, rollback)).toMatchObject({ code: 'write_verify_failed' })
  expect(rollbackTarget.dump()).toEqual({})
})

it('refuses to publish malformed purge retention and rejects it on the target without writing', async () => {
  const source = createMemoryStorage({ [STORAGE_KEYS.purgeRetention]: '[{}]' })
  const rawPackage = await exportWorkspaceReadonly(source, EXPECTED_LOCAL_ORIGIN)
  const target = createMemoryStorage()
  const journal = createMemoryJournal()
  await expect(prepareWorkspaceExport(source, EXPECTED_LOCAL_ORIGIN)).rejects.toThrow('dữ liệu giữ lại')
  expect(await importWorkspaceTransactional(rawPackage, target, journal)).toMatchObject({ code: 'invalid_format', writtenKeys: 0 })
  expect(target.dump()).toEqual({})
  expect(journal.state()).toBeNull()
})

it('guards linked recovery through the native journal after rollback removes the local protection key', async () => {
  const doc = newProjectDoc('Linked deleted data')
  const child = newTopic({ id: 'child-transfer', text: 'Child', parent_id: doc.central_topic_id })
  doc.topics.push(child)
  doc.assets.push({ id: 'image', mime: 'image/png', width: 1, height: 1, hash: 'image-hash',
    data_url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' })
  child.image = { asset_id: 'image', fit: 'contain', placement: 'below', width_fraction: 0.5 }
  doc.crosslinks.push({ id: 'related', source: child.id, target: doc.central_topic_id, arrow_end: true })
  const id = doc.project_id
  const K = STORAGE_KEYS
  const docRaw = JSON.stringify(doc)
  const backupKey = K.backup(id), draftKey = K.journal(id), sessionKey = K.session(id)
  const backup = JSON.stringify([{ rev: doc.document_revision, json: docRaw }])
  const draft = JSON.stringify({ journal_schema_version: 1, project_id: id, project_created_at: doc.created_at,
    node_id: child.id, field: 'title', base_document_revision: doc.document_revision,
    draft_text: 'Retained note', timestamp: doc.updated_at })
  const viewport = JSON.stringify({ camera: { x: 90, y: 80, zoom: 1 } })
  const protectedRaw = JSON.stringify([{ id, deletionId: 'delete-qa', createdAt: doc.created_at, storageEpoch: null,
    journal: await sha256Hex(draft), session: await sha256Hex(viewport), backups: [await sha256Hex(docRaw)] }])
  const source = createMemoryStorage({
    [K.purgeRetention]: protectedRaw, [backupKey]: backup, [draftKey]: draft, [sessionKey]: viewport, [K.settings]: '{}',
  })
  const { pkg } = await prepareWorkspaceExport(source, EXPECTED_LOCAL_ORIGIN)
  const target = createMemoryStorage()
  setupBrowserGlobals(target)
  const native = createMemoryJournal()
  const remove = target.removeItem
  target.removeItem = key => {
    remove(key)
    if (key === K.purgeRetention) throw new Error('lost after marker removal')
  }
  expect(await importWorkspaceTransactional(pkg, target, native, {
    shouldAbortBeforeKey: key => key === K.settings ? 'cancel' : false,
  })).toMatchObject({ code: 'rollback_pending' })
  expect(target.dump()).toEqual({})
  expect(native.state()?.rollbackPending).toMatchObject({
    protectionRaw: protectedRaw, removals: { [K.purgeRetention]: 'intent', [backupKey]: 'absent' },
  })
  target.removeItem = remove
  await withStorageWrite(() => {
    target.setItem(backupKey, backup)
    target.setItem(draftKey, draft)
    target.setItem(sessionKey, viewport)
  })
  const stale = collectRecoveryCandidates()[0]
  expect(stale.doc.assets).toEqual(doc.assets)
  expect(stale.doc.crosslinks).toEqual(doc.crosslinks)
  expect(loadUnprotectedSession(id, { raw: protectedRaw })).toBeNull()
  const root = window as unknown as {
    webkit: { messageHandlers: Record<string, { postMessage: (payload: { reqId: string; action: string }) => void }> }
    __ommResolveNativeTransfer: (response: { reqId: string; result: { ok: true; protectionRaw?: string } }) => void
  }
  root.webkit.messageHandlers.ommTransfer = { postMessage({ reqId, action }) {
    expect(action).toBe('readRecoveryProtection')
    root.__ommResolveNativeTransfer({ reqId, result: { ok: true, protectionRaw: native.state()?.rollbackPending?.protectionRaw } })
  } }
  useApp.setState({ doc: null, hydrated: false, transitionBusy: false, leavePrompt: null, editor: null,
    crosslinkEditor: null, recovery: { open: false, candidates: [] } })
  useApp.getState().init()
  await Bun.sleep(0)
  expect(useApp.getState().hydrated).toBe(true)
  expect(useApp.getState().recovery.candidates).toEqual([])
  useApp.setState({ recovery: { open: true, candidates: [stale] } })
  expect(await useApp.getState().applyRecovery(0, true)).toBe(false)
  await useApp.getState().dismissRecovery(0)
  expect(await importWorkspaceTransactional(pkg, target, native)).toMatchObject({ code: 'rollback_pending' })
  expect(target.dump()).toEqual({ [backupKey]: backup, [draftKey]: draft, [sessionKey]: viewport })
  expect(native.state()?.rollbackPending?.protectionRaw).toBe(protectedRaw)

  const replacement = { ...doc, created_at: '2030-01-01T00:00:00.000Z' }
  const newer = { ...replacement, document_revision: replacement.document_revision + 1 }
  target.setItem(K.project(id), JSON.stringify(replacement))
  const replacementMeta = metaFromDoc(replacement)
  const replacementBackup = generationAuxiliaryKey('backup', id, replacementMeta.storageEpoch!)
  target.setItem(K.registry, JSON.stringify([replacementMeta]))
  target.setItem(replacementBackup, JSON.stringify([{ rev: newer.document_revision, json: JSON.stringify(newer) }]))
  expect(collectRecoveryCandidates(() => {}, { raw: protectedRaw }).map(candidate => candidate.doc.created_at)).toEqual([replacement.created_at])
  expect(target.getItem(backupKey)).toBe(backup)
  target.removeItem(replacementBackup)
  expect(await useApp.getState().openProject(id)).toBe(true)
  await useApp.getState().setSettings({ backupCount: 1, autosaveEnabled: false })
  const epoch = loadRegistry().find(row => row.id === id)!.storageEpoch!
  const scopedBackup = generationAuxiliaryKey('backup', id, epoch)
  const scopedJournal = generationAuxiliaryKey('journal', id, epoch)
  expect(useApp.getState().dispatch({ type: 'setText', id: child.id, before: 'Child', after: 'New saved title' }, 'Edit')).toBe(true)
  expect(await useApp.getState().saveNow()).toMatchObject({ kind: 'saved' })
  expect(JSON.parse(target.getItem(scopedBackup)!)).toHaveLength(1)
  useApp.getState().startEdit(child.id, 'title')
  useApp.getState().updateDraft('New unsaved title')
  await Bun.sleep(560)
  expect(target.getItem(backupKey)).toBe(backup)
  expect(target.getItem(draftKey)).toBe(draft)
  expect(JSON.parse(target.getItem(scopedJournal)!).draft_text).toBe('New unsaved title')
  const activeProof = { raw: protectedRaw }
  const recovered = collectRecoveryCandidates(() => {}, activeProof)
  expect(recovered.map(c => c.draft?.draft_text)).toEqual(['New unsaved title'])
  expect(recovered[0].doc.assets).toEqual(doc.assets)
  expect(recovered[0].doc.crosslinks).toEqual(doc.crosslinks)
  const exported = await prepareWorkspaceExport(target, EXPECTED_LOCAL_ORIGIN, async () => activeProof)
  const receiver = createMemoryStorage()
  expect(await importWorkspaceTransactional(exported.pkg, receiver, createMemoryJournal())).toMatchObject({ ok: true })
  setupBrowserGlobals(receiver)
  expect(target.getItem(K.purgeRetention)).toBeNull()
  expect(receiver.getItem(K.purgeRetention)).toBe(protectedRaw)
  expect(receiver.getItem(backupKey)).toBe(backup)
  expect(receiver.getItem(draftKey)).toBe(draft)
  expect(receiver.getItem(scopedBackup)).toBe(target.getItem(scopedBackup))
  expect(receiver.getItem(scopedJournal)).toBe(target.getItem(scopedJournal))
  useApp.setState({ doc: null, persistedRaw: null, saveStatus: 'none', editor: null, recovery: { open: false, candidates: [] } })
  useApp.getState().deleteProject(id)
  expect(await useApp.getState().confirm?.onOk()).toBe(true)
  const trashed = trashList()[0]
  expect(trashed.scopedAuxiliary).toEqual(['journal', 'backup'])
  expect(await useApp.getState().restoreTrash(trashed)).toBe(true)
  const restoredEpoch = loadRegistry().find(row => row.id === id)!.storageEpoch!
  expect(restoredEpoch).not.toBe(epoch)
  expect(receiver.getItem(generationAuxiliaryKey('backup', id, restoredEpoch))).toBe(target.getItem(scopedBackup))
  expect(receiver.getItem(backupKey)).toBe(backup)
  expect(receiver.getItem(draftKey)).toBe(draft)
  expect(collectRecoveryCandidates().map(c => c.draft?.draft_text)).toEqual(['New unsaved title'])
  delete root.webkit.messageHandlers.ommTransfer
})

it('upgrades older pending rollback conservatively with the original package', async () => {
  const key = STORAGE_KEYS.project('legacy-rollback')
  const source = createMemoryStorage({ [key]: transferProject('legacy-rollback', 'Legacy') })
  const { pkg } = await prepareWorkspaceExport(source, EXPECTED_LOCAL_ORIGIN)
  const target = createMemoryStorage(source.dump())
  const journal = createMemoryJournal()
  await journal.beginOrResume(pkg.digestSha256, 1)
  const state = journal.state()!
  state.completedKeys = [key]
  state.keyDigests = { [key]: pkg.entries[0].sha256 }
  state.rollbackPending = { keys: [key], reason: 'user_cancelled', removeCleanShutdown: false }
  expect(await importWorkspaceTransactional(pkg, target, journal)).toMatchObject({ code: 'rollback_pending' })
  expect(state.version).toBe(4)
  expect(state.rollbackPending.removals).toEqual({ [key]: 'intent' })
  expect(target.dump()).toEqual(source.dump())
  target.removeItem(key)
  expect(await importWorkspaceTransactional(pkg, target, journal)).toMatchObject({ code: 'cancelled' })
})

it('keeps the checkpoint when recording foreign retention fails and preserves a same-byte rewrite', async () => {
  const K = STORAGE_KEYS
  const id = 'foreign-backup'
  const doc = { ...newProjectDoc('backup'), project_id: id }
  const sibling = { ...doc, project_id: 'zzzz' }
  const backupKey = K.backup(id), otherKey = K.backup(sibling.project_id)
  const backup = JSON.stringify([{ rev: doc.document_revision, json: JSON.stringify(doc) }])
  const other = JSON.stringify([{ rev: sibling.document_revision, json: JSON.stringify(sibling) }])
  const marker = JSON.stringify([{ id, deletionId: 'deleted', createdAt: doc.created_at, storageEpoch: null,
    journal: null, session: null, backups: [await sha256Hex(JSON.stringify(doc))] }])
  const source = createMemoryStorage({ [K.purgeRetention]: marker, [backupKey]: backup, [otherKey]: other, [K.settings]: '{}' })
  const { pkg } = await prepareWorkspaceExport(source, EXPECTED_LOCAL_ORIGIN)
  const target = createMemoryStorage()
  const journal = createMemoryJournal()
  const remove = target.removeItem
  target.removeItem = key => {
    remove(key)
    if (key === otherKey) throw Error('interrupted after sibling removal')
  }
  expect(await importWorkspaceTransactional(pkg, target, journal, {
    shouldAbortBeforeKey: key => key === K.settings ? 'cancel' : false,
  })).toMatchObject({ code: 'rollback_pending' })
  target.removeItem = remove
  target.setItem(backupKey, 'value written outside import')
  const record = journal.recordRollbackKey
  journal.recordRollbackKey = (...args) => args[2] === 'retained' ? Promise.reject(Error('journal write failed')) : record(...args)
  expect(await importWorkspaceTransactional(pkg, target, journal)).toMatchObject({ code: 'rollback_pending' })
  expect(journal.state()?.rollbackPending?.removals?.[backupKey]).toBe('intent')
  target.setItem(backupKey, backup)
  journal.recordRollbackKey = record
  const removals: string[] = []
  target.removeItem = key => { removals.push(key); remove(key) }
  expect(await importWorkspaceTransactional(pkg, target, journal)).toMatchObject({ code: 'rollback_pending' })
  expect(removals).toEqual([])
  expect(target.getItem(backupKey)).toBe(backup)
  expect(target.getItem(K.purgeRetention)).toBe(marker)
})

it('keeps a recovery proposal when journal reading fails and allows retry in place', async () => {
  const doc = newProjectDoc('Draft waiting')
  const id = doc.project_id
  const key = STORAGE_KEYS.journal(id)
  const raw = JSON.stringify({ journal_schema_version: 1, project_id: id, node_id: doc.central_topic_id, field: 'title',
    base_document_revision: doc.document_revision, draft_text: 'Uncommitted', timestamp: doc.updated_at })
  const storage = createMemoryStorage({ [key]: raw, [STORAGE_KEYS.project(id)]: JSON.stringify(doc) })
  setupBrowserGlobals(storage)
  const candidates = collectRecoveryCandidates()
  useApp.setState({ recovery: { open: true, candidates }, toasts: [], transitionBusy: false, leavePrompt: null })
  const root = window as unknown as {
    webkit: { messageHandlers: Record<string, { postMessage: (msg: { reqId: string }) => void }> }
    __ommResolveNativeTransfer: (event: { reqId: string; result: { ok: boolean } }) => void
  }
  let online = false
  root.webkit.messageHandlers.ommTransfer = { postMessage({ reqId }) {
    root.__ommResolveNativeTransfer({ reqId, result: { ok: online } })
  } }
  await useApp.getState().dismissRecovery(0)
  expect(useApp.getState().recovery.candidates).toEqual(candidates)
  expect(useApp.getState().toasts.at(-1)?.severity).toBe('error')
  expect(storage.getItem(key)).toBe(raw)
  online = true
  await useApp.getState().dismissRecovery(0)
  expect(useApp.getState().recovery.candidates).toEqual([])
  expect(storage.getItem(key)).toBeNull()
  delete root.webkit.messageHandlers.ommTransfer
})

it.each(['source deletion', 'registry publication'] as const)(
  'preserves reappeared scoped data after %s and completes when the source is safely absent', async interrupted => {
    const K = STORAGE_KEYS
    const doc = newProjectDoc('Scoped restore')
    const id = doc.project_id
    const epoch = 'source-epoch'
    const key = generationAuxiliaryKey('backup', id, epoch)
    const backup = JSON.stringify([{ rev: doc.document_revision, json: JSON.stringify(doc) }])
    const source = createMemoryStorage({ [key]: backup })
    setupBrowserGlobals(source)
    useApp.setState({ doc: null, transitionBusy: false, leavePrompt: null, editor: null, crosslinkEditor: null })
    const item = pushTrash(doc, [], epoch)
    const erase = source.removeItem, write = source.setItem
    source.removeItem = name => {
      erase(name)
      if (interrupted === 'source deletion' && name === key) throw Error('source removal acknowledgement lost')
    }
    source.setItem = (name, value) => {
      if (interrupted === 'registry publication' && name === K.trash && value === '[]') throw Error('trash not retired')
      write(name, value)
    }
    try { expect(await useApp.getState().restoreTrash(item)).toBe(false) }
    finally { source.setItem = write; source.removeItem = erase }
    const pending = trashList()[0]
    const destination = generationAuxiliaryKey('backup', id, pending.restoreEpoch!)
    expect(source.getItem(destination)).toBe(backup)
    expect(source.getItem(key)).toBeNull()
    expect(pending.restoreAuxiliary?.backup?.phase).toBe(interrupted === 'source deletion' ? 'removing' : 'done')

    const exported = await prepareWorkspaceExport(source, EXPECTED_LOCAL_ORIGIN)
    const target = createMemoryStorage()
    expect(await importWorkspaceTransactional(exported.pkg, target, createMemoryJournal())).toMatchObject({ ok: true })
    expect(target.getItem(K.trash)).toBe(source.getItem(K.trash))
    expect(target.getItem(destination)).toBe(backup)
    expect(target.getItem(key)).toBeNull()

    const removals: string[] = []
    source.removeItem = name => { removals.push(name); erase(name) }
    for (const raw of [backup, 'changed external data']) {
      await withStorageWrite(() => source.setItem(key, raw))
      expect(await useApp.getState().restoreTrash(item)).toBe(false)
      expect(isTrashRestorePending(id, pending.restoreEpoch)).toBe(true)
      expect(() => retireVerifiedRestore(id, source.getItem(K.project(id)))).toThrow()
      expect(source.getItem(key)).toBe(raw)
      expect(trashList()[0]).toEqual(pending)
    }
    expect(removals).toEqual([])
    if (interrupted === 'registry publication') {
      // Force eviction to examine the interrupted restore before the other candidates.
      for (let i = 0; i < 50; i++) pushTrash(newProjectDoc('Trash fixture ' + i))
      expect(trashList()).toHaveLength(50)
      expect(trashList().find(entry => entry.id === id)).toEqual(pending)
      expect(source.getItem(key)).toBe('changed external data')
      source.setItem(K.trash, JSON.stringify([pending]))
    }
    erase(key)
    source.setItem(destination, 'changed destination')
    expect(await useApp.getState().restoreTrash(item)).toBe(false)
    expect(source.getItem(destination)).toBe('changed destination')
    source.setItem(destination, backup)
    expect(await useApp.getState().restoreTrash(item)).toBe(true)
    expect(trashList()).toEqual([])
    expect(source.getItem(destination)).toBe(backup)
    expect(removals).toEqual([])
  },
)

it('retries a lost scoped-copy acknowledgement without duplicating the restored backup', async () => {
  const doc = newProjectDoc('Interrupted scoped copy')
  const epoch = 'copy-source-epoch'
  const original = generationAuxiliaryKey('backup', doc.project_id, epoch)
  const backup = JSON.stringify([{ rev: doc.document_revision, json: JSON.stringify(doc) }])
  const storage = createMemoryStorage({ [original]: backup })
  setupBrowserGlobals(storage)
  const item = pushTrash(doc, [], epoch)
  useApp.setState({ doc: null, transitionBusy: false, leavePrompt: null, editor: null, crosslinkEditor: null })
  const write = storage.setItem
  storage.setItem = (key, raw) => {
    write(key, raw)
    if (key !== original && key.startsWith('omm.aux.backup.')) throw Error('copy acknowledgement lost')
  }
  try { expect(await useApp.getState().restoreTrash(item)).toBe(false) }
  finally { storage.setItem = write }
  const pending = trashList()[0]
  expect(pending.restoreAuxiliary?.backup?.phase).toBe('copying')
  expect(storage.getItem(original)).toBe(backup)
  const target = generationAuxiliaryKey('backup', doc.project_id, pending.restoreEpoch!)
  expect(storage.getItem(target)).toBe(backup)
  expect(await useApp.getState().restoreTrash(item)).toBe(true)
  expect(storage.getItem(original)).toBe(backup)
  expect(storage.getItem(target)).toBe(backup)
  expect(loadRegistry().map(row => row.id)).toEqual([doc.project_id])
  expect(trashList()).toEqual([])
})

it.each([
  ['backup', 'copying', false], ['journal', 'copied', true],
] as const)('transfers an absent source for %s at %s and retries an interrupted done write (after=%s)', async (kind, phase, wroteDone) => {
  const K = STORAGE_KEYS
  const doc = newProjectDoc('Interrupted restore with an absent source')
  const child = newTopic({ id: 'linked', text: 'Linked', parent_id: doc.central_topic_id })
  doc.topics.push(child)
  doc.crosslinks = [{ id: 'cross', source: doc.central_topic_id, target: child.id }]
  const id = doc.project_id
  const epoch = 'source-epoch'
  const key = generationAuxiliaryKey(kind, id, epoch)
  const raw = kind === 'backup' ? JSON.stringify([{ rev: doc.document_revision, json: JSON.stringify(doc) }])
    : JSON.stringify({ journal_schema_version: 1, project_id: id, project_created_at: doc.created_at,
      node_id: child.id, field: 'title', base_document_revision: doc.document_revision, base_field_value: child.text,
      draft_text: 'Uncommitted linked title', timestamp: doc.updated_at })
  const source = createMemoryStorage({ [key]: raw })
  setupBrowserGlobals(source)
  useApp.setState({ doc: null, transitionBusy: false, leavePrompt: null, editor: null, crosslinkEditor: null })
  const item = pushTrash(doc, [], epoch)
  const write = source.setItem
  source.setItem = (name, value) => {
    write(name, value)
    if (phase === 'copying' ? name !== key && name.startsWith('omm.aux.')
      : name === K.trash && JSON.parse(value)[0]?.restoreAuxiliary?.[kind]?.phase === 'copied') throw Error('copy acknowledgement lost')
  }
  try { expect(await useApp.getState().restoreTrash(item)).toBe(false) }
  finally { source.setItem = write }
  const pending = trashList()[0]
  const destination = generationAuxiliaryKey(kind, id, pending.restoreEpoch!)
  expect(pending.restoreAuxiliary?.[kind]?.phase).toBe(phase)
  expect(source.getItem(destination)).toBe(raw)
  await withStorageWrite(() => source.removeItem(key))

  const { pkg } = await prepareWorkspaceExport(source, EXPECTED_LOCAL_ORIGIN)
  const target = createMemoryStorage()
  expect(await importWorkspaceTransactional(pkg, target, createMemoryJournal())).toMatchObject({ ok: true })
  expect(target.getItem(K.trash)).toBe(source.getItem(K.trash))
  expect(target.getItem(key)).toBeNull()
  expect(target.getItem(destination)).toBe(raw)

  setupBrowserGlobals(target)
  const erase = target.removeItem, store = target.setItem
  let sourceRemovals = 0
  target.removeItem = name => { if (name === key) sourceRemovals++; erase(name) }
  target.setItem = (name, value) => {
    if (name === K.trash && JSON.parse(value)[0]?.restoreAuxiliary?.[kind]?.phase === 'done') {
      if (wroteDone) store(name, value)
      throw Error('done write interrupted')
    }
    store(name, value)
  }
  try { expect(await useApp.getState().restoreTrash(item)).toBe(false) }
  finally { target.setItem = store }
  expect(trashList()[0].restoreAuxiliary?.[kind]?.phase).toBe(wroteDone ? 'done' : 'removing')
  for (const reappeared of [raw, 'changed source bytes']) {
    target.setItem(key, reappeared)
    expect(await useApp.getState().restoreTrash(item)).toBe(false)
    expect(target.getItem(key)).toBe(reappeared)
  }
  erase(key)
  expect(await useApp.getState().restoreTrash(item)).toBe(true)
  expect(sourceRemovals).toBe(0)
  expect(target.getItem(destination)).toBe(raw)
  expect(loadProject(id)?.crosslinks).toEqual(doc.crosslinks)
  expect(loadRegistry().map(row => row.id)).toEqual([id])
  expect(trashList()).toEqual([])
  expect(await useApp.getState().restoreTrash(item)).toBe(false)
})

it('preserves verified legacy backup and journal ownership on a same-ID trash restore', async () => {
  const K = STORAGE_KEYS
  const doc = newProjectDoc('Trusted same-ID trash restore')
  const id = doc.project_id
  const backup = JSON.stringify([{ rev: doc.document_revision, json: JSON.stringify(doc) }])
  const draft = JSON.stringify({ journal_schema_version: 1, project_id: id, project_created_at: doc.created_at,
    node_id: doc.central_topic_id, field: 'title', base_document_revision: doc.document_revision,
    base_field_value: doc.topics[0].text, draft_text: 'Verified old draft', timestamp: doc.updated_at })
  const storage = createMemoryStorage({ [K.backup(id)]: backup, [K.journal(id)]: draft })
  setupBrowserGlobals(storage)
  useApp.setState({ doc: null, transitionBusy: false, leavePrompt: null, editor: null, crosslinkEditor: null })
  const item = pushTrash(doc, [], 'verified-source')
  expect(item.scopedAuxiliary).toBeUndefined()
  expect(await useApp.getState().restoreTrash(item)).toBe(true)
  expect(loadRegistry()[0].ignoreLegacyAuxiliary).toBe(true)
  const epoch = loadRegistry()[0].storageEpoch!
  expect(collectRecoveryCandidates().map(c => [c.kind, c.journalKey])).toEqual([['draft', generationAuxiliaryKey('journal', id, epoch)]])
  expect(storage.getItem(K.journal(id))).toBe(draft)
  storage.setItem(K.project(id), 'unreadable primary')
  expect(collectRecoveryCandidates().map(c => c.backupKey)).toEqual([generationAuxiliaryKey('backup', id, epoch)])
  expect(storage.getItem(K.backup(id))).toBe(backup)
})

it('transfers disowned legacy bytes without using them as a linked project’s recovery base', async () => {
  const K = STORAGE_KEYS
  const doc = newProjectDoc('Linked Transfer project')
  const id = doc.project_id
  const child = newTopic({ id: 'linked', text: 'Current base', parent_id: doc.central_topic_id })
  doc.topics.push(child)
  doc.crosslinks = [{ id: 'cross', source: doc.central_topic_id, target: child.id }]
  doc.assets = [{ id: 'img', mime: 'image/png', width: 1, height: 1, hash: 'h',
    data_url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' }]
  child.image = { asset_id: 'img', fit: 'contain', placement: 'below', width_fraction: .5 }
  const meta = { ...metaFromDoc(doc), ignoreLegacyAuxiliary: true }
  const current = { ...doc, document_revision: 2 }
  const currentKey = generationAuxiliaryKey('backup', id, meta.storageEpoch!)
  const legacyBackup = JSON.stringify([{ rev: 9, json: JSON.stringify({ ...doc, document_revision: 9 }) }])
  const legacyJournal = JSON.stringify({ journal_schema_version: 1, project_id: id, project_created_at: doc.created_at,
    node_id: child.id, field: 'title', base_document_revision: doc.document_revision, base_field_value: 'Old incompatible base',
    draft_text: 'Old draft', timestamp: doc.updated_at })
  const source = createMemoryStorage({ [K.project(id)]: JSON.stringify(doc), [K.registry]: JSON.stringify([meta]),
    [currentKey]: JSON.stringify([{ rev: 2, json: JSON.stringify(current) }]), [K.backup(id)]: legacyBackup, [K.journal(id)]: legacyJournal })
  const { pkg } = await prepareWorkspaceExport(source, EXPECTED_LOCAL_ORIGIN)
  const target = createMemoryStorage()
  expect(await importWorkspaceTransactional(pkg, target, createMemoryJournal())).toMatchObject({ ok: true })
  expect(target.getItem(K.backup(id))).toBe(legacyBackup)
  expect(target.getItem(K.journal(id))).toBe(legacyJournal)
  setupBrowserGlobals(target)
  useApp.setState({ doc: null, persistedRaw: null, saveStatus: 'none', transitionBusy: false, leavePrompt: null, editor: null, crosslinkEditor: null })
  expect(await useApp.getState().openProject(id)).toBe(true)
  const candidates = collectRecoveryCandidates()
  expect(candidates.map(c => [c.kind, c.doc.document_revision, c.backupKey])).toEqual([['backup', 2, currentKey]])
  useApp.setState({ recovery: { open: true, candidates } })
  expect(await useApp.getState().applyRecovery(0, true)).toBe(true)
  expect(useApp.getState().doc?.topics).toEqual(doc.topics)
  expect(useApp.getState().doc?.crosslinks).toEqual(doc.crosslinks)
  expect(useApp.getState().doc?.assets).toEqual(doc.assets)
  expect(target.getItem(K.project(id))).toBe(JSON.stringify(doc))
})

function fiveFixFixture() {
const gone=newProjectDoc('Protected source')
const child=newTopic({id:'linked-child',text:'Linked',parent_id:gone.central_topic_id})
gone.topics.push(child)
gone.crosslinks.push({id:'cross',source:child.id,target:gone.central_topic_id})
gone.assets.push({id:'asset',mime:'image/png',width:1,height:1,hash:'test',
 data_url:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='})
child.image={asset_id:'asset',fit:'contain',placement:'below',width_fraction:0.5}
const id=gone.project_id
const docRaw=JSON.stringify(gone)
const draft=JSON.stringify({journal_schema_version:1,project_id:id,project_created_at:gone.created_at,node_id:child.id,field:'title',
 base_document_revision:gone.document_revision,base_field_value:child.text,draft_text:'Protected draft QA',timestamp:gone.updated_at})
const backup=JSON.stringify([{rev:gone.document_revision,json:docRaw}])
const K=STORAGE_KEYS
const legacyBackupKey=K.backup(id)
const legacyJournalKey=K.journal(id)
const later=structuredClone(gone)
later.document_revision=gone.document_revision+1
later.topics[1].text='Current saved linked node'
const newRaw=JSON.stringify(later)
const ring=(doc:ProjectDocV3)=>JSON.stringify([{rev:doc.document_revision,json:JSON.stringify(doc)}])
const forgetProject=(storage:StorageLike)=>{storage.removeItem(K.project(id)); storage.setItem(K.registry, '[]')}

return { gone, child, id, docRaw, draft, backup, K, legacyBackupKey, legacyJournalKey, later, newRaw, ring, forgetProject }
}

const resetFiveFixState=()=>{
 const st=useApp.getState(); st._unwatch?.()
 if(st._autosaveTimer)clearTimeout(st._autosaveTimer)
 if(st._journalTimer)clearTimeout(st._journalTimer)
 useApp.setState({doc:null,persistedRaw:null,saveStatus:'none',hydrated:false,editor:null,crosslinkEditor:null,transitionBusy:false,leavePrompt:null,
  registry:[],generation:st.generation+1,past:[],future:[],recovery:{open:false,candidates:[]},settings:{...defaultSettings(),autosaveEnabled:false,backupCount:1}})
}

it('A1 guards a V3 before registry writes', async () => {
 const { id, docRaw, draft, K, legacyJournalKey } = fiveFixFixture()
 const storage=createMemoryStorage({[legacyJournalKey]:draft})
 setupBrowserGlobals(storage)
 resetFiveFixState()
 const write=storage.setItem
 storage.setItem=(k,v)=>{if(k===K.registry)throw Error('registry write failed before any bytes');write(k,v)}
 const doc=parseProjectJSON(docRaw).doc
 const options={taskId:'partial-native-review'}
 const first=await useApp.getState().openNativeDoc(doc,options)
 storage.setItem=write
 const noRegistry=!loadRegistry().length
 const staged=storage.getItem(K.project(id))===JSON.stringify(doc)
 const proposals=collectRecoveryCandidates()
 assert.equal(first,false)
 assert.ok(noRegistry && !staged)
 assert.equal(proposals.length,0)

 useApp.setState({recovery:{open:true,candidates:proposals}})
 const applied=await useApp.getState().applyRecovery(0,false)
 const retried=await useApp.getState().openNativeDoc(doc,options)
 report('v3-unwritten-registry-exposes-legacy-draft',{first,noRegistry,staged,offered:proposals[0]?.draft?.draft_text,
  applied,storedNode:loadProject(id)?.topics[1].text,legacyJournalRemoved:storage.getItem(legacyJournalKey)===null,retried})
 assert.equal(applied,false)
 assert.equal(retried,true)
})

it('A3 preserves a legacy journal based on a moved scoped backup', async () => {
 const { id, draft, backup, K, legacyJournalKey, later, newRaw, forgetProject } = fiveFixFixture()
 const epoch='verified-mixed-source'
 const oldScopedBackup=generationAuxiliaryKey('backup',id,epoch)
 const currentMeta={...metaFromDoc(later),storageEpoch:epoch}
 delete currentMeta.ignoreLegacyAuxiliary
 const storage=createMemoryStorage({[K.project(id)]:newRaw,[K.registry]:JSON.stringify([currentMeta]),
  [oldScopedBackup]:backup,[legacyJournalKey]:draft})
 setupBrowserGlobals(storage)
 resetFiveFixState()
 const before=collectRecoveryCandidates().find(c=>c.draft!==undefined)
 assert.equal(before?.journalKey,legacyJournalKey)
 const item=pushTrash(later,[],epoch)
 assert.deepEqual(item.scopedAuxiliary,['backup'])
 forgetProject(storage)
 const restored=await useApp.getState().restoreTrash(item)
 const active=loadRegistry()[0]
 const newScopedBackup=generationAuxiliaryKey('backup',id,active.storageEpoch!)
 const newScopedJournal=generationAuxiliaryKey('journal',id,active.storageEpoch!)
 const after=collectRecoveryCandidates().find(c=>c.draft!==undefined)
 report('restore-mixed-layout-loses-legacy-draft-access',{restored,beforeOffered:!!before,afterOffered:!!after,
  legacyDraftBytesPreserved:storage.getItem(legacyJournalKey)===draft,journalWasCopied:storage.getItem(newScopedJournal)!==null,
  sourceBackupMoved:storage.getItem(oldScopedBackup)===null&&storage.getItem(newScopedBackup)===backup,
  linksPreserved:JSON.stringify(loadProject(id)?.crosslinks)===JSON.stringify(later.crosslinks),
  imagesPreserved:JSON.stringify(loadProject(id)?.assets)===JSON.stringify(later.assets)})
 assert.equal(restored,true)
 assert.ok(after)
})

it('A4 rebuilds a missing verified legacy copy before retiring Trash', async () => {
 const { gone, id, draft, backup, K, legacyBackupKey, legacyJournalKey } = fiveFixFixture()
 const unmatched=JSON.stringify({...JSON.parse(draft),node_id:'missing-node'})
 const storage=createMemoryStorage({[legacyBackupKey]:backup,[legacyJournalKey]:unmatched})
 setupBrowserGlobals(storage)
 resetFiveFixState()
 const item=pushTrash(gone,[],'legacy-restore-owner')
 const write=storage.setItem
 storage.setItem=(k,v)=>{if(k===K.trash&&v==='[]')throw Error('interrupted before removing Trash item');write(k,v)}
 assert.equal(await useApp.getState().restoreTrash(item),false)
 storage.setItem=write
 const pending=trashList()[0]
 const meta=loadRegistry()[0]
 assert.equal(meta.ignoreLegacyAuxiliary,true)
 const destination=generationAuxiliaryKey('backup',id,meta.storageEpoch!)
 assert.equal(storage.getItem(destination),backup)
 const recordHadBackupProof=!!pending.restoreAuxiliary?.backup
 await withStorageWrite(()=>storage.removeItem(destination))
 let exportable=false
 try { exportable=!!(await prepareWorkspaceExport(storage,EXPECTED_LOCAL_ORIGIN)).pkg } catch {}
 const restored=await useApp.getState().restoreTrash(item)
 storage.setItem(K.project(id),'unreadable document')
 const backupCandidates=collectRecoveryCandidates().filter(c=>c.kind==='backup').length
 report('restore-retires-after-a-new-legacy-copy-disappears',{destinationInitiallyVerified:true,recordHadBackupProof,
   exportable,restored,trashGone:trashList().length===0,backupCandidates,
   legacyBackupBytesPreserved:storage.getItem(legacyBackupKey)===backup})
 assert.equal(restored,true)
 assert.equal(backupCandidates,1)
})

it('A2 preserves generation protection through empty legacy keys', async () => {
 const { gone, id, docRaw, draft, backup, K, legacyBackupKey, legacyJournalKey, ring, forgetProject } = fiveFixFixture()
 const storage=createMemoryStorage({[legacyBackupKey]:ring({...gone,document_revision:9}),[legacyJournalKey]:draft})
 setupBrowserGlobals(storage)
 resetFiveFixState()
 assert.equal(await useApp.getState().openNativeDoc(parseProjectJSON(docRaw).doc,{taskId:'restore-guarded'}),true)
 const guarded=loadRegistry()[0]
 assert.equal(guarded.ignoreLegacyAuxiliary,true)
 const oldBackup=storage.getItem(legacyBackupKey)!
 const oldDraft=storage.getItem(legacyJournalKey)!
 await withStorageWrite(()=>{
  storage.removeItem(legacyBackupKey)
  storage.removeItem(legacyJournalKey)
  storage.removeItem(K.session(id))
 })
 const item=pushTrash(gone,[],guarded.storageEpoch)
 assert.deepEqual(item.scopedAuxiliary,['journal','backup'])
 forgetProject(storage)
 resetFiveFixState()
 const restored=await useApp.getState().restoreTrash(item)
 const markedAfterRestore=loadRegistry()[0].ignoreLegacyAuxiliary===true
 await withStorageWrite(()=>{
  storage.setItem(legacyBackupKey,oldBackup)
  storage.setItem(legacyJournalKey,oldDraft)
 })
 const proposals=collectRecoveryCandidates()
 const offeredDraft=proposals.some(c=>c.journalKey===legacyJournalKey)
 const offeredBackup=proposals.some(c=>c.backupKey===legacyBackupKey)
 useApp.setState({recovery:{open:true,candidates:proposals}})
 const applied=await useApp.getState().applyRecovery(proposals.findIndex(c=>c.journalKey===legacyJournalKey),false)
 report('restore-forgets-generation-protection-when-old-keys-are-empty',{restored,markedBefore:true,
   markedAfterRestore,offeredDraft,offeredBackup,applied,legacyJournalRemoved:storage.getItem(legacyJournalKey)===null})
 assert.ok(restored&&!offeredDraft&&!offeredBackup&&markedAfterRestore&&!applied)
})

it('A5 retains a reappeared source after a rejected removal intent', async () => {
 const { gone, id, draft, backup, K } = fiveFixFixture()
 const epoch='lost-first-removing-intent'
 const source=generationAuxiliaryKey('backup',id,epoch)
 const storage=createMemoryStorage({[source]:backup})
 setupBrowserGlobals(storage)
 resetFiveFixState()
 const item=pushTrash(gone,[],epoch)
 const write=storage.setItem
 storage.setItem=(k,v)=>{write(k,v); if(k!==source&&k.startsWith('omm.aux.'))throw Error('copy acknowledgement lost')}
 assert.equal(await useApp.getState().restoreTrash(item),false)
 storage.setItem=write
 await withStorageWrite(()=>storage.removeItem(source))
 storage.setItem=(k,v)=>{
  if(k===K.trash&&JSON.parse(v)[0]?.restoreAuxiliary?.backup?.phase==='removing')throw Error('first removing intent rejected')
  write(k,v)
 }
 assert.equal(await useApp.getState().restoreTrash(item),false)
 storage.setItem=write
 const oldPhase=trashList()[0].restoreAuxiliary?.backup?.phase
 await withStorageWrite(()=>storage.setItem(source,backup))
 let removed=0
 const erase=storage.removeItem
 storage.removeItem=k=>{if(k===source)removed++;erase(k)}
 const restored=await useApp.getState().restoreTrash(item)
 report('restore-deletes-same-byte-reappearance-before-first-intent-is-durable',{oldPhase,restored,removed,
  sourceStillPresent:storage.getItem(source)===backup})
 assert.equal(removed,0)
})

function report(probe: string, observations: object) { console.log(JSON.stringify({ probe, ...observations })) }

it.each(['marker reply lost', 'document unwritten', 'final registry unwritten'] as const)(
  'A1 resumes a guarded V3 after restart and Transfer when %s', async fault => {
    const { gone, id, draft, backup, K } = fiveFixFixture()
    const source = createMemoryStorage({ [K.journal(id)]: draft, [K.backup(id)]: backup })
    setupBrowserGlobals(source)
    resetFiveFixState()
    const incoming = parseProjectJSON(JSON.stringify(gone)).doc
    const write = source.setItem
    source.setItem = (key, value) => {
      const pending = key === K.registry && JSON.parse(value)[0]?.pendingNativeOpen
      if (fault === 'document unwritten' && key === K.project(id)
        || fault === 'final registry unwritten' && key === K.registry && !pending) throw Error('injected unwritten')
      write(key, value)
      if (fault === 'marker reply lost' && pending) throw Error('injected lost reply')
    }
    assert.equal(await useApp.getState().openNativeDoc(incoming, { taskId: id }), false)
    source.setItem = write
    assert.ok(loadRegistry()[0].pendingNativeOpen)
    assert.deepEqual(collectRecoveryCandidates(), [])
    assert.deepEqual(visibleRegistry(loadRegistry()), [])
    assert.equal(await useApp.getState().openProject(id), false)
    const { pkg } = await prepareWorkspaceExport(source, EXPECTED_LOCAL_ORIGIN)
    const receiver = createMemoryStorage()
    assert.equal((await importWorkspaceTransactional(pkg, receiver, createMemoryJournal())).ok, true)
    setupBrowserGlobals(receiver)
    resetFiveFixState()
    assert.ok(loadRegistry()[0].pendingNativeOpen)
    assert.deepEqual(collectRecoveryCandidates(), [])
    assert.equal(await useApp.getState().openNativeDoc({ ...incoming, document_revision: 2 }, { taskId: 'wrong-revision' }), false)
    assert.equal(await useApp.getState().openNativeDoc(incoming, { taskId: 'after-restart' }), true)
    assert.equal(loadRegistry()[0].pendingNativeOpen, undefined)
    assert.equal(loadRegistry()[0].ignoreLegacyAuxiliary, true)
    assert.equal(receiver.getItem(K.journal(id)), draft)
    assert.equal(receiver.getItem(K.backup(id)), backup)
    assert.deepEqual(loadProject(id)?.crosslinks, gone.crosslinks)
    assert.deepEqual(loadProject(id)?.assets, gone.assets)
  },
)

it('A1-A5 round-trips guarded and mixed legacy projects with linked data and interrupted restore proofs', async () => {
  const { gone, later, id, draft, backup, K } = fiveFixFixture()
  const guarded = { ...gone, project_id: 'guarded-' + id }
  const epoch = 'mixed-source'
  const scopedBackup = generationAuxiliaryKey('backup', id, epoch)
  const source = createMemoryStorage()
  setupBrowserGlobals(source)
  resetFiveFixState()
  const mixedMeta = { ...metaFromDoc(later), storageEpoch: epoch }
  const guardedMeta = { ...metaFromDoc(guarded), ignoreLegacyAuxiliary: true as const }
  source.setItem(K.registry, JSON.stringify([mixedMeta, guardedMeta]))
  source.setItem(K.project(id), JSON.stringify(later))
  source.setItem(K.project(guarded.project_id), JSON.stringify(guarded))
  source.setItem(scopedBackup, backup)
  source.setItem(K.journal(id), draft)
  const guardedDraft = JSON.stringify({ ...JSON.parse(draft), project_id: guarded.project_id })
  source.setItem(K.journal(guarded.project_id), guardedDraft)
  const mixedTrash = pushTrash(later, [], epoch)
  const guardedTrash = pushTrash(guarded, [], guardedMeta.storageEpoch)
  source.removeItem(K.project(id))
  source.removeItem(K.project(guarded.project_id))
  source.setItem(K.registry, '[]')
  const write = source.setItem
  source.setItem = (key, value) => {
    write(key, value)
    if (key.startsWith('omm.aux.backup.') && key !== scopedBackup) throw Error('copy acknowledgement lost')
  }
  try { assert.equal(await useApp.getState().restoreTrash(mixedTrash), false) }
  finally { source.setItem = write }
  const pendingBytes = source.getItem(K.trash)
  const { pkg } = await prepareWorkspaceExport(source, EXPECTED_LOCAL_ORIGIN)
  const cancelled = createMemoryStorage()
  const cancelledImport = await importWorkspaceTransactional(pkg, cancelled, createMemoryJournal(), {
    shouldAbortBeforeKey: key => key === K.trash ? 'cancel' : false,
  })
  assert.equal(cancelledImport.ok, false)
  assert.deepEqual(cancelled.dump(), {})
  const target = createMemoryStorage()
  assert.equal((await importWorkspaceTransactional(pkg, target, createMemoryJournal())).ok, true)
  assert.equal(target.getItem(K.trash), pendingBytes)
  setupBrowserGlobals(target)
  resetFiveFixState()
  assert.equal(await useApp.getState().restoreTrash(mixedTrash), true)
  assert.equal(await useApp.getState().restoreTrash(guardedTrash), true)
  assert.equal(target.getItem(K.journal(guarded.project_id)), guardedDraft)
  assert.equal(loadRegistry().find(row => row.id === guarded.project_id)?.ignoreLegacyAuxiliary, true)
  const proposals = collectRecoveryCandidates()
  assert.equal(proposals.some(candidate => candidate.projectId === guarded.project_id), false)
  const mixedDraft = proposals.find(candidate => candidate.projectId === id && candidate.draft)
  assert.ok(mixedDraft)
  useApp.setState({ recovery: { open: true, candidates: [mixedDraft] } })
  assert.equal(await useApp.getState().applyRecovery(0, true), true)
  const recovered = useApp.getState().doc!
  assert.equal(recovered.topics[1].text, JSON.parse(draft).draft_text)
  assert.equal(recovered.topics[1].parent_id, later.topics[1].parent_id)
  assert.deepEqual(recovered.crosslinks, gone.crosslinks)
  assert.deepEqual(recovered.assets, gone.assets)
  assert.deepEqual(recovered.topics[1].image, gone.topics[1].image)
  assert.equal(target.getItem(K.journal(id)), draft)
  assert.equal(target.getItem(K.journal(guarded.project_id)), guardedDraft)
  assert.equal(await useApp.getState().openProject(id), true)
  assert.deepEqual(useApp.getState().doc?.crosslinks, gone.crosslinks)
})

it.each([
  ['journal', false, 'source'], ['journal', true, 'source'],
  ['backup', false, 'source'], ['backup', true, 'source'],
  ['journal', false, 'target'], ['backup', false, 'target'],
] as const)('protected restore keeps %s isolated when source absent=%s, protection=%s', async (kind, absent, protectedSide) => {
  const { gone, id, draft, backup, K } = fiveFixFixture()
  const epoch = 'protected-resume'
  const sourceKey = generationAuxiliaryKey(kind, id, epoch)
  const bytes = kind === 'journal' ? draft : backup
  const storage = createMemoryStorage({ [sourceKey]: bytes })
  setupBrowserGlobals(storage)
  resetFiveFixState()
  const item = pushTrash(gone, [], epoch)
  const write = storage.setItem
  storage.setItem = (key, value) => {
    write(key, value)
    if (key !== sourceKey && key.startsWith('omm.aux.')) throw Error('copy acknowledgement lost')
  }
  try { assert.equal(await useApp.getState().restoreTrash(item), false) }
  finally { storage.setItem = write }
  const pending = trashList()[0]
  const destination = generationAuxiliaryKey(kind, id, pending.restoreEpoch!)
  if (absent) storage.removeItem(sourceKey)
  const protection = JSON.stringify([{ id, deletionId: 'late-protection', createdAt: gone.created_at,
    storageEpoch: protectedSide === 'source' ? epoch : pending.restoreEpoch,
    journal: kind === 'journal' ? await sha256Hex(bytes) : null,
    backups: kind === 'backup' ? [await sha256Hex(JSON.stringify(gone))] : [], session: null,
    ...(kind === 'journal' ? { journalKey: protectedSide === 'source' ? sourceKey : destination }
      : { backupKey: protectedSide === 'source' ? sourceKey : destination }) }])
  storage.setItem(K.purgeRetention, protection)
  const protectedSnapshot = storage.dump()
  assert.equal(await useApp.getState().restoreTrash(item), false)
  assert.deepEqual(storage.dump(), protectedSnapshot)
  assert.deepEqual(collectRecoveryCandidates(), [])
  const stale = { kind: kind === 'journal' ? 'draft' as const : 'backup' as const, projectId: id,
    projectName: gone.name, timestamp: gone.updated_at, detail: 'stale proposal', doc: gone,
    ...(kind === 'journal' ? { draft: JSON.parse(draft), journalKey: destination }
      : { backupDigest: await sha256Hex(JSON.stringify(gone)), backupKey: destination }) }
  useApp.setState({ recovery: { open: true, candidates: [stale] } })
  assert.equal(await useApp.getState().applyRecovery(0, true), false)
  await useApp.getState().dismissRecovery(0)
  assert.deepEqual(storage.dump(), protectedSnapshot)
  storage.setItem(K.purgeRetention, 'invalid protection')
  const malformedSnapshot = storage.dump()
  assert.equal(await useApp.getState().restoreTrash(item), false)
  assert.deepEqual(storage.dump(), malformedSnapshot)
  storage.setItem(K.purgeRetention, protection)
  const { pkg } = await prepareWorkspaceExport(storage, EXPECTED_LOCAL_ORIGIN)
  const receiver = createMemoryStorage()
  assert.equal((await importWorkspaceTransactional(pkg, receiver, createMemoryJournal())).ok, true)
  setupBrowserGlobals(receiver)
  resetFiveFixState()
  assert.equal(await useApp.getState().restoreTrash(item), false)
  assert.deepEqual(collectRecoveryCandidates(), [])
  assert.equal(receiver.getItem(destination), bytes)
  assert.equal(receiver.getItem(K.trash), storage.getItem(K.trash))
  receiver.removeItem(K.purgeRetention)
  let removals = 0
  const erase = receiver.removeItem
  receiver.removeItem = key => { if (key === sourceKey) removals++; erase(key) }
  assert.equal(await useApp.getState().restoreTrash(item), true)
  assert.equal(removals, 0)
  assert.equal(receiver.getItem(destination), bytes)
  assert.equal(trashList().length, 0)
})

it('native unavailable or newly protected evidence blocks every resumed restore', async () => {
  const { gone, id, draft, K } = fiveFixFixture()
  const epoch = 'native-protected-resume'
  const sourceKey = generationAuxiliaryKey('journal', id, epoch)
  const storage = createMemoryStorage({ [sourceKey]: draft })
  setupBrowserGlobals(storage)
  resetFiveFixState()
  const item = pushTrash(gone, [], epoch)
  const write = storage.setItem
  storage.setItem = (key, value) => {
    write(key, value)
    if (key !== sourceKey && key.startsWith('omm.aux.')) throw Error('copy acknowledgement lost')
  }
  try { assert.equal(await useApp.getState().restoreTrash(item), false) }
  finally { storage.setItem = write }
  const protection = JSON.stringify([{ id, deletionId: 'native-protected', createdAt: gone.created_at,
    storageEpoch: epoch, journalKey: sourceKey, journal: await sha256Hex(draft), backups: [], session: null }])
  const root = window as unknown as {
    webkit: { messageHandlers: Record<string, { postMessage: (payload: { reqId: string }) => void }> }
    __ommResolveNativeTransfer: (value: { reqId: string; result: object }) => void
  }
  let response: object = { ok: false }
  root.webkit.messageHandlers.ommTransfer = { postMessage({ reqId }) {
    root.__ommResolveNativeTransfer({ reqId, result: response })
  } }
  const snapshot = storage.dump()
  try {
    assert.equal(await useApp.getState().restoreTrash(item), false)
    assert.deepEqual(storage.dump(), snapshot)
    response = { ok: true, protectionRaw: protection }
    assert.equal(await useApp.getState().restoreTrash(item), false)
    assert.deepEqual(storage.dump(), snapshot)
    assert.deepEqual(collectRecoveryCandidates(() => {}, { raw: protection }), [])
    response = { ok: true }
    assert.equal(await useApp.getState().restoreTrash(item), true)
  } finally { delete root.webkit.messageHandlers.ommTransfer }
})

it.each(['document unwritten', 'registry unwritten', 'registry reply lost'] as const)(
  'undated V3 resumes the same bytes and original date after %s', async fault => {
    const { gone, id, draft, K } = fiveFixFixture()
    const { updated_at: _date, ...undated } = gone
    const input = JSON.stringify(undated)
    const first = parseProjectJSON(input)
    const storage = createMemoryStorage({ [K.journal(id)]: draft })
    setupBrowserGlobals(storage)
    resetFiveFixState()
    const write = storage.setItem
    storage.setItem = (key, value) => {
      const finalRegistry = key === K.registry && !JSON.parse(value)[0]?.pendingNativeOpen
      if (fault === 'document unwritten' && key === K.project(id)
        || fault === 'registry unwritten' && finalRegistry) throw Error('injected unwritten')
      write(key, value)
      if (fault === 'registry reply lost' && finalRegistry) throw Error('lost reply')
    }
    try {
      assert.equal(await useApp.getState().openNativeDoc(first.doc, { taskId: id, ignoreUpdatedAt: first.synthesizedUpdatedAt }), false)
    } finally { storage.setItem = write }
    const expectedRaw = JSON.stringify(first.doc)
    await Bun.sleep(15)
    const second = parseProjectJSON(input)
    assert.notEqual(second.doc.updated_at, first.doc.updated_at)
    if (fault === 'registry reply lost') {
      // The registry is already durable. Existing equivalent-file comparison must still work.
      assert.equal(loadRegistry()[0].pendingNativeOpen, undefined)
    } else {
      const { pkg } = await prepareWorkspaceExport(storage, EXPECTED_LOCAL_ORIGIN)
      const transferred = createMemoryStorage()
      assert.equal((await importWorkspaceTransactional(pkg, transferred, createMemoryJournal())).ok, true)
      setupBrowserGlobals(transferred)
      resetFiveFixState()
      const meta = loadRegistry()[0]
      const wrong = { ...meta, updatedAt: '2000-01-01T00:00:00.000Z' }
      localStorage.setItem(K.registry, JSON.stringify([wrong]))
      assert.equal(await useApp.getState().openNativeDoc(second.doc, { taskId: 'wrong-date', ignoreUpdatedAt: true }), false)
      localStorage.setItem(K.registry, JSON.stringify([meta]))
      if (localStorage.getItem(K.project(id))) assert.equal(await useApp.getState().removeRecent(id), true)
    }
    assert.equal(await useApp.getState().openNativeDoc(second.doc, { taskId: 'reopened', ignoreUpdatedAt: second.synthesizedUpdatedAt }), true)
    assert.equal(localStorage.getItem(K.project(id)), expectedRaw)
    assert.equal(localStorage.getItem(K.journal(id)), draft)
    assert.equal(loadRegistry()[0].pendingNativeOpen, undefined)
    if (fault === 'registry unwritten') assert.equal(loadRegistry()[0].recentHidden, true)
    assert.deepEqual(loadProject(id)?.crosslinks, gone.crosslinks)
    assert.deepEqual(loadProject(id)?.assets, gone.assets)
  },
)

it('late protection blocks retiring an already-published restore with an absent source', async () => {
  const { gone, id, backup, K } = fiveFixFixture()
  const epoch = 'published-source'
  const sourceKey = generationAuxiliaryKey('backup', id, epoch)
  const storage = createMemoryStorage({ [sourceKey]: backup })
  setupBrowserGlobals(storage)
  resetFiveFixState()
  const item = pushTrash(gone, [], epoch)
  const write = storage.setItem
  storage.setItem = (key, value) => {
    if (key === K.trash && value === '[]') throw Error('retirement failed after registry publication')
    write(key, value)
  }
  try { assert.equal(await useApp.getState().restoreTrash(item), false) }
  finally { storage.setItem = write }
  assert.equal(storage.getItem(sourceKey), null)
  assert.equal(trashList()[0].restoreAuxiliary?.backup?.phase, 'done')
  storage.setItem(K.purgeRetention, JSON.stringify([{ id, deletionId: 'late-published', createdAt: gone.created_at,
    storageEpoch: epoch, backupKey: sourceKey, backups: [await sha256Hex(JSON.stringify(gone))], journal: null, session: null }]))
  const snapshot = storage.dump()
  assert.equal(await useApp.getState().restoreTrash(item), false)
  assert.throws(() => retireVerifiedRestore(id, storage.getItem(K.project(id))))
  assert.equal(await useApp.getState().renameStoredProject(id, 'must not rename'), false)
  assert.deepEqual(storage.dump(), snapshot)
  storage.removeItem(K.purgeRetention)
  assert.equal(await useApp.getState().restoreTrash(item), true)
})

async function nativeRestoreFixture() {
  const { gone, child, id, draft, K } = fiveFixFixture()
  const epoch = 'native-p1-source'
  const sourceKey = generationAuxiliaryKey('journal', id, epoch)
  const storage = createMemoryStorage({ [sourceKey]: draft })
  setupBrowserGlobals(storage)
  resetFiveFixState()
  const item = pushTrash(gone, [], epoch)
  const write = storage.setItem
  storage.setItem = (key, value) => {
    if (key === K.trash && value === '[]') throw Error('interrupted retirement')
    write(key, value)
  }
  try { assert.equal(await useApp.getState().restoreTrash(item), false) }
  finally { storage.setItem = write }
  const pending = trashList()[0]
  const destination = generationAuxiliaryKey('journal', id, pending.restoreEpoch!)
  assert.equal(pending.restoreAuxiliary?.journal?.phase, 'done')
  assert.equal(storage.getItem(sourceKey), null)
  const protection = JSON.stringify([{ id, deletionId: 'native-p1-protection', createdAt: gone.created_at,
    storageEpoch: epoch, journalKey: sourceKey, journal: await sha256Hex(draft), backups: [], session: null }])
  const native: { result: object; reads: number; beforeReply?: () => void } = {
    result: { ok: true, protectionRaw: protection }, reads: 0,
  }
  const root = window as unknown as {
    webkit: { messageHandlers: Record<string, { postMessage: (request: { reqId: string }) => void }> }
    __ommResolveNativeTransfer: (response: { reqId: string; result: object }) => void
  }
  root.webkit.messageHandlers.ommTransfer = { postMessage({ reqId }) {
    native.reads++
    native.beforeReply?.()
    root.__ommResolveNativeTransfer({ reqId, result: native.result })
  } }
  return { storage, item, gone, child, id, draft, destination, native, K }
}

it('native P1 blocks project opening and both sidebar rename branches with one protection read', async () => {
  const { storage, id, draft, destination, native, K } = await nativeRestoreFixture()
  const before = storage.dump()
  native.reads = 0
  assert.equal(await useApp.getState().renameStoredProject(id, 'blocked closed rename'), false)
  assert.equal(native.reads, 1)
  assert.deepEqual(storage.dump(), before)
  assert.equal(await useApp.getState().openProject(id), false)
  assert.deepEqual(storage.dump(), before)
  assert.equal(useApp.getState().doc, null)

  native.result = { ok: true }
  assert.equal(await useApp.getState().openProject(id), true)
  const active = useApp.getState()
  const activeBytes = storage.dump()
  native.result = { ok: true, protectionRaw: JSON.stringify([{
    id, deletionId: 'destination-protection', createdAt: active.doc!.created_at,
    storageEpoch: active.registry.find(row => row.id === id)!.storageEpoch,
    journalKey: destination, journal: await sha256Hex(draft), backups: [], session: null,
  }]) }
  native.reads = 0
  assert.equal(await useApp.getState().renameStoredProject(id, 'blocked open rename'), false)
  assert.equal(native.reads, 1)
  assert.equal(useApp.getState().doc, active.doc)
  assert.deepEqual(useApp.getState().past, active.past)
  assert.deepEqual(useApp.getState().future, active.future)
  assert.deepEqual(storage.dump(), activeBytes)

  native.result = { ok: true }
  const item = trashList()[0]
  assert.equal(await useApp.getState().restoreTrash(item), true)
  assert.equal(await useApp.getState().renameStoredProject(id, 'allowed open rename'), true)
  const renamed = useApp.getState().doc!
  assert.equal(renamed.document_revision, active.doc!.document_revision + 1)
  assert.equal(useApp.getState().past.length, active.past.length + 1)
  useApp.getState().undo()
  assert.equal(useApp.getState().doc!.name, active.doc!.name)
  useApp.getState().redo()
  assert.equal(useApp.getState().doc!.name, 'allowed open rename')
  assert.equal((await useApp.getState().saveNow()).kind, 'saved')
  assert.equal(await useApp.getState().closeProject(), true)
  native.reads = 0
  assert.equal(await useApp.getState().renameStoredProject(id, 'allowed closed rename'), true)
  assert.equal(native.reads, 1)
  assert.equal(loadProject(id)?.name, 'allowed closed rename')
  assert.deepEqual(loadProject(id)?.crosslinks, active.doc!.crosslinks)
  assert.deepEqual(loadProject(id)?.assets, active.doc!.assets)
  assert.equal(storage.getItem(K.trash), '[]')
})

it('native P1 keeps journal and absent camera unchanged through edit, cancel and recovery cleanup', async () => {
  const { storage, id, draft, destination, native, child, K } = await nativeRestoreFixture()
  const protectedResponse = native.result
  native.result = { ok: true }
  assert.equal(await useApp.getState().openProject(id), true)
  assert.equal(await useApp.getState().setSettings({ autosaveEnabled: false }), true)
  const candidates = collectRecoveryCandidates()
  assert.ok(candidates.some(candidate => candidate.journalKey === destination))
  native.result = protectedResponse
  const before = storage.dump()
  useApp.getState().startEdit(child.id, 'title')
  useApp.getState().updateDraft('draft must remain in memory')
  useApp.getState().setCamera({ x: 50, y: 60, zoom: 1 })
  await Bun.sleep(580)
  assert.equal(useApp.getState().editor?.draft, 'draft must remain in memory')
  assert.equal(storage.getItem(destination), draft)
  assert.equal(storage.getItem(K.session(id)), null)
  useApp.getState().cancelEdit()
  await withStorageWrite(() => {})
  assert.deepEqual(storage.dump(), before)
  useApp.setState({ recovery: { open: true, candidates } })
  assert.equal(await useApp.getState().applyRecovery(0, true), false)
  await useApp.getState().dismissRecovery(0)
  assert.deepEqual(storage.dump(), before)
  native.result = { ok: false }
  assert.equal(await useApp.getState().renameStoredProject(id, 'unavailable rename'), false)
  assert.deepEqual(storage.dump(), before)
})

it.each(['clean', 'save', 'discard'] as const)('native P1 prevents %s close from altering protected restore data', async action => {
  const { storage, id, native, child } = await nativeRestoreFixture()
  const protectedResponse = native.result
  native.result = { ok: true }
  assert.equal(await useApp.getState().openProject(id), true)
  assert.equal(await useApp.getState().setSettings({ autosaveEnabled: false }), true)
  native.result = protectedResponse
  if (action !== 'clean') {
    useApp.getState().startEdit(child.id, 'title')
    useApp.getState().updateDraft('unsaved close draft')
  }
  const snapshot = storage.dump()
  const request = 'protected-close-' + action
  inspectNativeCloseState(request)
  const result = action === 'clean' ? await finalizeNativeCleanClose(request)
    : action === 'save' ? await commitAndFlushNativeClose(request) : await discardAndPrepareNativeClose(request)
  assert.equal(result.ok, false)
  assert.deepEqual(storage.dump(), snapshot)
  if (action === 'save') assert.equal(useApp.getState().doc!.topics[1].text, 'unsaved close draft')
  if (action === 'discard') assert.equal(useApp.getState().editor?.draft, 'unsaved close draft')
  useApp.getState().cancelEdit()
  await withStorageWrite(() => {})
})

it.each(['epoch', 'editor'] as const)('native P1 rejects a stale open and rename after %s changes during native verification', async changed => {
  const { storage, id, native, child, K } = await nativeRestoreFixture()
  native.result = { ok: true }
  const raw = storage.getItem(K.project(id))
  native.beforeReply = () => {
    native.beforeReply = undefined
    if (changed === 'epoch') {
      const rows = loadRegistry().map(row => row.id === id ? { ...row, storageEpoch: 'changed-epoch' } : row)
      storage.setItem(K.registry, JSON.stringify(rows))
    } else {
      useApp.setState({ generation: useApp.getState().generation + 1 })
    }
  }
  assert.equal(await useApp.getState().openProject(id), false)
  assert.equal(storage.getItem(K.project(id)), raw)
  assert.equal(useApp.getState().doc, null)
  const metadata = loadRegistry()
  native.beforeReply = () => {
    native.beforeReply = undefined
    if (changed === 'epoch') storage.setItem(K.registry, JSON.stringify(metadata.map(row => ({ ...row, storageEpoch: 'yet-another-epoch' }))))
    else useApp.setState({ editor: { sessionId: 'different-editor', nodeId: child.id, field: 'title', baseText: child.text, draft: 'new editor' } })
  }
  assert.equal(await useApp.getState().renameStoredProject(id, 'stale rename'), false)
  assert.equal(storage.getItem(K.project(id)), raw)
})

it('native P1 discards an obsolete debounced write and persists only the current editor draft', async () => {
  const { storage, id, draft, destination, native, child } = await nativeRestoreFixture()
  native.result = { ok: true }
  assert.equal(await useApp.getState().openProject(id), true)
  assert.equal(await useApp.getState().setSettings({ autosaveEnabled: false }), true)
  const written: string[] = []
  const write = storage.setItem
  storage.setItem = (key, value) => {
    if (key === destination) written.push(JSON.parse(value).draft_text)
    write(key, value)
  }
  native.reads = 0
  useApp.getState().startEdit(child.id, 'title')
  useApp.getState().updateDraft('obsolete draft')
  native.beforeReply = () => {
    native.beforeReply = undefined
    useApp.getState().updateDraft('latest draft')
  }
  await Bun.sleep(580)
  assert.equal(storage.getItem(destination), draft)
  await Bun.sleep(580)
  assert.deepEqual(written, ['latest draft'])
  assert.equal(native.reads, 2)
  useApp.getState().cancelEdit()
  await withStorageWrite(() => {})
  storage.setItem = write
})

it('AG13-1 manual Save of a draft respects native journal protection with no local guard key', async () => {
  const { storage, id, draft, destination, native, child, K } = await nativeRestoreFixture()
  const protectedResponse = native.result
  native.result = { ok: true }
  assert.equal(await useApp.getState().openProject(id), true)
  assert.equal(await useApp.getState().setSettings({ autosaveEnabled: false }), true)
  native.result = protectedResponse
  const before = storage.dump()
  useApp.getState().startEdit(child.id, 'notes')
  useApp.getState().updateDraft('new notes must stay in RAM')
  const result = await useApp.getState().saveNow()
  assert.notEqual(result.kind, 'saved')
  assert.equal(useApp.getState().doc!.topics.find(t => t.id === child.id)?.notes, 'new notes must stay in RAM')
  assert.equal(storage.getItem(destination), draft)
  assert.equal(storage.getItem(K.project(id)), before[K.project(id)])
  assert.deepEqual(storage.dump(), before)
  await withStorageWrite(() => {})
  assert.deepEqual(storage.dump(), before)
})

function finishNativeNotesIME(nodeId: string, text: string) {
  useApp.getState().startEdit(nodeId, 'notes')
  const st = useApp.getState(), editor = st.editor!
  st.setEditorComposing(editor.sessionId, true)
  assert.equal(st.finishNotesComposition({ projectId: st.doc!.project_id, generation: st.generation, sessionId: editor.sessionId, nodeId }, text), true)
}

it.each(['protected', 'unavailable', 'epoch', 'session'] as const)('P2 reverted notes preserve native evidence when %s', async mode => {
  const { storage, id, native, child, destination, K } = await nativeRestoreFixture()
  native.result = { ok: true }
  assert.equal(await useApp.getState().restoreTrash(trashList()[0]), true)
  assert.equal(await useApp.getState().openProject(id), true)
  assert.equal(await useApp.getState().setSettings({ autosaveEnabled: false }), true)
  useApp.getState().startEdit(child.id, 'notes')
  const st = useApp.getState(), editor = st.editor!, base = editor.baseText
  const journal = JSON.stringify({ journal_schema_version: 1, project_id: id, project_created_at: st.doc!.created_at,
    editor_session_id: editor.sessionId, node_id: child.id, field: 'notes', base_document_revision: st.doc!.document_revision,
    base_field_value: base, draft_text: 'Intermediate native note', timestamp: st.doc!.updated_at })
  storage.setItem(destination, journal)
  const epoch = loadRegistry().find(m => m.id === id)!.storageEpoch
  if (mode === 'protected') native.result = { ok: true, protectionRaw: JSON.stringify([{ id, deletionId: 'p2-native-only',
    createdAt: st.doc!.created_at, storageEpoch: epoch, journalKey: destination, journal: await sha256Hex(journal), backups: [], session: null }]) }
  if (mode === 'unavailable') native.result = { ok: false }
  if (mode === 'epoch' || mode === 'session') native.beforeReply = () => {
    native.beforeReply = undefined
    if (mode === 'epoch') storage.setItem(K.registry, JSON.stringify(loadRegistry().map(m => m.id === id ? { ...m, storageEpoch: 'p2-replaced' } : m)))
    else useApp.setState({ editor: { ...useApp.getState().editor!, sessionId: 'p2-next-session', draft: 'New native draft' } })
  }
  const before = storage.dump()
  const previousErrors = useApp.getState().toasts.filter(t => t.text === 'Chưa đồng bộ được bản nháp').length
  finishNativeNotesIME(child.id, base)
  await withStorageWrite(() => {}); await Bun.sleep(10)
  assert.equal(storage.getItem(destination), journal)
  if (mode === 'protected' || mode === 'unavailable') assert.deepEqual(storage.dump(), before)
  if (mode === 'unavailable') {
    assert.equal(effectiveSaveStatus(useApp.getState()), 'error')
    native.result = { ok: true }
    assert.equal((await useApp.getState().saveNow()).kind, 'saved')
    assert.equal(storage.getItem(destination), null)
  } else if (mode === 'protected') {
    inspectNativeCloseState('p2-protected-cancel');cancelNativeClose('p2-protected-cancel')
    await withStorageWrite(() => {})
    assert.deepEqual(storage.dump(), before)
  } else {
    assert.equal(useApp.getState().toasts.filter(t => t.text === 'Chưa đồng bộ được bản nháp').length, previousErrors)
    if (mode === 'session') assert.equal(useApp.getState().editor?.draft, 'New native draft')
  }
})

it('P1 IME native journal protection without a local guard preserves storage through debounce and close cancellation', async () => {
  const { storage, id, draft, destination, native, child } = await nativeRestoreFixture()
  const protectedResponse = native.result
  native.result = { ok: true }
  assert.equal(await useApp.getState().openProject(id), true)
  assert.equal(await useApp.getState().setSettings({ autosaveEnabled: false }), true)
  native.result = protectedResponse
  const before = storage.dump()
  finishNativeNotesIME(child.id, 'Completed IME protected note')
  await Bun.sleep(580);await withStorageWrite(() => {})
  assert.equal(storage.getItem(destination), draft)
  assert.deepEqual(storage.dump(), before)
  inspectNativeCloseState('ime-protected-close')
  cancelNativeClose('ime-protected-close')
  await Bun.sleep(580);await withStorageWrite(() => {})
  assert.equal(useApp.getState().editor?.draft, 'Completed IME protected note')
  assert.deepEqual(storage.dump(), before)
  useApp.getState().cancelEdit();await withStorageWrite(() => {})
})

it.each(['epoch', 'session'] as const)('P1 IME rejects a queued obsolete journal after native verification changes %s', async changed => {
  const { storage, id, draft, destination, native, child, K } = await nativeRestoreFixture()
  native.result = { ok: true }
  assert.equal(await useApp.getState().openProject(id), true)
  assert.equal(await useApp.getState().setSettings({ autosaveEnabled: false }), true)
  finishNativeNotesIME(child.id, 'Completed IME obsolete note')
  native.beforeReply = () => {
    native.beforeReply = undefined
    if (changed === 'epoch') {
      const registry = JSON.parse(storage.getItem(K.registry)!)
      storage.setItem(K.registry, JSON.stringify(registry.map((m: { id: string }) => m.id === id ? { ...m, storageEpoch: 'new-native-epoch' } : m)))
    } else useApp.setState({ editor: { sessionId: 'another-ime-session', nodeId: child.id, field: 'notes', baseText: '', draft: 'New session content', composing: false } })
  }
  await Bun.sleep(580);await withStorageWrite(() => {})
  assert.equal(storage.getItem(destination), draft)
  assert.equal(storage.getItem(K.project(id))!.includes('Completed IME obsolete note'), false)
  if (changed === 'session') assert.equal(useApp.getState().editor?.draft, 'New session content')
  useApp.getState().cancelEdit();await withStorageWrite(() => {})
})

it('P1 IME native protection appearing between recovery retries retains the journal and first destination', async () => {
  const { storage, id, destination, native, child, K } = await nativeRestoreFixture()
  const protectedResponse = native.result
  native.result = { ok: true }
  assert.equal(await useApp.getState().restoreTrash(trashList()[0]), true)
  assert.equal(await useApp.getState().openProject(id), true)
  assert.equal(await useApp.getState().setSettings({ autosaveEnabled: false }), true)
  finishNativeNotesIME(child.id, 'Recover this completed IME note')
  await Bun.sleep(580);await withStorageWrite(() => {})
  useApp.setState({ editor: null, saveStatus: 'clean' })
  const candidates = collectRecoveryCandidates()
  assert.equal(candidates[0].draft?.draft_text, 'Recover this completed IME note')
  useApp.setState({ recovery: { open: true, candidates } })
  const write = storage.setItem
  let targetKey = ''
  storage.setItem = (key, value) => {
    if (key.startsWith('omm.project.') && key !== K.project(id)) targetKey = key
    if (key === K.registry) throw Error('TEST_IME_METADATA')
    write(key, value)
  }
  try { assert.equal(await useApp.getState().applyRecovery(0, true), false) }
  finally { storage.setItem = write }
  assert.ok(targetKey, JSON.stringify(useApp.getState().toasts))
  const firstPayload = storage.getItem(targetKey)
  // Publish protection over the actual completed journal at its current key.
  const payload = JSON.parse((protectedResponse as { protectionRaw: string }).protectionRaw)
  payload[0].journalKey = destination
  payload[0].journal = await sha256Hex(storage.getItem(destination)!)
  native.result = { ok: true, protectionRaw: JSON.stringify(payload) }
  const before = storage.dump()
  assert.equal(await useApp.getState().applyRecovery(0, true), false)
  assert.deepEqual(storage.dump(), before)
  assert.equal(storage.getItem(targetKey), firstPayload)
  assert.equal(useApp.getState().recovery.candidates[0], candidates[0])
})

it.each(['protected', 'unavailable'] as const)('JR3 failed metadata keeps notes journal when native becomes %s', async mode => {
  const { storage, id, native, child, destination, K } = await nativeRestoreFixture()
  native.result = { ok: true }
  assert.equal(await useApp.getState().restoreTrash(trashList()[0]), true)
  assert.equal(await useApp.getState().openProject(id), true)
  assert.equal(await useApp.getState().setSettings({ autosaveEnabled: false }), true)
  const initial = useApp.getState().doc!, originalNote = initial.topics.find(t => t.id === child.id)!.notes
  assert.equal(useApp.getState().dispatch({ type: 'setProps', id: child.id, before: { notes: originalNote }, after: { notes: 'JR3 unsaved base' } }, 'Existing note edit'), true)
  useApp.getState().startEdit(child.id, 'notes')
  const st = useApp.getState(), editor = st.editor!
  const journal = JSON.stringify({ journal_schema_version: 1, project_id: id, project_created_at: st.doc!.created_at,
    editor_session_id: editor.sessionId, node_id: child.id, field: 'notes', base_document_revision: st.doc!.document_revision,
    base_field_value: editor.baseText, draft_text: 'Intermediate protected note', timestamp: st.doc!.updated_at })
  storage.setItem(destination, journal)
  finishNativeNotesIME(child.id, editor.baseText)
  await withStorageWrite(() => {});await Bun.sleep(10)
  const write = storage.setItem
  storage.setItem = (key, value) => { if (key === K.registry) throw Error('TEST_JR3_METADATA');write(key, value) }
  try { assert.equal((await useApp.getState().saveNow(true)).kind, 'error') }
  finally { storage.setItem = write }
  const proof = useApp.getState()._notesSaveVerification, before = storage.dump()
  const epoch = loadRegistry().find(m => m.id === id)!.storageEpoch
  native.result = mode === 'unavailable' ? { ok: false } : { ok: true, protectionRaw: JSON.stringify([{ id, deletionId: 'jr3-late-native',
    createdAt: initial.created_at, storageEpoch: epoch, journalKey: destination, journal: await sha256Hex(journal), backups: [], session: null }]) }
  useApp.getState().cancelEdit();await withStorageWrite(() => {});await Bun.sleep(10)
  assert.deepEqual(storage.dump(), before)
  assert.equal(storage.getItem(destination), journal)
  assert.deepEqual(useApp.getState()._notesSaveVerification, proof)
  assert.equal(effectiveSaveStatus(useApp.getState()), 'error')
  if (mode === 'unavailable') {
    native.result = { ok: true }
    assert.equal((await useApp.getState().saveNow()).kind, 'saved')
    assert.equal(storage.getItem(destination), null)
    assert.equal(useApp.getState()._notesSaveVerification, null)
  }
})
