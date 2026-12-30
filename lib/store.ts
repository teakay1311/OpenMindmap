/* ============================================================
 * OpenMindmap — lib/store.ts
 * AppState: Document (qua Command duy nhất — LOCK-06), History,
 * AppSettings, ViewState (không tăng DocRevision), dialogs, toasts.
 * ============================================================ */
'use client'

import { create } from 'zustand'
import { fitChangedFixedNodes, buildScene, assertImportGeometry } from './scene/scene'
import {
  ProjectDocV3, ImportValidationSource, Topic, newProjectDoc, getTheme, uuid, newTopic, LayoutKind, defaultLayout, isManualLayout, assertUniqueTopicIds, assertValidImportedProject, validProjectTimestamp, LIMITS, topicDepths,
} from './core/types'
import { Command, applyCommand, deletionIds, cmdBuilders, makeChildTopic } from './core/commands'
import { getTopic, descendantsOf, childrenOf, subtreeSize, isDescendantOrSelf } from './core/tree'
import {
  AppSettings, loadSettings, saveSettings, defaultSettings, normalizeSettings,
  loadRegistry, assertRegistryTarget, registryContainsId, rawRegistryEntry, removeMeta, loadProject, readStoredProject, restoredProjectMetadata, upsertMeta, saveProjectAtomic, matchesTrashSource, inspectTrashRestore, isValidTrashItem, trashCandidate, purgeVerifiedTrashItem, removeVerifiedTrashItem,
  pushTrash, prepareRestoreAuxiliary, restoreScopedAuxiliary, updateVerifiedTrashItem, auxiliaryKeyForWrite, generationAuxiliaryKey, isAuxiliaryProtected, saveSession, loadSession, loadUnprotectedSession, isTransferSessionProtected, writeDraftJournal, clearDraftJournal, isRecoveryProtected, recoveryBackupStillExists,
  watchProjectConflict, markCleanShutdown, clearCleanShutdownFlag, collectRecoveryCandidates,
  RecoveryCandidate, simpleHash, readDraftJournal, trashList, saveTrashList, isSameTrashItem, isTrashRestorePending, type TrashItem, type ProjectMeta, type DraftJournalRecord, type TransferRecoveryProtection, STORAGE_KEYS,
} from './storage/projects'
import { hasNativeTransferBridge, readTransferRecoveryProtection } from './native/transferBridge'
import { commitNativeOpen, inspectNativeImportId, persistProject, persistProjectLocked, projectRaw, withStorageWrite, writeAndVerifyMetadata, type NativeComparisonOptions, type NativeOpenProof } from './storage/persistence'

export type SaveStatus = 'none' | 'clean' | 'dirty' | 'saving' | 'error' | 'conflict'
export type SaveResult = { kind: 'saved'; projectId: string; revision: number; stillDirty: boolean } | { kind: 'error' | 'conflict' | 'cancelled'; message?: string }
export type Tool = 'select' | 'pen' | 'highlighter' | 'eraser' | 'line' | 'rect' | 'ellipse'

/* Debounce ghi session camera: pan/zoom phát ~120 sự kiện/giây — ghi localStorage
 * từng frame làm khựng chuyển động. Chỉ ghi sau khi dừng 250ms (vẫn khôi phục
 * camera phiên bình thường, tối đa mất 250ms vị trí cuối khi đóng đột ngột). */
let _camSaveTimer: ReturnType<typeof setTimeout> | null = null
let _flushCamera: (() => Promise<boolean>) | undefined

export interface Toast { id: string; severity: 'info' | 'warn' | 'error' | 'success'; text: string; detail?: string }
export interface EditorState { sessionId: string; nodeId: string; field: 'title' | 'notes'; draft: string; baseText: string; selectAllOnStart?: boolean; selectAllFocusRootId?: string | null; composing?: boolean }
export interface NotesCompositionTarget { projectId: string; generation: number; sessionId: string; nodeId: string }
interface NotesJournalReconciliation extends NotesCompositionTarget {
  id: string; epoch?: string; createdAt: string; baseText: string; detached: boolean
  journal?: { key: string; raw: string }
  phase: 'pending' | 'waiting-save' | 'error'; error?: string
}
interface NotesSaveVerification { id: string; projectId: string; generation: number; epoch?: string; raw: string }
interface CrosslinkEditorState { sessionId: string; projectId: string; generation: number; linkId: string; base: string; text: string; composing: boolean }
export interface ExportDialogState {
  open: true
  scopeRootId: string | null
  generation: number
  source: ProjectDocV3
  draft: CrosslinkEditorState | null
  conflict: boolean
  snapshot: ProjectDocV3
  pendingLabel: boolean
}
export interface ImportDialogState { open: boolean }

const HISTORY_MAX_ENTRIES = 150
const HISTORY_MAX_BYTES = 48 * 1024 * 1024
const utf8Encoder = new TextEncoder()
const utf8ByteLength = (s: string) => utf8Encoder.encode(s).length

interface HistoryEntry { label: string; before: string; after: string; bytes: number }
export type ProjectRenameTarget = {
  id: string
  storageEpoch?: string
  legacy?: { raw: string; generation: number }
}

export interface AppState {
  persistedRaw: string | null
  generation: number
  transitionBusy: boolean
  leavePrompt: { run: () => Promise<boolean>; resolve: (ok: boolean) => void } | null
  chooseLeave: (choice: 'save' | 'discard' | 'cancel') => Promise<void>
  restoreTrash: (item: TrashItem) => Promise<boolean>
  purgeTrash: (item: TrashItem) => Promise<boolean>
  renameStoredProject: (id: string, name: string, target?: Omit<ProjectRenameTarget, 'id'>) => Promise<boolean>
  hydrated: boolean
  settings: AppSettings
  registry: ReturnType<typeof loadRegistry>
  doc: ProjectDocV3 | null
  savedHash: string | null
  saveStatus: SaveStatus
  saveError: string | null
  past: HistoryEntry[]
  future: HistoryEntry[]
  /* view state (không dirty doc) */
  camera: { x: number; y: number; zoom: number }
  cameraReady: boolean
  selection: string[]
  hoverId: string | null
  tool: Tool
  drawMode: boolean
  brush: { color: string; width: number }
  sidebar: 'open' | 'collapsed' | 'hidden'
  inspectorOpen: boolean
  inspectorTab: string | null
  minimapOn: boolean
  gridOn: boolean
  snapOn: boolean
  focusRootId: string | null
  cameraBeforeFocus: { x: number; y: number; zoom: number } | null
  search: { open: boolean; query: string; replace: string; matchCase: boolean; inNotes: boolean; index: number; matches: string[] }
  editor: EditorState | null
  crosslinkEditor: CrosslinkEditorState | null
  /* dialogs */
  importOpen: boolean
  exportOpen: ExportDialogState | null
  settingsOpen: boolean
  shortcutsOpen: boolean
  recovery: { open: boolean; candidates: RecoveryCandidate[] }
  confirm: { message: string; detail?: string; danger?: boolean; onOk: () => void | boolean | Promise<boolean | void> } | null
  layoutPickerOpen: boolean
  toasts: Toast[]
  /* internals */
  _autosaveTimer: ReturnType<typeof setTimeout> | null
  _journalTimer: ReturnType<typeof setTimeout> | null
  _notesJournalReconciliations: NotesJournalReconciliation[]
  _notesSaveVerification: NotesSaveVerification | null
  _unwatch: (() => void) | null

  init: () => void
  _startWatch: () => void
  /* project ops */
  createProject: (name?: string) => Promise<boolean>
  openProject: (id: string) => Promise<boolean>
  renameProject: (name: string) => boolean
  duplicateProject: (id: string) => Promise<boolean>
  deleteProject: (id: string) => void
  removeRecent: (id: string) => Promise<boolean>
  openNativeDoc: (doc: ProjectDocV3, options?: NativeComparisonOptions & { taskId?: string }) => Promise<boolean>
  importOutline: (doc: ProjectDocV3, options?: { validationSource?: ImportValidationSource }) => Promise<boolean>
  closeProject: () => Promise<boolean>
  /* commands */
  dispatch: (cmd: Command, label: string) => boolean
  undo: () => void
  redo: () => void
  /* save */
  saveNow: (keepCrosslinkDraft?: boolean) => Promise<SaveResult>
  scheduleAutosave: () => void
  resolveConflictReload: () => Promise<boolean>
  resolveConflictSaveAs: () => Promise<boolean>
  /* view */
  setCamera: (c: { x: number; y: number; zoom: number }) => void
  setSelection: (ids: string[]) => void
  toggleSelection: (id: string, additive: boolean) => void
  setTool: (t: Tool) => void
  setDrawMode: (v: boolean) => void
  setBrush: (b: Partial<AppState['brush']>) => void
  setSidebar: (s: 'open' | 'collapsed' | 'hidden') => void
  setInspector: (open: boolean, tab?: string | null) => void
  setMinimap: (v: boolean) => void
  setGrid: (v: boolean) => void
  setSnap: (v: boolean) => void
  focusBranch: (id: string) => void
  exitFocus: () => void
  openSearch: (v: boolean) => void
  setSearch: (s: Partial<AppState['search']>) => void
  setSettings: (patch: Partial<AppSettings>) => Promise<boolean>
  resetSettingsGroup: (group: 'general' | 'map' | 'canvas' | 'storage') => void
  /* editor + draft journal */
  startEdit: (nodeId: string, field: 'title' | 'notes', options?: { selectAllOnStart?: boolean }) => void
  setEditorComposing: (sessionId: string, composing: boolean) => void
  finishNotesComposition: (target: NotesCompositionTarget, text: string) => boolean
  updateDraft: (text: string) => void
  commitEdit: () => boolean
  cancelEdit: () => void
  updateCrosslinkDraft: (id: string, text: string, composing?: boolean) => string | undefined
  finishCrosslinkComposition: (sessionId: string, text: string) => void
  commitCrosslinkEdit: (nativeClosing?: boolean) => boolean
  cancelCrosslinkEdit: (id: string) => void
  /* dialogs */
  setImportOpen: (v: boolean) => void
  openExport: (scopeRootId?: string | null) => void
  closeExport: () => void
  setSettingsOpen: (v: boolean) => void
  setShortcutsOpen: (v: boolean) => void
  dismissRecovery: (i: number) => Promise<void>
  applyRecovery: (i: number, asCopy: boolean) => Promise<boolean>
  setConfirm: (c: AppState['confirm']) => void
  setLayoutPicker: (v: boolean) => void
  toast: (severity: Toast['severity'], text: string, detail?: string) => void
  dismissToast: (id: string) => void
  /* helpers */
  applyLayoutKind: (kind: LayoutKind) => void
  addNode: (parentId: string | null, text?: string, opts?: { index?: number | null; focus?: boolean }) => string | null
  addChildToSelection: (parentId?: string) => void
  addSiblingToSelection: (before?: boolean, referenceId?: string) => void
  insertParentToSelection: (nodeId: string) => void
  addFloatingTopic: (position?: { x: number; y: number }) => void
  deleteSelection: () => void
  duplicateSelection: () => void
}

function pruneSelection(doc: ProjectDocV3, selection: string[]): string[] {
  const topicIds = new Set(doc.topics.map((t) => t.id))
  const drawingIds = new Set(doc.drawings.map((d) => d.id))
  const crosslinkIds = new Set(doc.crosslinks.map((c) => c.id))
  return selection.filter((id) => {
    if (id.startsWith('drawing:')) return drawingIds.has(id.slice('drawing:'.length))
    if (id.startsWith('crosslink:')) return crosslinkIds.has(id.slice('crosslink:'.length))
    return topicIds.has(id)
  })
}

export const useApp = create<AppState>((set, get) => ({
  persistedRaw: null, generation: 0, transitionBusy: false, leavePrompt: null,
  chooseLeave: async (choice) => {
    const source = get()
    const epoch = source.doc ? projectEpoch(source, source.doc.project_id) : undefined
    const prompt = get().leavePrompt
    if (!prompt) return
    set({ leavePrompt: null })
    if (choice === 'cancel') {
      prompt.resolve(false)
      if (get().saveStatus === 'dirty') get().scheduleAutosave()
      resumeNotesDraft(source, epoch)
      return
    }
    prompt.resolve(await executeTransition(prompt.run, choice === 'save', choice === 'discard'))
  },
  hydrated: false,
  settings: defaultSettings(),
  registry: [],
  doc: null,
  savedHash: null,
  saveStatus: 'none',
  saveError: null,
  past: [],
  future: [],
  camera: { x: 0, y: 0, zoom: 1 },
  cameraReady: false,
  selection: [],
  hoverId: null,
  tool: 'select',
  drawMode: false,
  brush: { color: '#EF4444', width: 2.5 },
  sidebar: 'open',
  inspectorOpen: false,
  inspectorTab: null,
  minimapOn: false,
  gridOn: false,
  snapOn: false,
  focusRootId: null,
  cameraBeforeFocus: null,
  search: { open: false, query: '', replace: '', matchCase: false, inNotes: false, index: 0, matches: [] },
  editor: null,
  crosslinkEditor: null,
  importOpen: false,
  exportOpen: null,
  settingsOpen: false,
  shortcutsOpen: false,
  recovery: { open: false, candidates: [] },
  confirm: null,
  layoutPickerOpen: false,
  toasts: [],
  _autosaveTimer: null,
  _journalTimer: null,
  _notesJournalReconciliations: [],
  _notesSaveVerification: null,
  _unwatch: null,

  /* ---------------- init ---------------- */
  init: () => {
    const initialize = (protection?: TransferRecoveryProtection) => {
      if (get().hydrated) return
      try {
        const settings = loadSettings()
        const unreadable = new Set<string>()
        let registryUnavailable = false
        const registry = loadRegistry(id => { if (id) unreadable.add(id); else registryUnavailable = true }, true)
        const backupConflicts = new Set<string>()
        const candidates = collectRecoveryCandidates(id => unreadable.add(id), protection, id => backupConflicts.add(id))
        if (!protection?.unavailable) clearCleanShutdownFlag()
        set({ hydrated: true, settings, registry, recovery: { open: candidates.length > 0, candidates } })
        applyAppearance(settings.appearance)
        applyReduceMotion(settings.reduceMotion)
        // Áp dụng mặc định Canvas từ Cài đặt (trước đây 3 toggle này chỉ lưu,
        // không có code nào đọc để áp dụng)
        set({ gridOn: settings.gridVisible, snapOn: settings.snapToGrid, minimapOn: settings.minimapDefault })
        // mở project gần nhất
        const lastId = settings.lastProjectId
        if (lastId && (registryUnavailable || registry.some(m => m.id === lastId))) {
          if (loadProject(lastId)) void requestTransition(() => openStored(lastId, false, registryUnavailable))
          else unreadable.add(lastId)
        }
        if (backupConflicts.size) get().toast('warn', 'Bản sao lưu cùng revision có nội dung khác nhau',
          [...backupConflicts].map(id => registry.find(row => row.id === id)?.name ?? id).join(', '))
        if (unreadable.size) get().toast('warn', 'Một số dữ liệu không đọc được', [...unreadable].map(id => registry.find(m => m.id === id)?.name ?? id).join(', '))
        window.addEventListener('pagehide', flushCameraSession)
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'hidden') void flushCameraSession()
        })
        window.addEventListener('beforeunload', (event) => {
          const cur = get()
          if (isUntouchedRegistryReadOnly(cur)) return
          if (hasUnsaved(cur)) { event.preventDefault(); event.returnValue = ''; return }
          try { markCleanShutdown() } catch { /* never discard document on a storage error */ }
        })
        get()._startWatch()
      } catch (e) { set({ hydrated: true }); reportError('Không đọc được dữ liệu lưu trữ', e) }
    }
    if (get().hydrated) return
    if (!hasNativeTransferBridge()) initialize()
    else if (navigator.locks) {
      void withStorageWrite(async () => initialize(await readTransferRecoveryProtection()))
        .catch(() => initialize({ unavailable: true }))
    } else void readTransferRecoveryProtection().then(initialize)
  },

  _startWatch: () => {
    const st = get()
    const doc = st.doc
    st._unwatch?.()
    if (!doc) { set({ _unwatch: null }); return }
    const check = () => {
      try {
        const cur = get()
        if (cur.doc?.project_id === doc.project_id && (projectRaw(doc.project_id) !== cur.persistedRaw
          || !isRegistryReadOnly(cur) && loadRegistry().find(item => item.id === doc.project_id)?.storageEpoch !== projectEpoch(cur, doc.project_id))) {
          if (cur.saveStatus !== 'conflict') cur.toast('warn', 'Xung đột tệp', 'Dự án đã thay đổi hoặc bị xóa ở tab khác. Chọn Tải lại hoặc Lưu thành.')
          set({ saveStatus: 'conflict' })
        }
      } catch (e) { reportError('Không đọc được dữ liệu', e) }
    }
    const stop = watchProjectConflict(doc.project_id, check)
    const visible = () => { if (document.visibilityState === 'visible') check() }
    window.addEventListener('focus', check)
    document.addEventListener('visibilitychange', visible)
    const un = () => { stop(); window.removeEventListener('focus', check); document.removeEventListener('visibilitychange', visible) }
    set({ _unwatch: un })
    check()
  },

  /* ---------------- project ops ---------------- */
  createProject: (name) => requestTransition(async () => {
    const st = get()
    const doc = newProjectDoc(uniqueName(name || 'Dự án mới', st.registry.map(m => m.name)))
    doc.layout = defaultLayout(st.settings.defaultLayout as LayoutKind)
    doc.theme_id = st.settings.defaultTheme
    doc.topics[0].text = doc.name
    return writeCandidate('create:' + st.generation + ':' + (name || 'Dự án mới'), doc, true)
  }),
  openProject: async (id) => {
    const st = get()
    if (st.doc?.project_id !== id) return requestTransition(() => openStored(id, true))
    if (st.transitionBusy || st.leavePrompt) return false
    try {
      await setRecentVisibility(id, false, { generation: st.generation, epoch: projectEpoch(st, id) })
      return true
    } catch (error) {
      reportError('Không cập nhật được danh sách', error)
      return false
    }
  },
  renameProject: (name) => {
    const st = get()
    return !!st.doc && st.dispatch({ type: 'renameProject', before: st.doc.name, after: name }, 'Đổi tên dự án')
  },
  renameStoredProject: async (id, name, target) => {
    try {
      const original = projectRaw(id)
      const expected = target ?? loadRegistry().find(meta => meta.id === id)
      return await withStorageWrite(async () => {
        const before = get()
        const protection = hasNativeTransferBridge() ? await readTransferRecoveryProtection() : undefined
        if (get().generation !== before.generation || get().doc !== before.doc || get().editor !== before.editor) {
          throw new Error('Phiên đang làm việc đã thay đổi trong lúc xác minh quyền ghi.')
        }
        const registry = loadRegistry()
        const meta = registry.find(entry => entry.id === id)
        const raw = projectRaw(id)
        const st = get()
        const legacy = target?.legacy
        const identity = activeProjectIdentity
        const openedLegacyHere = legacy && expected?.storageEpoch === undefined
          && meta?.storageEpoch !== undefined && st.doc?.project_id === id
          && identity?.id === id && identity.epoch === meta.storageEpoch
          && identity.generation === st.generation && st.generation === legacy.generation + 1
          && identity.initialEpochRaw === raw && legacy.raw === raw
        if (!expected || !meta || (meta.storageEpoch !== expected.storageEpoch && !openedLegacyHere)
          || !raw || raw !== original || (legacy && legacy.raw !== raw)
          || isTrashRestorePending(id, meta.storageEpoch, protection)
          || (st.doc?.project_id === id && (projectEpoch(st, id) !== meta.storageEpoch || st.persistedRaw !== raw))) {
          set({ registry: loadRegistry(undefined, true) })
          throw new Error('Dự án đã thay đổi hoặc đang khôi phục. Hãy chọn lại dự án trước khi đổi tên.')
        }
        if (st.doc?.project_id === id) return st.renameProject(name)
        const doc = readStoredProject(raw, id)
        if (!doc) throw new Error('Dữ liệu dự án không hợp lệ.')
        const res = applyCommand(doc, { type: 'renameProject', before: doc.name, after: name })
        if (!res.ok) throw new Error(res.error)
        const result = persistProjectLocked(doc, raw, { auxiliaryProtection: protection, identity: { storageEpoch: meta.storageEpoch } })
        if (result.kind !== 'saved') throw new Error(result.message)
        set({ registry: loadRegistry(undefined, true) })
        return true
      })
    } catch (e) { reportError('Đổi tên thất bại', e); return false }
  },
  duplicateProject: async (id) => {
    try {
      const st = get()
      if (st.transitionBusy || st.leavePrompt) return false
      const src = st.doc?.project_id === id ? st.doc : loadProject(id)
      if (!src) throw new Error('Dự án không tồn tại')
      const copy = { ...structuredClone(src), project_id: uuid(), name: uniqueName(`${src.name} (bản sao)`, st.registry.map(m => m.name)), document_revision: 1 }
      const key = 'duplicate:' + id
      const copyId = pendingCandidates.get(key)?.doc.project_id ?? copy.project_id
      const ok = await writeCandidate(key, copy, false, false, null, undefined, legacyCopySource(src, id, st))
      if (ok) st.toast('success', 'Đã nhân bản dự án', get().registry.find(m => m.id === copyId)?.name)
      return ok
    } catch (e) { reportError('Nhân bản thất bại', e); return false }
  },
  deleteProject: (id) => {
    const meta = loadRegistry().find(m => m.id === id)
    let expected: string | null | undefined
    let trashed: TrashItem | undefined
    let sourceRemoved = false
    get().setConfirm({ message: `Chuyển "${meta?.name ?? id}" vào thùng rác?`, detail: 'Dự án chưa bị xóa vĩnh viễn.', danger: true,
      onOk: () => {
        const run = async () => {
          const source = get()
          try {
            await withStorageWrite(async () => {
              const protection = await currentAuxiliaryProtection()
              const st = get()
              try {
                const raw = projectRaw(id)
                assertRegistryTarget(id, readStoredProject(raw, id))
                if (expected === undefined) expected = st.doc?.project_id === id ? st.persistedRaw : raw
                const storedMeta = loadRegistry().find(meta => meta.id === id)
                if (isTrashRestorePending(id, storedMeta?.storageEpoch, protection)) throw new Error(pendingTrashRestoreMessage)
                if ((raw !== null && (raw !== expected || storedMeta?.storageEpoch !== meta?.storageEpoch
                  || (st.doc?.project_id === id && storedMeta?.storageEpoch !== projectEpoch(st, id)))) || (!raw && !trashed)) {
                  throw new Error('Dự án đã thay đổi hoặc bị xóa ở tab khác.')
                }
                const items = trashList()
                if (raw !== null && !trashed) {
                  const doc = readStoredProject(raw, id)
                  if (!doc) throw new Error('Không đọc được dự án cần đưa vào thùng rác.')
                  const restoreMarkers = items.filter(item => item.restoreId === id)
                  const retired = restoreMarkers.length === 1
                    ? restoreMarkers.filter(item => inspectTrashRestore(item, raw, storedMeta, undefined, protection) === 'complete') : []
                  const previous = items.find(item => item.id === id)
                  if (previous && (!isValidTrashItem(previous) || !retired.includes(previous) && previous.restoreId)) {
                    throw new Error('Mục khôi phục cũ chưa xác minh được. Dữ liệu được giữ nguyên.')
                  }
                  trashed = pushTrash(doc, retired, storedMeta?.storageEpoch ?? null,
                    e => get().toast('warn', 'Chưa dọn hết dữ liệu phụ Thùng rác', String(e)), protection)
                }
                const saved = trashList().find(item => item.id === id)
                if (!trashed || !isSameTrashItem(saved, trashed)) {
                  throw new Error('Không xác thực được bản trong thùng rác.')
                }
                if (raw !== null) localStorage.removeItem(STORAGE_KEYS.project(id))
                if (projectRaw(id) !== null) throw new Error('Không xác thực được thao tác xóa.')
                sourceRemoved = true
                removeMeta(id)
                if (loadRegistry().some(item => item.id === id)) throw new Error('Không cập nhật được danh sách dự án.')
                const settings = loadSettings()
                if (settings.lastProjectId === id) {
                  saveSettings({ ...settings, lastProjectId: null })
                  if (loadSettings().lastProjectId === id) throw new Error('Không cập nhật được dự án mở gần nhất.')
                }
                const journalKey = saved.scopedAuxiliary?.includes('journal') && saved.sourceStorageEpoch
                  ? generationAuxiliaryKey('journal', id, saved.sourceStorageEpoch) : STORAGE_KEYS.journal(id)
                const journal = localStorage.getItem(journalKey)
                const owner = source.doc?.project_id === id ? source : st.doc?.project_id === id ? st : null
                if (journal !== null && owner && closeOwnsDraft(owner, journal) && !isAuxiliaryProtected('journal', journalKey, journal, protection) && localStorage.getItem(journalKey) === journal) {
                  clearDraftJournal(id, journalKey)
                  if (localStorage.getItem(journalKey) !== null) throw new Error('Không dọn được bản nháp.')
                }
              } catch (error) {
                const current = get()
                if (source.doc?.project_id === id && current.doc?.project_id === id
                  && current.generation === source.generation) {
                  let saveStatus: 'conflict' | 'error' | undefined
                  try {
                    const raw = projectRaw(id)
                    const storedMeta = loadRegistry().find(entry => entry.id === id)
                    if (raw === null || raw !== current.persistedRaw
                      || !storedMeta || storedMeta.storageEpoch !== projectEpoch(current, id)) saveStatus = 'conflict'
                  } catch { saveStatus = 'error' }
                  if (saveStatus) set({ saveStatus, saveError: String(error) })
                }
                throw error
              }
            })
          } catch (error) {
            try { set({ registry: loadRegistry(undefined, true), settings: loadSettings() }) } catch { /* storage unavailable */ }
            reportError('Chuyển vào thùng rác thất bại', error)
            return false
          }
          if (get().doc?.project_id === id) deactivate()
          set({ registry: loadRegistry(undefined, true), settings: loadSettings() })
          get().toast('info', 'Đã chuyển vào thùng rác')
          return true
        }
        return requestTransition(run, sourceRemoved || get().doc?.project_id !== id)
      },
    })
  },
  removeRecent: async (id) => {
    try { await setRecentVisibility(id, true); return true }
    catch (e) { reportError('Không cập nhật được danh sách', e); return false }
  },
  openNativeDoc: async (doc, options) => {
    try {
      doc = structuredClone(doc); options = options && { ...options }
      assertValidImportedProject(doc, { validationSource: options?.validationSource })
      assertImportGeometry(doc)
    }
    catch (e) { reportError('Tệp dự án không hợp lệ', e); return Promise.resolve(false) }
    const st = get()
    const taskId = options?.taskId ?? `oneshot:${doc.project_id}:${uuid()}`
    const verified = verifiedNativeWrites.get(taskId)
    if (!verified && st.doc?.project_id === doc.project_id
      && !loadRegistry().find(meta => meta.id === doc.project_id)?.pendingNativeOpen) {
      try {
        const { check, alreadyCurrent } = await withStorageWrite(() => {
          const check = inspectNativeImportId(doc, options)
          const current = get()
          const alreadyCurrent = check.kind === 'equivalent' && current.generation === st.generation
            && current.persistedRaw === check.raw && !hasUnsaved(current)
          return { check, alreadyCurrent }
        })
        if (check.kind === 'collision') {
          reportError('Không thể mở giữ ID', check.message)
          return false
        }
        if (alreadyCurrent) return true
      } catch (error) {
        reportError('Không thể mở giữ ID', error)
        return false
      }
    }
    return requestTransition(async () => {
      assertImportGeometry(doc)
      const entry = verifiedNativeWrites.get(taskId)
      const expectedCandidateRaw = JSON.stringify(doc)
      const canRetryVerified = !!entry && entry.projectId === doc.project_id && entry.candidateRaw === expectedCandidateRaw
        && entry.normalizedV3RevisionZero === options?.normalizedV3RevisionZero
        && entry.ignoreUpdatedAt === options?.ignoreUpdatedAt
      if (entry && !canRetryVerified) verifiedNativeWrites.delete(taskId)
      let protection: TransferRecoveryProtection | undefined
      const r = await commitNativeOpen(doc, {
        ...options, proof: canRetryVerified ? entry.proof : undefined,
        beforeOpen: hasNativeTransferBridge() ? async () => { protection = await readTransferRecoveryProtection() } : undefined,
        onOpen: (opened, raw) => activate(opened, raw, false, protection),
      })
      if (r.kind === 'error') {
        if (r.proof) {
          verifiedNativeWrites.set(taskId, {
            projectId: doc.project_id, candidateRaw: expectedCandidateRaw, proof: r.proof,
            normalizedV3RevisionZero: options?.normalizedV3RevisionZero, ignoreUpdatedAt: options?.ignoreUpdatedAt,
          })
        }
        reportError('Mở dự án nhập thất bại', r.message)
        return false
      }
      if (r.kind === 'conflict') {
        if (r.dropVerified) verifiedNativeWrites.delete(taskId)
        reportError('Xung đột project_id khi nhập', r.message)
        return false
      }
      verifiedNativeWrites.delete(taskId)
      return true
    })
  },
  importOutline: (doc, options) => {
    try {
      doc = structuredClone(doc); options = options && { ...options }
      assertValidImportedProject(doc, { validationSource: options?.validationSource })
      assertImportGeometry(doc)
    }
    catch (e) { reportError('Tệp dự án không hợp lệ', e); return Promise.resolve(false) }
    return requestTransition(async () => {
      assertValidImportedProject(doc, { validationSource: options?.validationSource })
      assertImportGeometry(doc)
      const ok = await writeCandidate('import:' + doc.project_id, doc, true)
      if (ok) get().toast('success', 'Đã tạo dự án từ tệp nhập', get().doc!.name)
      return ok
    })
  },
  closeProject: () => requestTransition(async () => {
    await withStorageWrite(() => saveSettings({ ...loadSettings(), lastProjectId: null }))
    deactivate()
    set({ settings: loadSettings() })
    return true
  }),
  restoreTrash: async (expected) => {
    try {
      if (get().transitionBusy || get().leavePrompt) return false
      const restored = await withStorageWrite(async () => {
        const protection = await currentAuxiliaryProtection()
        if (protection?.unavailable) throw new Error('Chưa đọc được bằng chứng bảo vệ Transfer. Hãy thử lại.')
        const items = trashList()
        let item = items.find(item => item.id === expected.id)
        if (!isSameTrashItem(item, expected)) throw new Error('Mục trong thùng rác đã thay đổi hoặc không còn tồn tại.')
        if (!isValidTrashItem(item) || items.filter(entry => entry.id === expected.id).length !== 1) {
          throw new Error('Tài liệu trong thùng rác không hợp lệ.')
        }
        const registry = loadRegistry()
        const sourceId = item.id
        const restoreId = item.restoreId ?? (projectRaw(sourceId) !== null ? uuid() : sourceId)
        assertRegistryTarget(restoreId)
        const candidate = trashCandidate(item, restoreId)
        const candidateRaw = JSON.stringify(candidate)
        const current = projectRaw(restoreId)
        const meta = registry.find(entry => entry.id === restoreId)
        const markers = items.filter(entry => entry.restoreId === restoreId)
        if (markers.length && (markers.length !== 1 || markers[0] !== item)) {
          throw new Error('Không xác minh được đích khôi phục. Dữ liệu được giữ nguyên.')
        }
        if (item.restoreId) {
          const verified = inspectTrashRestore(item, current, meta, undefined, protection)
          if (verified === 'invalid') throw new Error('Bản khôi phục không khớp hoặc đã bị xóa. Dữ liệu được giữ nguyên.')
          if (verified === 'complete') {
            removeVerifiedTrashItem(item, true, protection)
            return readStoredProject(current, restoreId)!
          }
        }
        if (meta?.storageEpoch && meta.storageEpoch === item.restoreEpoch) {
          item = restoreScopedAuxiliary(item, protection)
          removeVerifiedTrashItem(item, true, protection)
          return readStoredProject(current, restoreId)!
        }
        const orphan = meta && restoreId === sourceId && current === null && !item.restorePrepared
          && matchesTrashSource(item, meta) ? meta : undefined
        if (meta && !orphan) throw new Error('Metadata hiện tại không khớp dự án trong thùng rác.')
        if (!item.restoreId) {
          if (current !== null) throw new Error('ID khôi phục không còn trống.')
          item = updateVerifiedTrashItem(item, {
            ...item, restoreId, restoreEpoch: uuid(),
            sourceStorageEpoch: orphan ? orphan.storageEpoch ?? null : item.sourceStorageEpoch,
          })
        }
        const { restoreEpoch } = item
        if (!restoreEpoch) throw new Error('Thiếu định danh lượt khôi phục.')
        // Reserve before removing the old row so even an interrupted restore cannot revive its old epoch.
        if (orphan) {
          removeMeta(restoreId)
          if (loadRegistry().some(entry => entry.id === restoreId)) throw new Error('Không xác thực được việc dọn metadata cũ.')
        }
        if ((current !== null && current !== candidateRaw) || (item.restorePrepared && current === null)) {
          throw new Error('Bản khôi phục đã thay đổi hoặc đã bị xóa. Dữ liệu được giữ nguyên.')
        }
        if (current === null) {
          const result = saveProjectAtomic(candidate)
          if (!result.ok) throw new Error(result.error)
        }
        if (projectRaw(restoreId) !== candidateRaw) throw new Error('Không xác thực được tài liệu khôi phục.')
        if (!item.restorePrepared) item = updateVerifiedTrashItem(item, {
          ...item, restorePrepared: true,

        })
        item = prepareRestoreAuxiliary(item, protection)
        item = restoreScopedAuxiliary(item, protection)
        const sourceEpoch = item.sourceStorageEpoch
        if (restoreId === sourceId && typeof sourceEpoch === 'string') {
          item = restoreScopedAuxiliary(item, protection)
          const session = loadSession(restoreId)
          if (session?.storageEpoch === sourceEpoch) {
            saveSession(restoreId, { ...session, storageEpoch: restoreEpoch })
          }
        }
        const restoredMeta = restoredProjectMetadata(item, candidate, restoreEpoch)
        upsertMeta(restoredMeta)
        if (JSON.stringify(rawRegistryEntry(restoreId)) !== JSON.stringify(restoredMeta)) {
          throw new Error('Không xác thực được metadata của bản khôi phục.')
        }
        removeVerifiedTrashItem(item, true, protection)
        return candidate
      })
      set({ registry: loadRegistry(undefined, true) })
      get().toast('success', 'Đã khôi phục dự án', restored.name)
      return true
    } catch (e) { reportError('Khôi phục thất bại', e); return false }
  },
  purgeTrash: async (expected) => {
    const id = expected.id
    try {
      const keptAuxiliary = await withStorageWrite(async () => {
        const protection = await currentAuxiliaryProtection()
        const items = trashList()
        const item = items.find(item => item.id === id)
        if (!isSameTrashItem(item, expected)) throw new Error('Mục trong thùng rác đã thay đổi hoặc không còn tồn tại.')
        if (!isValidTrashItem(item) || items.filter(entry => entry.id === id).length !== 1) {
          throw new Error('Tài liệu trong thùng rác không hợp lệ.')
        }
        if (projectRaw(id) !== null || (item.restoreId && projectRaw(item.restoreId) !== null)) {
          throw new Error('Dự án hoặc bản khôi phục vẫn tồn tại. Hãy thử Khôi phục để hoàn tất.')
        }
        assertRegistryTarget(id)
        if (item.restoreId && (items.filter(entry => entry.restoreId === item.restoreId).length !== 1
          || inspectTrashRestore(item, null, loadRegistry().find(meta => meta.id === item.restoreId)) === 'invalid')) {
          throw new Error('Không xác minh được lượt khôi phục. Dữ liệu được giữ nguyên.')
        }
        if (items.some(entry => entry !== item && entry.restoreId === id)) {
          throw new Error('Dự án đang được dùng làm đích khôi phục.')
        }
        return purgeVerifiedTrashItem(item, protection)
      })
      if (keptAuxiliary) get().toast('info', 'Đã xóa mục Thùng rác', 'Dữ liệu phụ chưa rõ quyền sở hữu được giữ lại.')
      ownedCommittedJournals.delete(id)
      const candidates = get().recovery.candidates.filter(candidate => candidate.projectId !== id)
      set({ registry: loadRegistry(undefined, true), settings: loadSettings(), recovery: { candidates, open: get().recovery.open && candidates.length > 0 } })
      return true
    } catch (e) { reportError('Xóa thất bại', e); return false }
  },

  /* ---------------- commands (LOCK-06) ---------------- */
  dispatch: (cmd, label) => {
    const st = get()
    if (!st.doc || st.transitionBusy || st.leavePrompt) return false
    if (st.crosslinkEditor?.composing) {
      st.toast('warn', finishCompositionMessage)
      return false
    }
    if (st.saveStatus === 'conflict') {
      st.toast('warn', 'Đang có xung đột tệp', 'Hãy Tải lại hoặc Lưu thành trước khi chỉnh sửa.')
      return false
    }
    const currentTopic = cmd.type === 'setText' ? getTopic(st.doc, cmd.id) : null
    const titleWillChange = cmd.type === 'setText' && !!currentTopic && currentTopic.text !== cmd.after
    const before = JSON.stringify(st.doc)
    const draft = structuredClone(st.doc)
    const res = applyCommand(draft, cmd)
    if (!res.ok) {
      st.toast('error', res.error ?? 'Lệnh thất bại')
      return false
    }
    try { fitChangedFixedNodes(st.doc, draft) }
    catch (e) { st.toast('error', e instanceof Error ? e.message : 'Không thể tính kích thước node'); return false }
    if (!titleWillChange) {
      const unchanged = { ...draft, document_revision: st.doc.document_revision, updated_at: st.doc.updated_at }
      if (JSON.stringify(unchanged) === before) return true
    }
    const after = JSON.stringify(draft)
    const entry: HistoryEntry = { label, before, after, bytes: utf8ByteLength(after) + utf8ByteLength(before) }
    const past = [...st.past, entry]
    // giới hạn history (19.2): số entry + bộ nhớ
    let total = past.reduce((a, e) => a + e.bytes, 0)
    while (past.length > HISTORY_MAX_ENTRIES || total > HISTORY_MAX_BYTES) {
      const removed = past.shift()
      total -= removed?.bytes ?? 0
      if (!removed) break
    }
    const parentId = cmd.type === 'deleteOnly' ? getTopic(st.doc, cmd.id)?.parent_id : undefined
    const selection = cmd.type === 'deleteOnly'
      ? parentId && getTopic(draft, parentId) ? [parentId] : []
      : pruneSelection(draft, st.selection)
    set({ doc: draft, past, future: [], saveStatus: 'dirty', selection, ...afterDocumentChange(st, draft) })
    get().scheduleAutosave()
    return true
  },
  undo: () => {
    const current = get()
    if (!current.doc || current.transitionBusy || current.leavePrompt || current.saveStatus === 'conflict') return
    if (!current.commitCrosslinkEdit()) return
    const st = get()
    if (!st.past.length || !st.doc) return
    const entry = st.past[st.past.length - 1]
    const curJson = JSON.stringify(st.doc)
    const restored = JSON.parse(entry.before) as ProjectDocV3
    restored.document_revision = st.doc.document_revision + 1 // Undo tạo revision mới (19.1)
    restored.updated_at = new Date().toISOString()
    set({
      doc: restored,
      past: st.past.slice(0, -1),
      // future entry giữ cùng semantics với past entry: before=pre-cmd, after=post-cmd.
      // entry.before = pre-cmd (đang restore về); curJson = post-cmd (đang rời đi).
      future: [...st.future, { label: entry.label, before: entry.before, after: curJson, bytes: entry.bytes }],
      saveStatus: 'dirty',
      selection: pruneSelection(restored, st.selection),
      ...afterDocumentChange(st, restored),
    })
    get().scheduleAutosave()
  },
  redo: () => {
    const current = get()
    if (!current.future.length || !current.doc || current.transitionBusy || current.leavePrompt || current.saveStatus === 'conflict') return
    if (!current.commitCrosslinkEdit()) return
    const st = get()
    if (!st.future.length || !st.doc) return
    const entry = st.future[st.future.length - 1]
    const curJson = JSON.stringify(st.doc)
    const restored = JSON.parse(entry.after) as ProjectDocV3
    restored.document_revision = st.doc.document_revision + 1
    restored.updated_at = new Date().toISOString()
    set({
      doc: restored,
      future: st.future.slice(0, -1),
      // past entry: before=pre-cmd, after=post-cmd. curJson=pre-cmd (đang rời đi), entry.after=post-cmd (đang restore về).
      past: [...st.past, { label: entry.label, before: curJson, after: entry.after, bytes: entry.bytes }],
      saveStatus: 'dirty',
      selection: pruneSelection(restored, st.selection),
      ...afterDocumentChange(st, restored),
    })
    get().scheduleAutosave()
  },

  /* ---------------- save (LOCK-09) ---------------- */
  saveNow: (keepCrosslinkDraft = false) => {
    const current = get()
    if (!current.doc || current.leavePrompt) return Promise.resolve({ kind: 'cancelled' as const })
    if (current.saveStatus === 'conflict') return Promise.resolve({ kind: 'conflict' as const, message: 'Hãy Tải lại hoặc Lưu thành.' })
    if (isRegistryReadOnly(current)) {
      const message = 'Danh sách dự án bị lỗi. Bạn vẫn có thể Xuất nội dung.'
      if (!keepCrosslinkDraft) reportError('Không thể ghi an toàn', message)
      return Promise.resolve({ kind: 'error' as const, message })
    }
    if (!keepCrosslinkDraft && (current.editor?.composing || current.crosslinkEditor?.composing)) {
      current.toast('warn', finishCompositionMessage)
      return Promise.resolve({ kind: 'cancelled' as const })
    }
    if (!keepCrosslinkDraft && !get().commitEdit()) return Promise.resolve({ kind: 'cancelled' as const })
    if (!keepCrosslinkDraft && !get().commitCrosslinkEdit()) {
      return Promise.resolve({ kind: 'cancelled' as const })
    }
    const st = get()
    if (!st.doc) return Promise.resolve({ kind: 'cancelled' as const })
    if (activeSave) {
      const generation = st.generation
      const raw = JSON.stringify(st.doc)
      if (activeSave.generation === generation && activeSave.raw === raw) return activeSave.promise
      return activeSave.promise.then(result => {
        if (result.kind !== 'saved' || get().generation !== generation) return result
        return get().saveNow(true)
      })
    }
    const snapshot = structuredClone(st.doc)
    const generation = st.generation
    const raw = JSON.stringify(snapshot)
    const verification: NotesSaveVerification = { id: uuid(), projectId: snapshot.project_id, generation, epoch: projectEpoch(st, snapshot.project_id), raw }
    if (st._autosaveTimer) clearTimeout(st._autosaveTimer)
    set({ saveStatus: 'saving', _autosaveTimer: null, _notesSaveVerification: verification })
    const promise = (async (): Promise<SaveResult> => {
      // A waiting-save reconciliation has no unresolved promise: save must be able to advance it.
      let notesTasks = liveNotesReconciliations(st)
      if (notesTasks.length) await Promise.all(notesTasks.map(task => notesReconciliationWrites.get(task.id)))
      const notesOutcomes = new Map<string, NotesReconciliationOutcome>()
      let failedNotesTask: NotesJournalReconciliation | undefined
      let journalRaw: string | null = null
      let journalKey: string | null = null
      const saveOptions: NonNullable<Parameters<typeof persistProject>[2]> = {
        backupCount: st.settings.backupCount,
        legacyDepths: activeProjectIdentity?.id === snapshot.project_id && activeProjectIdentity.generation === generation
          ? activeProjectIdentity.legacyDepths : undefined,
        beforeLockedSave: async () => { saveOptions.auxiliaryProtection = await currentAuxiliaryProtection() },
        beforeSave: () => {
          notesTasks = liveNotesReconciliations(get()).filter(task => task.projectId === snapshot.project_id && task.generation === generation)
          journalKey = projectJournalKey(st, snapshot.project_id)
          journalRaw = journalKey === null ? null : localStorage.getItem(journalKey)
        },
        identity: { storageEpoch: projectEpoch(st, snapshot.project_id) },
        afterSave: () => {
          if (notesTasks.length) {
            for (const task of notesTasks) {
              try { notesOutcomes.set(task.id, reconcileNotesJournalLocked(task, saveOptions.auxiliaryProtection, { raw, source: st.doc!, verificationId: verification.id })) }
              catch (error) { failedNotesTask = task; throw error }
            }
            // A newer editor may have committed while an older notes cleanup was pending.
            // Preserve unrelated journals; retain the normal cleanup for that verified commit.
            if (!journalRaw || !ownsCommittedDraft(st, journalRaw)) return
          }
          if (!journalKey || !journalRaw || isAuxiliaryProtected('journal', journalKey, journalRaw, saveOptions.auxiliaryProtection)
            || localStorage.getItem(journalKey) !== journalRaw
            || get().editor?.draft !== get().editor?.baseText) return
          const journal = readDraftJournal(snapshot.project_id, journalKey)
          if (!journal) return
          const node = snapshot.topics.find(t => t.id === journal.node_id)
          const savedDraft = node && (journal.field === 'title' ? node.text : node.notes ?? '') === journal.draft_text
          const ownedDraft = ownsCommittedDraft(st, journalRaw) && snapshot.document_revision > journal.base_document_revision
          if (savedDraft || ownedDraft) {
            clearDraftJournal(snapshot.project_id, journalKey)
            ownedCommittedJournals.delete(snapshot.project_id)
          }
        },
       }
      if (!hasNativeTransferBridge()) delete saveOptions.beforeLockedSave
      const r = await persistProject(snapshot, st.persistedRaw, saveOptions)
      if (get().generation !== generation) return { kind: 'cancelled' }
      if (r.kind === 'error') {
        if (failedNotesTask) finishNotesReconciliation(failedNotesTask, 'error', r.message)
        if (r.writtenRaw !== undefined) set({ persistedRaw: r.writtenRaw })
        set({ saveStatus: 'error', saveError: r.message })
        get().toast('error', 'Lỗi lưu', r.message + '. Nội dung vẫn được giữ; hãy thử lại hoặc Xuất.')
        return { kind: 'error', message: r.message }
      }
      if (r.kind === 'conflict') {
        set({ saveStatus: 'conflict' })
        get().toast('warn', 'Xung đột tệp', r.message)
        return r
      }
      const documentDirty = JSON.stringify(get().doc) !== raw
      for (const task of notesTasks) {
        const outcome = notesOutcomes.get(task.id)
        if (outcome) finishNotesReconciliation(task, outcome)
      }
      set({ persistedRaw: r.raw, savedHash: simpleHash(raw), registry: loadRegistry(undefined, true), saveStatus: documentDirty ? 'dirty' : 'clean', saveError: null,
        ...(get()._notesSaveVerification?.id === verification.id ? { _notesSaveVerification: null } : {}) })
      if (documentDirty && get().settings.autosaveEnabled) get().scheduleAutosave()
      return { kind: 'saved', projectId: snapshot.project_id, revision: snapshot.document_revision, stillDirty: documentDirty || hasEditorDraft(get()) || hasCrosslinkDraft(get()) || liveNotesReconciliations(get()).length > 0 }
    })().catch((e): SaveResult => {
      if (get().generation === generation) { set({ saveStatus: 'error', saveError: String(e) }); reportError('Lỗi lưu', e) }
      return { kind: 'error', message: String(e) }
    }).finally(() => { if (activeSave?.promise === promise) activeSave = null })
    activeSave = { generation, raw, promise }
    return promise
  },
  scheduleAutosave: () => {
    const st = get()
    if (st.saveStatus === 'conflict') return
    if (st._autosaveTimer) clearTimeout(st._autosaveTimer)
    set({ saveStatus: 'dirty', _autosaveTimer: null })
    if (!st.settings.autosaveEnabled || !st.doc || st.transitionBusy || st.leavePrompt) return
    const generation = st.generation
    const timer = setTimeout(() => {
      const current = get()
      if (current._autosaveTimer !== timer) return
      set({ _autosaveTimer: null })
      if (current.settings.autosaveEnabled && current.generation === generation && current.saveStatus === 'dirty' && !nativeCloseAttempt) void current.saveNow(true)
    }, st.settings.autosaveIntervalMs)
    set({ _autosaveTimer: timer })
  },
  resolveConflictReload: () => requestTransition(async () => {
    if (!get().doc) return false
    const ok = await openStored(get().doc!.project_id, false)
    if (ok) get().toast('info', 'Đã tải lại từ đĩa')
    return ok
  }, true, true),
  resolveConflictSaveAs: () => requestTransition(async () => {
    const st = get()
    if (!st.doc) return false
    const copy = { ...structuredClone(st.doc), project_id: uuid(), name: uniqueName(st.doc.name + (st.saveStatus === 'conflict' ? ' (bản sửa xung đột)' : ' (bản sao)'), loadRegistry().map(m => m.name)), document_revision: 1 }
    if (st.editor) {
      const node = getTopic(copy, st.editor.nodeId)
      if (node) { if (st.editor.field === 'title') node.text = st.editor.draft; else node.notes = st.editor.draft }
    }
    const draft = st.crosslinkEditor
    if (draft && hasCrosslinkDraft(st)) {
      if (draft.composing) throw new Error('Hãy hoàn tất nội dung đang nhập trước khi lưu bản sao.')
      const link = copy.crosslinks.find(c => c.id === draft.linkId)
      if (!link || (link.label ?? '') !== draft.base) throw new Error('Nhãn đường nối đã thay đổi. Bản nháp vẫn được giữ.')
      link.label = draft.text || null
    }
    const ok = await writeCandidate('saveas:' + st.generation, copy, true, false, null, undefined, legacyCopySource(st.doc, st.doc.project_id, st))
    if (ok) get().toast('success', 'Đã lưu thành bản sao mới', get().doc!.name)
    return ok
  }, true),

  /* ---------------- view ---------------- */
  setCamera: (c) => {
    set({ camera: c, cameraReady: true })
    const st = get()
    if (st.doc) {
      const camera = { ...c }
      if (_camSaveTimer) clearTimeout(_camSaveTimer)
      _flushCamera = () => writeCamera(st, camera)
      _camSaveTimer = setTimeout(flushCameraSession, 250)
    }
  },
  setSelection: (ids) => {
    if (get().editor && !get().commitEdit()) return
    const draft = get().crosslinkEditor
    if (draft && (ids.length !== 1 || ids[0] !== 'crosslink:' + draft.linkId) && !get().commitCrosslinkEdit()) return
    set({ selection: ids })
  },
  toggleSelection: (id, additive) => {
    const st = get()
    if (st.editor && !st.commitEdit()) return
    if (st.crosslinkEditor && (additive || id !== 'crosslink:' + st.crosslinkEditor.linkId) && !st.commitCrosslinkEdit()) return
    if (!additive) set({ selection: [id] })
    else set({ selection: st.selection.includes(id) ? st.selection.filter((x) => x !== id) : [...st.selection, id] })
  },
  setTool: (t) => set({ tool: t, drawMode: t !== 'select' ? true : get().drawMode }),
  setDrawMode: (v) => set({ drawMode: v, tool: v ? 'pen' : 'select' }),
  setBrush: (b) => set({ brush: { ...get().brush, ...b } }),
  setSidebar: (s) => set({ sidebar: s }),
  setInspector: (open, tab) => {
    if ((!open || tab && tab !== get().inspectorTab) && get().editor && !get().commitEdit()) return
    if (!open && !get().commitCrosslinkEdit()) return
    set({ inspectorOpen: open, inspectorTab: tab ?? get().inspectorTab })
  },
  setMinimap: (v) => set({ minimapOn: v }),
  setGrid: (v) => set({ gridOn: v }),
  setSnap: (v) => set({ snapOn: v }),
  focusBranch: (id) => {
    const st = get()
    if (!st.doc || !getTopic(st.doc, id)) return
    set({ focusRootId: id, cameraBeforeFocus: st.cameraBeforeFocus ?? st.camera })
  },
  exitFocus: () => {
    const st = get()
    set({ focusRootId: null, cameraBeforeFocus: null, camera: st.cameraBeforeFocus ?? st.camera })
  },
  openSearch: (v) => set({ search: { ...get().search, open: v, index: 0, matches: v ? get().search.matches : [] } }),
  setSearch: (s) => set({ search: { ...get().search, ...s } }),
  setSettings: async (patch) => {
    try {
      let settings!: AppSettings
      await withStorageWrite(() => {
        settings = normalizeSettings({ ...loadSettings(), ...patch }); saveSettings(settings)
        if (JSON.stringify(loadSettings()) !== JSON.stringify(settings)) throw new Error('Xác thực ghi cài đặt thất bại')
      })
      const previous = get()
      if (!settings.autosaveEnabled && previous._autosaveTimer) clearTimeout(previous._autosaveTimer)
      set({ settings, ...(settings.autosaveEnabled ? {} : { _autosaveTimer: null }) })
      if (settings.autosaveEnabled && !previous.settings.autosaveEnabled && previous.saveStatus === 'dirty') get().scheduleAutosave()
      if (patch.appearance) applyAppearance(settings.appearance)
      if (patch.reduceMotion !== undefined) applyReduceMotion(settings.reduceMotion)
      return true
    } catch (e) { reportError('Lỗi lưu cài đặt', e); return false }
  },
  resetSettingsGroup: async (group) => {
    const d = defaultSettings()
    const st = get()
    const patch: Partial<AppSettings> =
      group === 'general' ? { appearance: d.appearance, reduceMotion: d.reduceMotion, helpTooltips: d.helpTooltips }
      : group === 'map' ? { defaultLayout: d.defaultLayout, defaultTheme: d.defaultTheme }
      : group === 'canvas' ? { gridVisible: d.gridVisible, gridSpacing: d.gridSpacing, snapToGrid: d.snapToGrid, minimapDefault: d.minimapDefault, eraserRadius: d.eraserRadius }
      : { autosaveEnabled: d.autosaveEnabled, autosaveIntervalMs: d.autosaveIntervalMs, backupCount: d.backupCount, draftJournalEnabled: d.draftJournalEnabled }
    if (await get().setSettings(patch)) st.toast('info', 'Đã đặt lại nhóm cài đặt')
  },

  /* ---------------- editor + draft journal (17.3) ---------------- */
  startEdit: (nodeId, field, options) => {
    const st = get()
    const t = st.doc && getTopic(st.doc, nodeId)
    if (!t || st.transitionBusy || st.leavePrompt || st.saveStatus === 'conflict') return
    if (st.editor?.nodeId === nodeId && st.editor.field === field) return
    if (st.editor && !st.commitEdit()) return
    const current = getTopic(get().doc!, nodeId)!
    const baseText = field === 'title' ? current.text : (current.notes ?? '')
    set({ editor: { sessionId: uuid(), nodeId, field, draft: baseText, baseText,
      ...(field === 'title' && options?.selectAllOnStart ? { selectAllOnStart: true, selectAllFocusRootId: get().focusRootId } : {}) } })
  },
  setEditorComposing: (sessionId, composing) => {
    const editor = get().editor
    if (editor?.sessionId === sessionId) {
      if (composing) invalidateLiveNotesReconciliation(sessionId)
      set({ editor: { ...editor, composing } })
    }
  },
  finishNotesComposition: (target, text) => {
    const st = get(), editor = st.editor
    if (!st.doc || st.doc.project_id !== target.projectId || st.generation !== target.generation
      || !editor?.composing || editor.field !== 'notes' || editor.sessionId !== target.sessionId
      || editor.nodeId !== target.nodeId || !getTopic(st.doc, target.nodeId)) return false
    // Completion belongs to the live session even while a leave/close decision is pending.
    // Publish text and composition status together so the journal timer owns the final editor.
    const completed = { ...editor, draft: text, composing: false }
    set({ editor: completed })
    const current = get()
    if (current.editor !== completed || current.generation !== target.generation || current.doc?.project_id !== target.projectId) return true
    if (text === editor.baseText) {
      beginNotesReconciliation(current)
      return true
    }
    invalidateLiveNotesReconciliation(editor.sessionId)
    if (current.editor === completed && current.generation === target.generation
      && current.doc?.project_id === target.projectId && !current.transitionBusy && !current.leavePrompt && !nativeCloseAttempt) {
      scheduleEditorDraft(current)
    }
    return true
  },
  updateDraft: (text) => {
    const st = get()
    if (!st.editor || st.transitionBusy || st.leavePrompt) return
    set({ editor: { ...st.editor, draft: text } })
    if (st.editor.field === 'notes') {
      if (text !== st.editor.baseText || st.editor.composing) invalidateLiveNotesReconciliation(st.editor.sessionId)
      else { beginNotesReconciliation(get()); return }
    }
    scheduleEditorDraft(get())
  },
  commitEdit: () => {
    const st = get()
    if (!st.editor) return true
    if (st.editor.composing) return false
    if (!st.doc) return false
    const { sessionId, nodeId, field, draft, baseText } = st.editor
    const t = getTopic(st.doc, nodeId)
    if (!t) return false
    let final = draft
    // trim newline đầu/cuối giữ khoảng trắng trong đoạn (04.3)
    if (field === 'title') final = draft.replace(/^\n+|\n+$/g, '')
    if (!final.trim() && field === 'title' && t.text.trim()) {
      // xóa toàn bộ text node cũ → hỏi xác nhận; đơn giản: giữ "Chủ đề"
      final = 'Chủ đề'
    }
    if (st.transitionBusy || st.leavePrompt || st.saveStatus === 'conflict') return false
    if (st._journalTimer) clearTimeout(st._journalTimer)
    if (final !== baseText) {
      const ok = field === 'title' ? get().dispatch({ type: 'setText', id: nodeId, before: baseText, after: final }, 'Sửa tiêu đề')
      : get().dispatch({ type: 'setProps', id: nodeId, before: { notes: baseText || null }, after: { notes: final || null } }, 'Sửa ghi chú')
      if (st.settings.draftJournalEnabled) {
        enqueueDraft(st, { journal_schema_version: 1, editor_session_id: sessionId, project_id: st.doc.project_id, node_id: nodeId, field, base_document_revision: st.doc.document_revision, base_field_value: baseText, draft_text: final, timestamp: new Date().toISOString() }, ok)
      }
      if (!ok) { set({ _journalTimer: null }); return false }
    }
    if (final === baseText) clearEditorJournal(st)
    set({ editor: null, _journalTimer: null })
    return true
  },
  cancelEdit: () => {
    const st = get()
    clearEditorJournal(st)
    set({ editor: null, _journalTimer: null })
  },
  updateCrosslinkDraft: (id, text, composing) => {
    const st = get()
    if (!st.doc || st.transitionBusy || st.leavePrompt || nativeCloseAttempt) return
    if (st.crosslinkEditor && st.crosslinkEditor.linkId !== id && !st.commitCrosslinkEdit()) return
    const current = get()
    const link = current.doc?.crosslinks.find(c => c.id === id)
    if (!link || !current.doc) return
    const draft = current.crosslinkEditor ?? { sessionId: uuid(), projectId: current.doc.project_id,
      generation: current.generation, linkId: id, base: link.label ?? '', text: '', composing: false }
    set({ crosslinkEditor: { ...draft, text, composing: composing ?? draft.composing } })
    return draft.sessionId
  },
  finishCrosslinkComposition: (sessionId, text) => {
    const st = get()
    const draft = st.crosslinkEditor
    if (!draft?.composing || draft.sessionId !== sessionId || draft.projectId !== st.doc?.project_id
      || draft.generation !== st.generation || !st.doc.crosslinks.some(link => link.id === draft.linkId)) return
    const completed = { ...draft, text, composing: false }
    if (nativeCloseAttempt) {
      if (nativeCloseAttempt.state.crosslinkEditor === draft) nativeCloseAttempt.finishedComposition = completed
      return
    }
    set({ crosslinkEditor: completed })
  },
  commitCrosslinkEdit: (nativeClosing = false) => {
    const st = get(), draft = st.crosslinkEditor
    if (!draft) return true
    if (st.transitionBusy || st.leavePrompt || nativeCloseAttempt && !nativeClosing) return false
    if (draft.composing) {
      if (!nativeClosing) st.toast('warn', finishCompositionMessage)
      return false
    }
    if (draft.text !== draft.base) {
      const link = st.doc?.crosslinks.find(c => c.id === draft.linkId)
      if (draft.generation !== st.generation || draft.projectId !== st.doc?.project_id || !link || (link.label ?? '') !== draft.base) {
        st.toast('warn', 'Nhãn đường nối đã thay đổi', 'Bản nháp vẫn được giữ để bạn kiểm tra.')
        return false
      }
      if (!st.dispatch({ type: 'modifyCrosslink', id: link.id, before: { label: link.label }, after: { label: draft.text || null } }, 'Nhãn nối')) return false
    }
    if (get().crosslinkEditor?.sessionId === draft.sessionId) set({ crosslinkEditor: null })
    return true
  },
  cancelCrosslinkEdit: id => {
    if (!get().leavePrompt && !nativeCloseAttempt && get().crosslinkEditor?.linkId === id) set({ crosslinkEditor: null })
  },

  /* ---------------- dialogs ---------------- */
  setImportOpen: (v) => set({ importOpen: v }),
  openExport: (scopeRootId) => {
    const current = get()
    if (!current.doc || current.transitionBusy || current.leavePrompt || nativeCloseAttempt) return
    const conflict = current.saveStatus === 'conflict'
    if (!conflict && !current.commitCrosslinkEdit()) return
    const { doc, generation, crosslinkEditor } = get()
    if (!doc) return
    const snapshot = structuredClone(doc)
    const draft = conflict ? crosslinkEditor : null
    let pendingLabel = false
    if (draft && (draft.composing || draft.text !== draft.base)) {
      const link = snapshot.crosslinks.find(link => link.id === draft.linkId)
      if (!draft.composing && draft.generation === generation && draft.projectId === doc.project_id
        && link && (link.label ?? '') === draft.base) {
        link.label = draft.text || null
      } else {
        pendingLabel = true
      }
    }
    set({ exportOpen: { open: true, scopeRootId: scopeRootId ?? null, generation, source: doc, draft, conflict, snapshot, pendingLabel } })
  },
  closeExport: () => set({ exportOpen: null }),
  setSettingsOpen: (v) => set({ settingsOpen: v }),
  setShortcutsOpen: (v) => set({ shortcutsOpen: v }),
  dismissRecovery: async (i) => {
    const st = get()
    if (st.transitionBusy || st.leavePrompt) return
    const c = st.recovery.candidates[i]
    if (!c) return
    try {
      if (c.draft) await withStorageWrite(async () => {
        const protection = hasNativeTransferBridge() ? await readTransferRecoveryProtection() : undefined
        if (protection?.unavailable) throw new Error('Chưa đọc được bằng chứng Transfer. Hãy thử lại.')
        assertProjectNotRestoring(c.projectId, protection)
        if (!isRecoveryProtected(c, protection) && JSON.stringify(readDraftJournal(c.projectId, c.journalKey)) === JSON.stringify(c.draft)) {
          const key = c.journalKey ?? STORAGE_KEYS.journal(c.projectId)
          clearDraftJournal(c.projectId, key)
          settleRemovedNotesJournal(c.projectId, key)
        }
      })
      const candidates = get().recovery.candidates.filter(candidate => candidate !== c)
      set({ recovery: { open: candidates.length > 0, candidates } })
    } catch (error) { reportError('Không thể bỏ qua dữ liệu khôi phục', error) }
  },
  applyRecovery: (i, asCopy) => {
    const c = get().recovery.candidates[i]
    return requestTransition(async () => {
      if (!c || !get().recovery.candidates.includes(c)) return false
      const copy = asCopy || c.kind === 'backup'
      const doc = structuredClone(c.doc)
      if (!copy && (!c.baseRaw || c.draft?.base_field_value === undefined)) {
        get().toast('warn', 'Hãy khôi phục thành bản sao', 'Không xác minh được bản nền của bản nháp.')
        return false
      }
      if (asCopy || c.kind === 'backup') { doc.project_id = uuid(); doc.name += ' (khôi phục)' }
      if (c.draft) {
        const node = getTopic(doc, c.draft.node_id)
        if (!node) throw new Error('Node của bản nháp không còn tồn tại')
        if (!copy && (c.draft.field === 'title' ? node.text : node.notes ?? '') !== c.draft.base_field_value) {
          get().toast('warn', 'Hãy khôi phục thành bản sao', 'Nội dung gốc đã thay đổi.')
          return false
        }
        if (c.draft.field === 'title') node.text = c.draft.draft_text
        else node.notes = c.draft.draft_text
      }
      const key = JSON.stringify(['recovery', c.projectId, c.sourceEpoch, c.journalKey, c.backupKey, c.backupDigest, c.draft?.timestamp ?? c.timestamp, copy])
      const pending = pendingCandidates.get(key)
      doc.document_revision += 1
      doc.updated_at = pending?.doc.updated_at ?? new Date().toISOString()
      let protection: TransferRecoveryProtection | undefined
      let verifiedJournal: string | null = null
      const journalKey = c.journalKey ?? STORAGE_KEYS.journal(c.projectId)
      const beforeSave = () => {
        assertProjectNotRestoring(c.projectId, protection)
        if (isRecoveryProtected(c, protection) || !recoveryBackupStillExists(c, protection)
          || c.draft && JSON.stringify(readDraftJournal(c.projectId, journalKey)) !== JSON.stringify(c.draft)) {
          throw new Error('Nguồn khôi phục đã thay đổi hoặc bị xóa.')
        }
        verifiedJournal = c.draft ? localStorage.getItem(journalKey) : null
      }
      const beforeLockedSave = hasNativeTransferBridge() ? async () => {
        protection = await readTransferRecoveryProtection()
      } : undefined
      const afterSave = () => {
        // This is the same locked operation that verified the journal before saving.
        if (verifiedJournal !== null && localStorage.getItem(journalKey) === verifiedJournal) {
          clearDraftJournal(c.projectId, journalKey)
          settleRemovedNotesJournal(c.projectId, journalKey)
        }
      }
      if (!await writeCandidate(key, doc, true, true, copy ? null : c.baseRaw!, { beforeSave, beforeLockedSave, afterSave }, copy ? legacyCopySource(c.doc, c.projectId) : undefined)) return false
      pendingCandidates.delete(key)
      const candidates = get().recovery.candidates.filter(candidate => candidate !== c)
      set({ recovery: { open: candidates.length > 0, candidates } })
      get().toast('success', 'Đã khôi phục dự án', get().doc!.name)
      return true
    })
  },
  setConfirm: (c) => set({ confirm: c }),
  setLayoutPicker: (v) => set({ layoutPickerOpen: v }),
  toast: (severity, text, detail) => {
    const id = uuid()
    set({ toasts: [...get().toasts.slice(-4), { id, severity, text, detail }] })
    setTimeout(() => get().dismissToast(id), detail ? 9000 : 4000)
  },
  dismissToast: (id) => set({ toasts: get().toasts.filter((t) => t.id !== id) }),

  /* ---------------- helpers ---------------- */
  applyLayoutKind: (kind) => {
    const st = get()
    if (!st.doc) return
    st.dispatch({ type: 'setLayout', before: st.doc.layout, after: { ...defaultLayout(kind), start_angle_deg: st.doc.layout.start_angle_deg, chronological: st.doc.layout.chronological, sort_policy: st.doc.layout.sort_policy, snap_to_grid: st.doc.layout.snap_to_grid } }, 'Đổi bố cục')
  },
  addNode: (parentId, text, opts) => {
    const st = get()
    if (!st.doc) return null
    const target = parentId ?? st.doc.central_topic_id
    const cmd = cmdBuilders.addChild(st.doc, target, text ?? 'Chủ đề mới', opts?.index ?? null)
    return cmd.type === 'addTopic' && st.dispatch(cmd, 'Thêm chủ đề') ? cmd.topic.id : null
  },
  addChildToSelection: (parentId) => {
    createManualTopic(doc => {
      if (parentId && !getTopic(doc, parentId)) return null
      const target = parentId ?? get().selection.find(id => getTopic(doc, id)) ?? doc.central_topic_id
      const command = cmdBuilders.addChild(doc, target)
      return command.type === 'addTopic' ? { command, nodeId: command.topic.id } : null
    }, 'Thêm chủ đề')
  },
  addSiblingToSelection: (before, referenceId) => {
    createManualTopic(doc => {
      if (referenceId && !getTopic(doc, referenceId)) return null
      const ref = referenceId ?? get().selection.find(id => getTopic(doc, id))
      const command = ref ? cmdBuilders.addSibling(doc, ref, before) : cmdBuilders.addChild(doc, doc.central_topic_id)
      return command?.type === 'addTopic' ? { command, nodeId: command.topic.id } : null
    }, 'Thêm chủ đề ngang hàng')
  },
  insertParentToSelection: (nodeId) => {
    createManualTopic(doc => {
      const command = cmdBuilders.insertParent(doc, nodeId)
      const first = command?.type === 'composite' ? command.commands[0] : null
      return first?.type === 'addTopic' ? { command: command!, nodeId: first.topic.id } : null
    }, 'Chèn cha')
  },
  addFloatingTopic: (position) => {
    createManualTopic(doc => {
      const topic = makeChildTopic(doc, null, 'Chủ đề nổi')
      topic.manual_position = position ? { ...position } : null
      return { command: { type: 'addTopic', topic, parentId: null, index: null, focusEditor: false }, nodeId: topic.id }
    }, 'Thêm chủ đề nổi')
  },
  deleteSelection: () => {
    const st = get()
    if (!st.doc || !st.selection.length) return
    const ids = [...st.selection]
    const total = deletionIds(st.doc, ids).size
    if (!total) return
    const run = () => {
      if (get().doc !== st.doc || get().generation !== st.generation) return false
      const ok = get().dispatch({ type: 'deleteTopics', ids }, 'Xóa chủ đề')
      if (ok) set({ selection: [] })
      return ok
    }
    if (total > 20) {
      st.setConfirm({ message: `Xóa ${total} node?`, detail: 'Thao tác có thể hoàn tác bằng Ctrl+Z.', danger: true, onOk: run })
    } else run()
  },
  duplicateSelection: () => {
    const st = get()
    if (!st.doc || !st.selection[0]) return
    const src = getTopic(st.doc, st.selection[0])
    if (!src) return
    if (src.id === st.doc.central_topic_id || src.role === 'central') {
      st.toast('warn', 'Không thể nhân bản Chủ đề trung tâm')
      return
    }
    let resolvedPositions: Record<string, { x: number; y: number }> | undefined
    if (isManualLayout(st.doc.layout.kind) && typeof document !== 'undefined') {
      try {
        const pos = buildScene(st.doc).layoutResult.pos
        resolvedPositions = {}
        pos.forEach((b, id) => { resolvedPositions![id] = { x: b.x, y: b.y } })
      } catch (error) { reportError('Không thể nhân bản nhánh', error); return }
    }
    if (st.dispatch({ type: 'duplicateSubtree', id: src.id, resolvedPositions }, 'Nhân bản nhánh')) {
      // Dùng state mới (st.doc đã stale sau dispatch).
      const fresh = get().doc!
      const t = getTopic(fresh, src.id)
      if (t) {
        const sibs = childrenOf(fresh, t.parent_id)
        if (sibs.length) set({ selection: [sibs[sibs.length - 1].id] })
      }
    }
  },
}))

function createManualTopic(build: (doc: ProjectDocV3) => { command: Command; nodeId: string } | null, label: string): void {
  const before = useApp.getState()
  const blocked = (st: AppState) => !st.doc || st.transitionBusy || st.leavePrompt || st.saveStatus === 'conflict'
    || st.confirm || st.importOpen || st.exportOpen || st.settingsOpen || st.shortcutsOpen || st.recovery.open
    || (typeof document !== 'undefined' && document.querySelector?.('[role="dialog"][aria-modal="true"]'))
  if (blocked(before)) return
  if (before.editor?.composing || before.crosslinkEditor?.composing) { before.toast('warn', finishCompositionMessage); return }
  if (!before.commitEdit() || !useApp.getState().commitCrosslinkEdit()) return
  const current = useApp.getState()
  if (blocked(current) || current.generation !== before.generation || current.doc?.project_id !== before.doc?.project_id || current.editor) return
  const created = build(current.doc!)
  if (!created || !current.dispatch(created.command, label)) return
  const next = useApp.getState()
  if (next.generation !== current.generation || next.doc?.project_id !== current.doc?.project_id
    || next.editor || !next.doc || !getTopic(next.doc, created.nodeId)) return
  if (next.focusRootId && !isDescendantOrSelf(next.doc, next.focusRootId, created.nodeId)) next.exitFocus()
  useApp.setState({ selection: [created.nodeId] })
  next.startEdit(created.nodeId, 'title', { selectAllOnStart: true })
}

let activeSave: { generation: number; raw: string; promise: Promise<SaveResult> } | null = null
const ownedCommittedJournals = new Map<string, { raw: string; generation: number; epoch?: string }>()
const draftWrites = new Map<string, Promise<boolean>>()
const notesReconciliationWrites = new Map<string, Promise<boolean>>()
type PendingDraftWrite = { id: string; generation: number; epoch?: string; preserveForeign: boolean }
const pendingDraftWrites = new Set<PendingDraftWrite>()
let activeProjectIdentity: { id: string; generation: number; epoch?: string; initialEpochRaw?: string; registryReadOnly?: boolean; legacyDepths?: Map<string, number> } | undefined

export function captureProjectRenameTarget({ id, storageEpoch }: Pick<ProjectMeta, 'id' | 'storageEpoch'>): ProjectRenameTarget {
  const target: ProjectRenameTarget = { id, storageEpoch }
  if (storageEpoch !== undefined) return target
  try {
    const meta = loadRegistry().find(entry => entry.id === id)
    const raw = projectRaw(id)
    if (meta && meta.storageEpoch === undefined && raw !== null) {
      target.legacy = { raw, generation: useApp.getState().generation }
    }
  } catch { /* The regular epoch and source checks still apply at confirmation. */ }
  return target
}

async function setRecentVisibility(id: string, hidden: boolean, active?: { generation: number; epoch?: string }) {
  await withStorageWrite(() => {
    const registry = loadRegistry()
    const entry = registry.find(meta => meta.id === id)
    if (isTrashRestorePending(id, entry?.storageEpoch)) throw new Error(pendingTrashRestoreMessage)
    const raw = projectRaw(id)
    if (!entry || raw === null) throw new Error('Dự án không còn tồn tại.')
    assertRegistryTarget(id, readStoredProject(raw, id))
    if (active) {
      const state = useApp.getState()
      if (state.transitionBusy || state.leavePrompt || state.generation !== active.generation || entry.storageEpoch !== active.epoch) {
        throw new Error('Dự án đang mở đã thay đổi.')
      }
      if (!entry.recentHidden) return
    }
    const { recentHidden, ...visible } = entry
    const updated = hidden ? { ...visible, recentHidden: true } : { ...visible, lastOpened: new Date().toISOString() }
    upsertMeta(updated, hidden)
    if (JSON.stringify(rawRegistryEntry(id)) !== JSON.stringify(updated)) {
      throw new Error('Không xác thực được thay đổi danh sách gần đây.')
    }
  })
  useApp.setState({ registry: loadRegistry(undefined, true) })
}

const pendingTrashRestoreMessage = 'Dự án đang khôi phục. Hãy hoàn tất trong Thùng rác.'

function assertProjectNotRestoring(id: string, protection?: TransferRecoveryProtection) {
  const meta = loadRegistry().find(item => item.id === id)
  if (isTrashRestorePending(id, meta?.storageEpoch, protection)) throw new Error(pendingTrashRestoreMessage)
}

function projectEpoch(st: AppState, id: string): string | undefined {
  if (activeProjectIdentity?.id === id && activeProjectIdentity.generation === st.generation) {
    return activeProjectIdentity.epoch
  }
  return st.registry.find(meta => meta.id === id)?.storageEpoch
}

function isRegistryReadOnly(st: AppState): boolean {
  const identity = activeProjectIdentity
  return !!st.doc && !!identity?.registryReadOnly && identity.id === st.doc.project_id && identity.generation === st.generation
}

function isUntouchedRegistryReadOnly(st: AppState): boolean {
  if (!st.doc || !isRegistryReadOnly(st) || st.saveStatus === 'conflict' || st.editor || st.crosslinkEditor
    || activeSave?.generation === st.generation || draftWrites.has(st.doc.project_id)) return false
  try {
    return !!st.persistedRaw && st.persistedRaw === projectRaw(st.doc.project_id)
      && JSON.stringify(JSON.parse(st.persistedRaw)) === JSON.stringify(st.doc)
  } catch { return false }
}

function currentAuxiliaryProtection() {
  return hasNativeTransferBridge() ? readTransferRecoveryProtection() : undefined
}

function projectJournalKey(st: AppState, id: string) {
  return st.doc?.project_id === id ? auxiliaryKeyForWrite('journal', st.doc, projectEpoch(st, id)) : STORAGE_KEYS.journal(id)
}

function readProjectJournalRaw(st: AppState, id: string) {
  const key = projectJournalKey(st, id)
  return key === null ? null : localStorage.getItem(key)
}

async function writeProjectAuxiliary(st: AppState, write: (protection?: TransferRecoveryProtection) => void, canWrite?: (protection?: TransferRecoveryProtection) => boolean): Promise<boolean> {
  const doc = st.doc
  if (!doc || isRegistryReadOnly(st)) return false
  const id = doc.project_id
  const epoch = projectEpoch(st, id)
  try {
    return await withStorageWrite(async () => {
      const protection = hasNativeTransferBridge() ? await readTransferRecoveryProtection() : undefined
      if (canWrite && !canWrite(protection)) return false
      const raw = projectRaw(id)
      assertRegistryTarget(id, doc)
      const meta = loadRegistry().find(item => item.id === id)
      if (raw === null || meta?.storageEpoch !== epoch || isTrashRestorePending(id, meta?.storageEpoch, protection)) return false
      if (!epoch && raw !== st.persistedRaw && readStoredProject(raw, id)?.created_at !== doc.created_at) return false
      write(protection)
      return true
    })
  } catch { return false }
}

function transferHoldsSession(id: string, protection?: TransferRecoveryProtection): boolean {
  return !!protection && isTransferSessionProtected(id, protection)
}

function writeCamera(st: AppState, camera: AppState['camera']) {
  if (!st.doc) return Promise.resolve(false)
  const id = st.doc.project_id
  const storageEpoch = projectEpoch(st, id)
  return writeProjectAuxiliary(st, () => saveSession(id, { camera, storageEpoch }), protection => !transferHoldsSession(id, protection))
}

function ownsCommittedDraft(st: AppState, raw: string) {
  const id = st.doc?.project_id
  if (!id) return false
  const committed = ownedCommittedJournals.get(id)
  return committed?.raw === raw && committed.generation === st.generation && committed.epoch === projectEpoch(st, id)
}

function clearEditorJournal(st: AppState) {
  if (st._journalTimer) clearTimeout(st._journalTimer)
  if (!st.doc || !st.editor) return
  if (st.editor.field === 'notes') { beginNotesReconciliation(st, true); return }
  const id = st.doc.project_id
  const owner = st.editor.sessionId
  const write = writeProjectAuxiliary(st, protection => {
    const key = projectJournalKey(st, id)
    if (key === null) return
    const raw = localStorage.getItem(key)
    if (raw && !isAuxiliaryProtected('journal', key, raw, protection) && readDraftJournal(id, key)?.editor_session_id === owner
      && localStorage.getItem(key) === raw) clearDraftJournal(id, key)
  })
  draftWrites.set(id, write)
  void write.then(() => { if (draftWrites.get(id) === write) draftWrites.delete(id) })
}

type NotesReconciliationOutcome = 'done' | 'kept' | 'stale' | 'pending' | 'waiting-save' | 'error'

function notesTaskMatches(st: AppState, task: NotesJournalReconciliation): boolean {
  if (st.doc?.project_id !== task.projectId || st.doc.created_at !== task.createdAt
    || st.generation !== task.generation || projectEpoch(st, task.projectId) !== task.epoch) return false
  return task.detached || !!getTopic(st.doc, task.nodeId) && (getTopic(st.doc, task.nodeId)?.notes ?? '') === task.baseText
    && !!st.editor && st.editor.sessionId === task.sessionId && st.editor.nodeId === task.nodeId
    && st.editor.field === 'notes' && !st.editor.composing && st.editor.draft === task.baseText && st.editor.baseText === task.baseText
}

function notesSaveVerification(st: AppState) {
  const proof = st._notesSaveVerification
  return proof && st.doc?.project_id === proof.projectId && st.generation === proof.generation
    && projectEpoch(st, proof.projectId) === proof.epoch ? proof : null
}

function liveNotesReconciliations(st: AppState): NotesJournalReconciliation[] {
  return st._notesJournalReconciliations.filter(task => notesTaskMatches(st, task))
}

function invalidateLiveNotesReconciliation(sessionId: string) {
  useApp.setState(st => ({ _notesJournalReconciliations: st._notesJournalReconciliations.filter(task => task.detached || task.sessionId !== sessionId) }))
}

function notesTaskOwnsRaw(task: NotesJournalReconciliation, raw: string): boolean {
  if (task.journal && task.journal.raw !== raw) return false
  try {
    const journal = JSON.parse(raw) as DraftJournalRecord | null
    return journal?.journal_schema_version === 1 && journal.project_id === task.projectId
      && journal.editor_session_id === task.sessionId && journal.node_id === task.nodeId && journal.field === 'notes'
      && Number.isFinite(journal.base_document_revision) && typeof journal.draft_text === 'string' && typeof journal.timestamp === 'string'
      && (journal.base_field_value === undefined || typeof journal.base_field_value === 'string')
      && (journal.base_field_value === undefined || journal.base_field_value === task.baseText)
      && (journal.project_created_at === undefined || typeof journal.project_created_at === 'string')
      && (journal.project_created_at === undefined || journal.project_created_at === task.createdAt)
  } catch { return false }
}

function finishNotesReconciliation(task: NotesJournalReconciliation, outcome: NotesReconciliationOutcome, error?: string) {
  const current = useApp.getState()
  const live = current._notesJournalReconciliations.find(t => t.id === task.id)
  if (!live) return
  const keep = notesTaskMatches(current, live) && ['pending', 'waiting-save', 'error'].includes(outcome)
  useApp.setState({ _notesJournalReconciliations: current._notesJournalReconciliations.flatMap(t => t.id !== task.id ? [t]
    : keep ? [{ ...t, phase: outcome as NotesJournalReconciliation['phase'], error }] : []) })
  if (keep && outcome === 'error' && current._notesJournalReconciliations.find(t => t.id === task.id)?.phase !== 'error') {
    reportError('Chưa đồng bộ được bản nháp', error ?? 'Nội dung vẫn được giữ. Hãy thử Lưu lại.')
  }
}

/** Explicit recovery/discard may settle the journal, but cannot verify an incomplete save. */
function settleRemovedNotesJournal(projectId: string, key: string) {
  if (localStorage.getItem(key) !== null) throw new Error('Không xác thực được việc dọn bản nháp.')
  for (const task of liveNotesReconciliations(useApp.getState())) {
    if (task.projectId === projectId && (!task.journal || task.journal.key === key)) finishNotesReconciliation(task, 'done')
  }
}

function reconcileNotesJournalLocked(task: NotesJournalReconciliation, protection?: TransferRecoveryProtection,
  saved?: { raw: string; source: ProjectDocV3; verificationId: string }): NotesReconciliationOutcome {
  const st = useApp.getState()
  const current = st._notesJournalReconciliations.find(t => t.id === task.id)
  if (!current || !notesTaskMatches(st, current)) return 'stale'
  if (!saved && (st.transitionBusy || st.leavePrompt || nativeCloseAttempt)) return 'pending'
  if (protection?.unavailable) throw new Error('Chưa xác minh được journal macOS. Hãy thử Lưu lại.')
  const metadata = loadRegistry().find(m => m.id === task.projectId)
  assertRegistryTarget(task.projectId, st.doc)
  if (metadata?.storageEpoch !== task.epoch || isTrashRestorePending(task.projectId, task.epoch, protection)) {
    throw new Error('Dự án đã đổi thế hệ hoặc đang Khôi phục.')
  }
  const rawProject = projectRaw(task.projectId)
  if (rawProject === null || rawProject !== (saved?.raw ?? st.persistedRaw)) throw new Error('Bản lưu đã thay đổi trước khi đối chiếu bản nháp.')
  const disk = readStoredProject(rawProject, task.projectId)
  if (!disk || disk.created_at !== task.createdAt) throw new Error('Không xác minh được bản lưu của ghi chú.')
  const key = auxiliaryKeyForWrite('journal', st.doc!, task.epoch, protection)
  if (key === null) return 'kept'
  const raw = localStorage.getItem(key)
  if (raw === null) return 'done'
  if (!notesTaskOwnsRaw(current, raw) || isAuxiliaryProtected('journal', key, raw, protection)) return 'kept'
  // Bind once under the lock; Undo does not revoke a retired editor's ownership.
  if (current.journal && (current.journal.key !== key || current.journal.raw !== raw)) return 'kept'
  if (!current.journal) useApp.setState(state => ({ _notesJournalReconciliations: state._notesJournalReconciliations.map(t => t.id === task.id ? { ...t, journal: { key, raw } } : t) }))
  const verification = notesSaveVerification(st)
  if (saved) {
    if (verification?.id !== saved.verificationId || verification.raw !== saved.raw || st.doc !== saved.source) return 'waiting-save'
  } else if (verification) return 'waiting-save'
  if (JSON.stringify(disk) !== JSON.stringify(st.doc)) return 'waiting-save'
  const latest = useApp.getState()._notesJournalReconciliations.find(t => t.id === task.id)
  if (!latest || !notesTaskMatches(useApp.getState(), latest) || localStorage.getItem(key) !== raw) return 'stale'
  clearDraftJournal(task.projectId, key)
  if (localStorage.getItem(key) !== null) throw new Error('Không xác thực được việc dọn bản nháp.')
  return 'done'
}

function runNotesReconciliation(task: NotesJournalReconciliation) {
  if (notesReconciliationWrites.has(task.id)) return
  const st = useApp.getState()
  let outcome: NotesReconciliationOutcome = 'pending'
  let message = 'Chưa xác minh được việc đồng bộ bản nháp. Hãy thử Lưu lại.'
  const write = writeProjectAuxiliary(st, protection => {
    try { outcome = reconcileNotesJournalLocked(task, protection) }
    catch (error) { outcome = 'error'; message = error instanceof Error ? error.message : String(error); throw error }
  }, () => {
    const current = useApp.getState()
    const live = current._notesJournalReconciliations.find(t => t.id === task.id)
    if (!live || !notesTaskMatches(current, live) || loadRegistry().find(m => m.id === task.projectId)?.storageEpoch !== task.epoch) {
      outcome = 'stale'
      return false
    }
    return true
  }).then(ok => {
    const current = useApp.getState()
    const live = current._notesJournalReconciliations.find(t => t.id === task.id)
    if (!ok && outcome !== 'stale' && live && notesTaskMatches(current, live)) outcome = 'error'
    finishNotesReconciliation(task, outcome, outcome === 'error' ? message : undefined)
    return ok && outcome !== 'error'
  })
  notesReconciliationWrites.set(task.id, write)
  draftWrites.set(task.projectId, write)
  void write.then(() => {
    notesReconciliationWrites.delete(task.id)
    if (draftWrites.get(task.projectId) === write) draftWrites.delete(task.projectId)
    const current = useApp.getState(), live = liveNotesReconciliations(current).find(t => t.id === task.id)
    if (outcome === 'pending' && live && !current.transitionBusy && !current.leavePrompt && !nativeCloseAttempt && current.saveStatus !== 'conflict') runNotesReconciliation(live)
  })
}

function beginNotesReconciliation(st: AppState, detached = false) {
  const { doc, editor } = st
  if (!doc || !editor || editor.field !== 'notes' || !detached && (editor.composing || editor.draft !== editor.baseText)) return
  if (st._journalTimer) clearTimeout(st._journalTimer)
  const existing = liveNotesReconciliations(st)
  const previous = existing.find(t => t.sessionId === editor.sessionId && t.nodeId === editor.nodeId)
  const task: NotesJournalReconciliation = previous ? { ...previous, detached: previous.detached || detached } : {
    id: uuid(), projectId: doc.project_id, generation: st.generation, epoch: projectEpoch(st, doc.project_id),
    createdAt: doc.created_at, sessionId: editor.sessionId, nodeId: editor.nodeId, baseText: editor.baseText, detached, phase: 'pending',
  }
  useApp.setState({ _journalTimer: null, _notesJournalReconciliations: [...existing.filter(t => t.id !== task.id), task] })
  if (!st.transitionBusy && !st.leavePrompt && !nativeCloseAttempt && st.saveStatus !== 'conflict') runNotesReconciliation(task)
}

function afterDocumentChange(st: AppState, doc: ProjectDocV3): Partial<AppState> {
  const patch: Partial<AppState> = {}
  if (st.crosslinkEditor && !doc.crosslinks.some(link => link.id === st.crosslinkEditor?.linkId)) patch.crosslinkEditor = null
  if (st.editor && !getTopic(doc, st.editor.nodeId)) {
    clearEditorJournal(st)
    patch.editor = null
    patch._journalTimer = null
  }
  if (st.focusRootId && !getTopic(doc, st.focusRootId)) {
    patch.focusRootId = null
    patch.camera = st.cameraBeforeFocus ?? st.camera
    patch.cameraBeforeFocus = null
  }
  return patch
}

function resumeNotesDraft(source: AppState, epoch: string | undefined) {
  const st = useApp.getState(), editor = st.editor
  if (!st.doc || st.transitionBusy || st.leavePrompt || nativeCloseAttempt || st.saveStatus === 'conflict'
    || st.doc.project_id !== source.doc?.project_id || st.generation !== source.generation
    || projectEpoch(st, st.doc.project_id) !== epoch) return
  for (const task of liveNotesReconciliations(st)) if (task.detached && task.phase === 'pending') runNotesReconciliation(task)
  if (!editor || editor.field !== 'notes' || editor.composing
    || editor.sessionId !== source.editor?.sessionId || editor.nodeId !== source.editor.nodeId) return
  if (editor.draft === editor.baseText) beginNotesReconciliation(st)
  else scheduleEditorDraft(st, true)
}

function scheduleEditorDraft(st: AppState, preserveForeign = false) {
  const { doc, editor } = st
  if (!st.settings.draftJournalEnabled || !doc || !editor) return
  if (st._journalTimer) clearTimeout(st._journalTimer)
  const timer = setTimeout(() => {
    const current = useApp.getState()
    if (current._journalTimer !== timer) return
    useApp.setState({ _journalTimer: null })
    if (current.generation !== st.generation || current.transitionBusy || current.editor !== editor) return
    enqueueDraft(st, {
      journal_schema_version: 1, editor_session_id: editor.sessionId, project_id: doc.project_id,
      node_id: editor.nodeId, field: editor.field, base_document_revision: doc.document_revision,
      base_field_value: editor.baseText, draft_text: editor.draft, timestamp: new Date().toISOString(),
    }, false, preserveForeign, true)
  }, 500)
  useApp.setState({ _journalTimer: timer })
}

function enqueueDraft(st: AppState, journal: DraftJournalRecord, committed = false, preserveForeign = false, requireLiveEditor = false) {
  const id = journal.project_id
  journal = { ...journal, project_created_at: st.doc?.created_at }
  const epoch = projectEpoch(st, id)
  const entry: PendingDraftWrite = { id, generation: st.generation, epoch, preserveForeign }
  if (nativeCloseAttempt && closeMatchesDraft(nativeCloseAttempt, entry)) entry.preserveForeign = true
  pendingDraftWrites.add(entry)
  const write = writeProjectAuxiliary(st, protection => {
    if (!st.doc) return
    const key = auxiliaryKeyForWrite('journal', st.doc, epoch, protection)
    if (key === null) return
    if (isAuxiliaryProtected('journal', key, localStorage.getItem(key), protection)) return
    // Explicit commits may queue behind the editor closing. Debounced writes belong to the live draft.
    if (requireLiveEditor && !entry.preserveForeign) {
      const current = useApp.getState().editor
      if (!current || current.sessionId !== journal.editor_session_id || current.draft !== journal.draft_text) return
    }
    if (entry.preserveForeign) {
      const current = localStorage.getItem(key)
      if (current !== null && !closeOwnsDraft(st, current)) {
        const attempt = nativeCloseAttempt
        if (attempt && closeMatchesDraft(attempt, entry)
          && journal.editor_session_id === attempt.state.editor?.sessionId) attempt.resumeDraftTimer = true
        return
      }
    }
    writeDraftJournal(journal, key)
    if (committed) {
      const raw = JSON.stringify(journal)
      if (localStorage.getItem(key) === raw) {
        ownedCommittedJournals.set(id, { raw, generation: st.generation, epoch })
      }
    }
  })
  draftWrites.set(id, write)
  void write.then(() => {
    pendingDraftWrites.delete(entry)
    if (draftWrites.get(id) === write) draftWrites.delete(id)
  })
}
interface LegacyCopySource { proof: string; verify: (protection?: TransferRecoveryProtection) => void }
const pendingCandidates = new Map<string, { doc: ProjectDocV3; raw: string | null; copyProof?: string }>()

/** Only explicit copies may normalize malformed legacy dates; never rewrite their source. */
function legacyCopySource(doc: ProjectDocV3, id: string, state?: AppState): LegacyCopySource | undefined {
  if (validProjectTimestamp(doc.created_at) && validProjectTimestamp(doc.updated_at)) return undefined
  const raw = projectRaw(id)
  const meta = JSON.stringify(rawRegistryEntry(id))
  const active = state?.doc?.project_id === id ? state : undefined
  if (state && (!raw || !readStoredProject(raw, id))) throw new Error('Không xác minh được nguồn bản sao.')
  assertRegistryTarget(id, readStoredProject(raw, id))
  if (active) {
    assertRegistryTarget(id, doc)
    if (loadRegistry().find(row => row.id === id)?.storageEpoch !== projectEpoch(active, id)) throw new Error('Thế hệ nguồn bản sao đã thay đổi.')
  }
  const proof = JSON.stringify([id, raw, meta, doc, active?.generation, active?.editor, active?.crosslinkEditor])
  return { proof, verify: protection => {
    const current = useApp.getState()
    if (protection?.unavailable) throw new Error('Chưa xác minh được bằng chứng bảo vệ Transfer.')
    assertProjectNotRestoring(id, protection)
    const metadata = loadRegistry().find(row => row.id === id)
    const keys = ['journal', 'backup'] as const
    if (metadata?.pendingNativeOpen || keys.some(kind => {
      const scoped = metadata?.storageEpoch ? generationAuxiliaryKey(kind, id, metadata.storageEpoch) : STORAGE_KEYS[kind](id)
      return [STORAGE_KEYS[kind](id), scoped].some(key => isAuxiliaryProtected(kind, key, localStorage.getItem(key), protection))
    })) throw new Error('Nguồn bản sao đang được bảo vệ. Dữ liệu vẫn được giữ nguyên.')
    assertRegistryTarget(id, readStoredProject(projectRaw(id), id))
    if (projectRaw(id) !== raw || JSON.stringify(rawRegistryEntry(id)) !== meta
      || active && (current.generation !== active.generation || current.doc !== active.doc
        || current.editor !== active.editor || current.crosslinkEditor !== active.crosslinkEditor)) {
      throw new Error('Nguồn bản sao đã thay đổi. Dữ liệu gốc và bản ghi dở vẫn được giữ.')
    }
  } }
}
const verifiedNativeWrites = new Map<string, NativeComparisonOptions & { projectId: string; candidateRaw: string; proof: NativeOpenProof }>()

function reportError(title: string, error: unknown) {
  useApp.getState().toast('error', title, error instanceof Error ? error.message : String(error))
}
export function hasCrosslinkDraft(st: AppState): boolean {
  const draft = st.crosslinkEditor
  return !!draft && draft.generation === st.generation && draft.projectId === st.doc?.project_id
    && (draft.text !== draft.base || draft.composing)
}
export function hasEditorDraft(st: AppState): boolean {
  return !!st.editor && (st.editor.draft !== st.editor.baseText || !!st.editor.composing)
}
export function effectiveSaveStatus(st: AppState): SaveStatus {
  if (st.saveStatus !== 'clean') return st.saveStatus
  if (notesSaveVerification(st)) return 'error'
  const notesTasks = liveNotesReconciliations(st)
  if (notesTasks.some(t => t.phase === 'error')) return 'error'
  return hasEditorDraft(st) || hasCrosslinkDraft(st) || notesTasks.length ? 'dirty' : st.saveStatus
}
export function isExportSnapshotCurrent(st: AppState, state: ExportDialogState): boolean {
  return st.exportOpen === state && st.generation === state.generation && st.doc === state.source
    && (st.saveStatus === 'conflict') === state.conflict && st.crosslinkEditor === state.draft
}

export function hasUnsaved(st: AppState): boolean {
  return !!st.doc && effectiveSaveStatus(st) !== 'clean'
}
function flushCameraSession() {
  if (_camSaveTimer) clearTimeout(_camSaveTimer)
  _camSaveTimer = null
  const flush = _flushCamera
  _flushCamera = undefined
  return flush?.()
}
function stopProjectTimers() {
  const st = useApp.getState()
  if (st._autosaveTimer) clearTimeout(st._autosaveTimer)
  if (st._journalTimer) clearTimeout(st._journalTimer)
  flushCameraSession()
  st._unwatch?.()
}
function deactivate() {
  stopProjectTimers()
  activeProjectIdentity = undefined
  useApp.setState(st => ({ doc: null, editor: null, crosslinkEditor: null, exportOpen: null, _notesJournalReconciliations: [], _notesSaveVerification: null, generation: st.generation + 1, persistedRaw: null, savedHash: null, saveStatus: 'none', saveError: null, past: [], future: [], selection: [], focusRootId: null, cameraBeforeFocus: null, _autosaveTimer: null, _journalTimer: null, _unwatch: null }))
}
function activate(doc: ProjectDocV3, raw: string, registryReadOnly = false, protection?: TransferRecoveryProtection) {
  assertUniqueTopicIds(doc.topics)
  const previous = useApp.getState()
  const registry = loadRegistry(undefined, true)
  const metadata = registry.find(meta => meta.id === doc.project_id)
  const epoch = metadata?.storageEpoch
  const sameId = previous.doc?.project_id === doc.project_id
  const previousEpoch = sameId ? projectEpoch(previous, doc.project_id) : undefined
  const sameProject = sameId && previousEpoch === epoch && (epoch !== undefined || previous.persistedRaw === raw)
  stopProjectTimers()
  const session = loadUnprotectedSession(doc.project_id, protection)
  const storedCamera = session && (session.storageEpoch === undefined
    ? !metadata?.ignoreLegacyAuxiliary && (!sameId || sameProject)
    : session.storageEpoch === epoch) ? session.camera : undefined
  const camera = [sameProject && previous.cameraReady ? previous.camera : undefined, storedCamera]
    .find(value => value && [value.x, value.y, value.zoom].every(Number.isFinite) && value.zoom >= 0.1 && value.zoom <= 4)
  // An Undo may restore the validated legacy depth even after a shallower revision has been saved.
  const legacyDepths = new Map([...topicDepths(doc.topics, doc.central_topic_id)].filter(([, depth]) => depth >= LIMITS.depth))
  activeProjectIdentity = { id: doc.project_id, generation: previous.generation + 1, epoch, registryReadOnly, legacyDepths: legacyDepths.size ? legacyDepths : undefined }
  useApp.setState(st => ({ doc: structuredClone(doc), generation: st.generation + 1, persistedRaw: raw, savedHash: simpleHash(raw), saveStatus: 'clean', saveError: null, settings: loadSettings(), registry, editor: null, crosslinkEditor: null, exportOpen: null, _notesJournalReconciliations: [], _notesSaveVerification: null, past: [], future: [], selection: [], focusRootId: null, cameraBeforeFocus: null, camera: camera ?? { x: 0, y: 0, zoom: 1 }, cameraReady: !!camera, search: { ...st.search, open: false, matches: [] }, _autosaveTimer: null, _journalTimer: null }))
  useApp.getState()._startWatch()
}
async function openStored(id: string, opened: boolean, registryUnavailable = false): Promise<boolean> {
  const open = async (canWrite: boolean) => {
    const openingState = useApp.getState()
    const expectedRaw = projectRaw(id)
    const expectedEpoch = loadRegistry().find(meta => meta.id === id)?.storageEpoch
    const protection = hasNativeTransferBridge() ? await readTransferRecoveryProtection() : undefined
    const current = useApp.getState()
    if (current.generation !== openingState.generation || current.doc !== openingState.doc || current.editor !== openingState.editor
      || projectRaw(id) !== expectedRaw || loadRegistry().find(meta => meta.id === id)?.storageEpoch !== expectedEpoch) {
      throw new Error('Dự án hoặc phiên đang làm việc đã thay đổi trong lúc mở.')
    }
    assertProjectNotRestoring(id, protection)
    const raw = projectRaw(id)
    if (!raw) throw new Error('Dự án không tồn tại hoặc đã bị xóa')
    if (loadRegistry().find(meta => meta.id === id)?.pendingNativeOpen) throw new Error('Hãy mở lại tệp V3 để hoàn tất lần nhập.')
    const doc = readStoredProject(raw, id)
    if (!doc) throw new Error('Dữ liệu dự án không hợp lệ')
    if (!registryUnavailable) assertRegistryTarget(id, doc)
    const before = canWrite ? loadRegistry().find(meta => meta.id === id) : undefined
    if (canWrite) writeAndVerifyMetadata(doc, true, () => {}, opened)
    const generation = useApp.getState().generation + 1
    activate(doc, raw, registryUnavailable, protection)
    const identity = activeProjectIdentity
    const st = useApp.getState()
    if (before && before.storageEpoch === undefined && identity?.id === id && identity.epoch !== undefined
      && identity.generation === generation && st.generation === generation && st.persistedRaw === raw) {
      identity.initialEpochRaw = raw
    }
    return true
  }
  if (registryUnavailable || typeof navigator === 'undefined' || !navigator.locks) {
    const openedReadOnly = await open(false)
    const message = registryUnavailable ? 'Danh sách dự án bị lỗi. Nội dung đã mở và vẫn có thể Xuất.'
      : 'Hãy dùng localhost/HTTPS và trình duyệt hỗ trợ Web Locks. Bạn vẫn có thể Xuất nội dung.'
    useApp.setState({ saveStatus: 'error', saveError: message })
    reportError('Không thể ghi an toàn', message)
    return openedReadOnly
  }
  return withStorageWrite(() => open(true))
}
async function writeCandidate(key: string, doc: ProjectDocV3, makeActive: boolean, keep = false, expected: string | null = null, hooks?: Pick<NonNullable<Parameters<typeof persistProject>[2]>,
    'beforeSave' | 'beforeLockedSave' | 'afterSave'>, copySource?: LegacyCopySource): Promise<boolean> {
  assertUniqueTopicIds(doc.topics)
  let candidate = pendingCandidates.get(key)
  if (!candidate) {
    const copy = structuredClone(doc)
    if (copySource) {
      const timestamp = new Date().toISOString()
      if (!validProjectTimestamp(copy.created_at)) copy.created_at = timestamp
      if (!validProjectTimestamp(copy.updated_at)) copy.updated_at = timestamp
    }
    candidate = { doc: copy, raw: expected, copyProof: copySource?.proof }
    pendingCandidates.set(key, candidate)
  }
  if (candidate.copyProof !== copySource?.proof) throw new Error('Nguồn của lần sao chép đang dở đã thay đổi. Bản ghi dở vẫn được giữ.')
  candidate.doc = { ...structuredClone(doc), project_id: candidate.doc.project_id, name: candidate.doc.name,
    ...(copySource ? { created_at: candidate.doc.created_at, updated_at: candidate.doc.updated_at } : {}) }
  let protection: TransferRecoveryProtection | undefined
  const r = await persistProject(candidate.doc, candidate.raw, { activate: makeActive, ...hooks,
    ...(copySource ? {
      beforeLockedSave: async () => {
        protection = hasNativeTransferBridge() ? await readTransferRecoveryProtection() : undefined
        await hooks?.beforeLockedSave?.()
      },
      beforeSave: () => { copySource.verify(protection); hooks?.beforeSave?.() },
    } : {}) })
  if (r.kind === 'error' && r.writtenRaw !== undefined) {
    candidate.raw = r.writtenRaw
    if (useApp.getState().doc?.project_id === candidate.doc.project_id) useApp.setState({ persistedRaw: r.writtenRaw, saveStatus: 'error', saveError: r.message })
  }
  if (r.kind !== 'saved') { reportError('Lưu dự án thất bại', r.message); return false }
  candidate.raw = r.raw
  if (makeActive) {
    const protection = hasNativeTransferBridge() ? await readTransferRecoveryProtection() : undefined
    activate(candidate.doc, r.raw, false, protection)
  } else useApp.setState({ registry: loadRegistry(undefined, true) })
  if (!keep) pendingCandidates.delete(key)
  return true
}
function requestTransition(run: () => Promise<boolean>, skipGuard = false, discard = false): Promise<boolean> {
  const st = useApp.getState()
  if (st.transitionBusy || st.leavePrompt) return Promise.resolve(false)
  if (!skipGuard && hasUnsaved(st)) {
    if (st.saveStatus === 'conflict') {
      st.toast('warn', 'Đang có xung đột tệp', 'Hãy Tải lại hoặc Lưu thành trước khi chuyển dự án.')
      return Promise.resolve(false)
    }
    if (st._autosaveTimer) clearTimeout(st._autosaveTimer)
    return new Promise(resolve => useApp.setState({ leavePrompt: { run, resolve }, _autosaveTimer: null }))
  }
  return executeTransition(run, false, discard)
}
async function executeTransition(run: () => Promise<boolean>, save: boolean, discard = false): Promise<boolean> {
  const source = useApp.getState()
  const sourceEpoch = source.doc ? projectEpoch(source, source.doc.project_id) : undefined
  let journal: string | null = null
  try {
    const pendingDraft = source.doc ? draftWrites.get(source.doc.project_id) : undefined
    if (save) {
      if (source.crosslinkEditor?.composing) {
        source.toast('warn', finishCompositionMessage)
        return false
      }
      if (!source.commitEdit() || !source.commitCrosslinkEdit()) return false
    }
    useApp.setState({ transitionBusy: true })
    if (!save && source.doc) {
      if (pendingDraft) await pendingDraft
      const raw = readProjectJournalRaw(source, source.doc.project_id)
      if (raw && closeOwnsDraft(source, raw)) journal = raw
    }
    if (save) {
      const result = await useApp.getState().saveNow(true)
      if (result.kind !== 'saved' || result.stillDirty) return false
    } else if (activeSave?.generation === source.generation) await activeSave.promise
    const ok = await run()
    if (ok && source.doc && useApp.getState().generation !== source.generation && journal && (discard || !notesSaveVerification(source))) {
      const { project_id: id } = source.doc
      await writeProjectAuxiliary(source, protection => {
        const key = projectJournalKey(source, id)
        if (key !== null && localStorage.getItem(key) === journal && !isAuxiliaryProtected('journal', key, journal, protection)) clearDraftJournal(id, key)
      })
    }
    return ok
  } catch (e) { reportError('Không thể hoàn tất thao tác', e); return false }
  finally {
    useApp.setState({ transitionBusy: false })
    const st = useApp.getState()
    if (st.saveStatus === 'dirty' && !st.leavePrompt) st.scheduleAutosave()
    resumeNotesDraft(source, sourceEpoch)
  }
}

function uniqueName(base: string, existing: string[]): string {
  if (!existing.includes(base)) return base
  let i = 2
  while (existing.includes(`${base} (${i})`)) i++
  return `${base} (${i})`
}

let stopAppearanceWatch: (() => void) | undefined
function applyAppearance(mode: 'system' | 'light' | 'dark') {
  if (typeof document === 'undefined') return
  stopAppearanceWatch?.()
  stopAppearanceWatch = undefined
  const root = document.documentElement
  const media = mode === 'system' ? window.matchMedia('(prefers-color-scheme: dark)') : null
  const update = () => {
    const dark = mode === 'dark' || !!media?.matches
    root.classList.toggle('dark', dark)
    root.style.colorScheme = dark ? 'dark' : 'light'
  }
  update()
  if (media?.addEventListener) {
    media.addEventListener('change', update)
    stopAppearanceWatch = () => media.removeEventListener('change', update)
  }
}

/* Giảm chuyển động (Cài đặt → Chung): tắt animation trang trí (.omm-fade-in —
 * animation duy nhất của app), không đụng transition chức năng. */
function applyReduceMotion(on: boolean) {
  if (typeof document === 'undefined') return
  document.documentElement.classList.toggle('omm-reduce-motion', on)
}

export type NativeCloseDecision =
  | { decision: 'allow-clean'; projectName: string | null }
  | { decision: 'busy'; message: string }
  | { decision: 'conflict'; message: string }
  | { decision: 'confirm-dirty'; projectName: string; saveStatus: SaveStatus; generation: number }

export function inspectNativeCloseState(requestId: string): NativeCloseDecision {
  nativeCloseAttempt = undefined
  const st = useApp.getState()
  if (st.transitionBusy || st.leavePrompt) {
    return { decision: 'busy', message: 'Đang có thao tác lưu hoặc chuyển dự án khác.' }
  }
  const readOnly = isUntouchedRegistryReadOnly(st)
  if (st.doc && !readOnly) {
    if (isRegistryReadOnly(st) && st.saveStatus !== 'conflict' && projectRaw(st.doc.project_id) === st.persistedRaw) {
      return { decision: 'conflict', message: 'Hãy Xuất nội dung đang làm trước khi đóng. Danh sách dự án hiện không thể ghi an toàn.' }
    }
    const meta = loadRegistry().find(entry => entry.id === st.doc!.project_id)
    if (st.saveStatus === 'conflict' || projectRaw(st.doc.project_id) !== st.persistedRaw
      || !meta || meta.storageEpoch !== projectEpoch(st, st.doc.project_id)) {
      if (st.saveStatus !== 'conflict') {
        st.toast('warn', 'Xung đột tệp', 'Dự án đã thay đổi hoặc bị xóa ở phiên khác. Chọn Tải lại hoặc Lưu thành.')
        useApp.setState({ saveStatus: 'conflict' })
      }
      return { decision: 'conflict', message: 'Dự án đang có xung đột tệp. Hãy chọn Tải lại hoặc Lưu thành trước khi đóng.' }
    }
  }
  nativeCloseAttempt = {
    id: requestId,
    state: st,
    readOnly,
    epoch: st.doc ? projectEpoch(st, st.doc.project_id) : undefined,
    journalRaw: st.doc ? readProjectJournalRaw(st, st.doc.project_id) : null,
    deadline: Infinity,
  }
  for (const entry of pendingDraftWrites) {
    if (closeMatchesDraft(nativeCloseAttempt, entry)) entry.preserveForeign = true
  }
  const hasInFlightSave = !!(activeSave && activeSave.generation === st.generation)
  if (!readOnly && (hasUnsaved(st) || hasInFlightSave)) {
    if (st._autosaveTimer) {
      clearTimeout(st._autosaveTimer)
      useApp.setState({ _autosaveTimer: null })
    }
    return {
      decision: 'confirm-dirty',
      projectName: st.doc?.name ?? 'Dự án',
      saveStatus: st.saveStatus,
      generation: st.generation,
    }
  }
  return { decision: 'allow-clean', projectName: st.doc?.name ?? null }
}

type NativeCloseResult = { ok: true; sessionWarning?: string } | { ok: false; kind?: string; error: string }

type NativeCloseAttempt = {
  id: string
  state: AppState
  epoch?: string
  journalRaw: string | null
  deadline: number
  readOnly: boolean
  finishedComposition?: CrosslinkEditorState
  resumeDraftTimer?: true
}
let nativeCloseAttempt: NativeCloseAttempt | undefined
const staleNativeClose = 'Dự án hoặc bản nháp đã thay đổi trong khi đóng. Hãy kiểm tra và thử lại.'
const finishCompositionMessage = 'Hãy hoàn tất nội dung đang nhập rồi thử lại.'

function settleNativeComposition(attempt: NativeCloseAttempt) {
  const draft = useApp.getState().crosslinkEditor
  if (attempt.finishedComposition && draft?.composing && draft === attempt.state.crosslinkEditor) {
    useApp.setState({ crosslinkEditor: attempt.finishedComposition })
  }
}

function closeMatchesDraft(attempt: NativeCloseAttempt, entry: Pick<PendingDraftWrite, 'id' | 'generation' | 'epoch'>) {
  return attempt.state.doc?.project_id === entry.id
    && attempt.state.generation === entry.generation && attempt.epoch === entry.epoch
}

function matchingCloseState(attempt: NativeCloseAttempt, expected: AppState) {
  const current = useApp.getState()
  if (nativeCloseAttempt !== attempt || performance.now() >= attempt.deadline || current.transitionBusy || current.leavePrompt
    || current.generation !== expected.generation || current.doc !== expected.doc || current.editor !== expected.editor
    || current.crosslinkEditor !== expected.crosslinkEditor
    || current.persistedRaw !== expected.persistedRaw) throw new Error(staleNativeClose)
  if (attempt.readOnly) {
    if (!current.doc || !isUntouchedRegistryReadOnly(current)
      || readProjectJournalRaw(current, current.doc.project_id) !== attempt.journalRaw) throw new Error(staleNativeClose)
    return current
  }
  if (current.doc) {
    const { project_id: id } = current.doc
    const meta = loadRegistry().find(entry => entry.id === id)
    if (!meta || meta.storageEpoch !== attempt.epoch || !current.persistedRaw
      || projectRaw(id) !== current.persistedRaw || current.saveStatus === 'conflict') {
      throw new Error(staleNativeClose)
    }
  }
  return current
}

function beginNativeClose(id: string) {
  const attempt = nativeCloseAttempt
  if (!attempt || attempt.id !== id || attempt.deadline !== Infinity) throw new Error(staleNativeClose)
  // Complete before the native bridge's timeout, even if a previous write is slow.
  attempt.deadline = performance.now() + 5500
  matchingCloseState(attempt, attempt.state)
  return attempt
}

function closeOwnsDraft(state: AppState, raw: string) {
  const id = state.doc?.project_id
  if (!id) return false
  if (ownsCommittedDraft(state, raw)) return true
  if (liveNotesReconciliations(state).some(task => (!task.journal || task.journal.key === projectJournalKey(state, id)) && notesTaskOwnsRaw(task, raw))) return true
  const editor = state.editor
  if (!editor) return false
  try {
    const journal = JSON.parse(raw) as DraftJournalRecord | null
    return journal?.journal_schema_version === 1 && journal.project_id === id && journal.editor_session_id === editor.sessionId
      && journal.node_id === editor.nodeId && journal.field === editor.field
  } catch { return false }
}

async function finishNativeClose(
  attempt: NativeCloseAttempt,
  expected: AppState,
  journalRaw: string | null,
  discard = false,
): Promise<NativeCloseResult> {
  await flushCameraSession()
  return withStorageWrite(async () => {
    const id = expected.doc?.project_id
    const journalKey = id ? projectJournalKey(expected, id) : null
    function verify() {
      const current = matchingCloseState(attempt, expected)
      if (id) assertProjectNotRestoring(id, protection)
      if (activeSave?.generation === current.generation || (!discard && hasUnsaved(current))
        || (!discard && journalKey && localStorage.getItem(journalKey) !== journalRaw)
        || (id && draftWrites.has(id))) throw new Error(staleNativeClose)
      return current
    }
    const protection = id ? await currentAuxiliaryProtection() : undefined
    const keepSession = id && protection ? isTransferSessionProtected(id, protection) : false
    const current = verify()
    let sessionWarning: string | undefined
    if (id && !keepSession) {
      try { saveSession(id, { camera: current.camera, storageEpoch: attempt.epoch }) }
      catch { sessionWarning = 'Không lưu được vị trí canvas trước khi đóng.' }
    }
    verify()
    if (discard && id && journalKey) {
      const diskDoc = readStoredProject(expected.persistedRaw, id)
      if (!diskDoc) throw new Error('Không đọc được bản lưu để bỏ thay đổi.')
      const currentDraft = localStorage.getItem(journalKey)
      const discardJournal = currentDraft !== null && closeOwnsDraft(expected, currentDraft)
        && !isAuxiliaryProtected('journal', journalKey, currentDraft, protection)
      if (!discardJournal && currentDraft !== journalRaw) throw new Error(staleNativeClose)
      if (discardJournal) {
        if (localStorage.getItem(journalKey) !== currentDraft) throw new Error(staleNativeClose)
        clearDraftJournal(id, journalKey)
        if (localStorage.getItem(journalKey) !== null) throw new Error('Không xác thực được việc dọn bản nháp.')
        ownedCommittedJournals.delete(id)
      }
      const state = matchingCloseState(attempt, expected)
      if (state._journalTimer) clearTimeout(state._journalTimer)
      if (state._autosaveTimer) clearTimeout(state._autosaveTimer)
      useApp.setState({ doc: diskDoc, editor: null, crosslinkEditor: null, saveStatus: 'clean', saveError: null, _autosaveTimer: null, _journalTimer: null, _notesJournalReconciliations: [], _notesSaveVerification: null })
    }
    try { markCleanShutdown() } catch { /* recovery remains available */ }
    nativeCloseAttempt = undefined
    return { ok: true, sessionWarning }
  })
}

export async function finalizeNativeCleanClose(requestId: string): Promise<NativeCloseResult> {
  try {
    const attempt = beginNativeClose(requestId)
    if (attempt.readOnly) {
      return await withStorageWrite(() => {
        matchingCloseState(attempt, attempt.state)
        nativeCloseAttempt = undefined
        return { ok: true }
      })
    }
    if (hasUnsaved(attempt.state)) throw new Error(staleNativeClose)
    const id = attempt.state.doc?.project_id
    const pending = id ? draftWrites.get(id) : undefined
    if (pending) await pending
    const journalRaw = id ? readProjectJournalRaw(attempt.state, id) : null
    if (journalRaw !== attempt.journalRaw && (!pending || journalRaw !== null)) throw new Error(staleNativeClose)
    return await finishNativeClose(attempt, attempt.state, journalRaw)
  } catch (error) { return nativeCloseFailure(requestId, error) }
}

export async function commitAndFlushNativeClose(requestId: string): Promise<NativeCloseResult> {
  try {
    const attempt = beginNativeClose(requestId)
    settleNativeComposition(attempt)
    const st = attempt.state
    if (useApp.getState().crosslinkEditor?.composing) throw new Error(finishCompositionMessage)
    const ownedDraft = attempt.journalRaw !== null && closeOwnsDraft(st, attempt.journalRaw)
    if (st.editor && !st.commitEdit()) throw new Error('Không thể áp dụng nội dung đang soạn trước khi lưu.')
    if (!st.commitCrosslinkEdit(true)) throw new Error('Không thể áp dụng nhãn đang soạn trước khi lưu.')
    const expected = useApp.getState()
    if (hasUnsaved(expected) || activeSave?.generation === expected.generation) {
      const result = await expected.saveNow(true)
      if (result.kind !== 'saved' || result.stillDirty) {
        throw new Error(result.kind === 'error' || result.kind === 'conflict' ? result.message : 'Không thể lưu dự án an toàn.')
      }
    }
    const after = useApp.getState()
    if (after.doc !== expected.doc || after.editor !== expected.editor || after.crosslinkEditor !== expected.crosslinkEditor || after.generation !== expected.generation) {
      throw new Error(staleNativeClose)
    }
    if (after.doc) await draftWrites.get(after.doc.project_id)
    matchingCloseState(attempt, after)
    const raw = after.doc ? readProjectJournalRaw(after, after.doc.project_id) : null
    if (raw !== null && (raw !== attempt.journalRaw || ownedDraft)) {
      throw new Error('Chưa xác minh được việc lưu và dọn bản nháp.')
    }
    return await finishNativeClose(attempt, after, raw)
  } catch (error) { return nativeCloseFailure(requestId, error) }
}

export async function discardAndPrepareNativeClose(requestId: string): Promise<NativeCloseResult> {
  try {
    const attempt = beginNativeClose(requestId)
    const st = attempt.state
    const id = st.doc?.project_id
    if (!id) return await finishNativeClose(attempt, st, null)
    if (st._journalTimer) {
      clearTimeout(st._journalTimer)
      attempt.resumeDraftTimer = true
    }
    if (st._autosaveTimer) clearTimeout(st._autosaveTimer)
    useApp.setState({ _autosaveTimer: null, _journalTimer: null })
    if (activeSave?.generation === st.generation) await activeSave.promise
    await draftWrites.get(id)
    return await finishNativeClose(attempt, st, attempt.journalRaw, true)
  } catch (error) { return nativeCloseFailure(requestId, error) }
}

function nativeCloseFailure(requestId: string, error: unknown): NativeCloseResult {
  cancelNativeClose(requestId)
  return { ok: false, error: error instanceof Error ? error.message : String(error) }
}

export function cancelNativeClose(requestId: string): { ok: true } {
  const attempt = nativeCloseAttempt
  if (attempt?.id === requestId) {
    nativeCloseAttempt = undefined
    settleNativeComposition(attempt)
    const st = useApp.getState()
    if (st.saveStatus === 'dirty' && !st.leavePrompt) st.scheduleAutosave()
    const id = st.doc?.project_id
    if ((attempt.resumeDraftTimer || st._journalTimer) && id && st.editor
      && st.editor.sessionId === attempt.state.editor?.sessionId
      && closeMatchesDraft(attempt, { id, generation: st.generation, epoch: projectEpoch(st, id) })) {
      if (st.editor.field === 'notes' && !st.editor.composing && st.editor.draft === st.editor.baseText) {
        beginNotesReconciliation(st)
      } else if (st.settings.draftJournalEnabled) {
        scheduleEditorDraft(st, true)
      } else if (st._journalTimer) {
        clearTimeout(st._journalTimer)
        useApp.setState({ _journalTimer: null })
      }
    }
    if (!useApp.getState()._journalTimer) resumeNotesDraft(attempt.state, attempt.epoch)
  }
  return { ok: true }
}

/* helper không thuộc store nhưng dùng chung */
export { getTopic }

// Expose store on window for E2E verification & Native bridge testing.
if (typeof window !== 'undefined' && (process.env.NODE_ENV !== 'production'
  || (window as unknown as { __OMM_NATIVE_MACOS__?: { testHarness?: boolean } }).__OMM_NATIVE_MACOS__?.testHarness)) {
  ;(window as unknown as { __ommUseApp?: typeof useApp }).__ommUseApp = useApp
  ;(window as unknown as { __ommCmdBuilders?: typeof cmdBuilders }).__ommCmdBuilders = cmdBuilders
  // Cầu nối IO (dev-only) phục vụ kiểm chứng import/export E2E — không ảnh hưởng bản production.
  void Promise.all([import('./io/exporters'), import('./io/importers')]).then(([ex, im]) => {
    ;(window as unknown as { __ommIO?: unknown }).__ommIO = { ...ex, ...im }
  })
}
