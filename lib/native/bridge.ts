import {
  useApp,
  inspectNativeCloseState,
  finalizeNativeCleanClose,
  commitAndFlushNativeClose,
  discardAndPrepareNativeClose,
  cancelNativeClose,
  effectiveSaveStatus,
} from '../store'
import {
  buildCatalogItems,
  buildMenuStateSnapshot,
  hasBlockingDialogOpen,
  type MenuCommandId,
  type MenuStateSnapshot,
} from '../core/menuCatalog'

interface NativeHostMeta {
  platform: 'macos'
  appVersion?: string
  transferMode?: boolean
  transferRole?: 'source' | 'target'
}

interface WebKitHandlers {
  ommMenuState?: { postMessage: (msg: unknown) => void }
  ommDownload?: { postMessage: (msg: unknown) => void }
  ommTransfer?: { postMessage: (msg: unknown) => void }
  ommLog?: { postMessage: (msg: unknown) => void }
}

interface ExecuteCommandRequest {
  commandId: MenuCommandId
  requestId?: string
  viewSession?: string
  expectedProjectGeneration?: number
  targetId?: string
}

export interface ExecuteCommandResult {
  ok: boolean
  handled: boolean
  deduplicated?: boolean
  reason?: string
  generation: number
  state: MenuStateSnapshot
}

declare global {
  interface Window {
    __OMM_NATIVE_MACOS__?: NativeHostMeta
    webkit?: { messageHandlers?: WebKitHandlers }
    __ommBridge?: {
      viewSession: string
      getState: () => MenuStateSnapshot
      executeCommand: (req: ExecuteCommandRequest) => ExecuteCommandResult
      prepareNativeClose: (requestId: string) => ReturnType<typeof inspectNativeCloseState>
      finalizeCleanClose: (requestId: string) => ReturnType<typeof finalizeNativeCleanClose>
      commitAndFlushBeforeClose: (requestId: string) => ReturnType<typeof commitAndFlushNativeClose>
      discardAndPrepareClose: (requestId: string) => ReturnType<typeof discardAndPrepareNativeClose>
      cancelNativeClose: (requestId: string) => ReturnType<typeof cancelNativeClose>
    }
    __ommResolveNativeDownload?: (res: { id: string; ok: boolean; cancelled?: boolean; path?: string | null; error?: string | null }) => void
  }
}

export function isNativeMacOS(): boolean {
  return typeof window !== 'undefined' && window.__OMM_NATIVE_MACOS__?.platform === 'macos'
}

export function mountNativeBridge(): () => void {
  if (typeof window === 'undefined') return () => {}
  const processedRequests = new Map<string, string>()

  const viewSession = `vs-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastSerialized = ''

  const pushMenuState = (force = false) => {
    const snap = buildMenuStateSnapshot(viewSession, useApp.getState())
    const serialized = JSON.stringify(snap)
    if (!force && serialized === lastSerialized) return snap
    lastSerialized = serialized
    window.webkit?.messageHandlers?.ommMenuState?.postMessage(snap)
    return snap
  }

  const schedulePush = () => {
    if (timer) return
    timer = setTimeout(() => {
      timer = null
      pushMenuState()
    }, 16)
  }

  const resolveDownload: NonNullable<Window['__ommResolveNativeDownload']> = res => {
    if (res && !res.ok && !res.cancelled && res.error) {
      useApp.getState().toast('error', 'Lưu tệp thất bại', res.error)
    }
  }

  window.__ommResolveNativeDownload = resolveDownload
  window.__ommBridge = {
    viewSession,
    getState: () => buildMenuStateSnapshot(viewSession, useApp.getState()),
    executeCommand: (req: ExecuteCommandRequest): ExecuteCommandResult => {
      const st = useApp.getState()
      const currentSnap = buildMenuStateSnapshot(viewSession, st)

      if (req.viewSession && req.viewSession !== viewSession) {
        return { ok: false, handled: false, reason: 'stale_view_session', generation: st.generation, state: currentSnap }
      }
      const requestIdentity = JSON.stringify([req.commandId, req.targetId, req.expectedProjectGeneration])
      if (req.requestId && processedRequests.has(req.requestId)) {
        if (processedRequests.get(req.requestId) !== requestIdentity) {
          return { ok: false, handled: false, reason: 'request_id_conflict', generation: st.generation, state: currentSnap }
        }
        return { ok: true, handled: false, deduplicated: true, reason: 'duplicate_request', generation: st.generation, state: currentSnap }
      }
      if (typeof req.expectedProjectGeneration === 'number' && req.expectedProjectGeneration !== st.generation) {
        return { ok: false, handled: false, reason: 'stale_generation', generation: st.generation, state: currentSnap }
      }
      if (st.transitionBusy || st.leavePrompt || st.layoutPickerOpen || hasBlockingDialogOpen()) {
        return { ok: false, handled: false, reason: 'ui_locked', generation: st.generation, state: currentSnap }
      }

      const item = buildCatalogItems(st).find((c) => c.id === req.commandId)
      if (!item) {
        return { ok: false, handled: false, reason: 'unknown_command', generation: st.generation, state: currentSnap }
      }
      if (item.disabled) {
        return { ok: false, handled: false, reason: 'disabled', generation: st.generation, state: currentSnap }
      }

      item.run(req.targetId)
      if (req.requestId) {
        processedRequests.set(req.requestId, requestIdentity)
        const oldest = processedRequests.keys().next().value
        if (processedRequests.size > 200 && oldest !== undefined) processedRequests.delete(oldest)
      }
      const nextSnap = pushMenuState(true)
      return { ok: true, handled: true, generation: useApp.getState().generation, state: nextSnap }
    },
    prepareNativeClose: requestId => {
      const decision = inspectNativeCloseState(requestId)
      pushMenuState(true)
      return decision
    },
    finalizeCleanClose: requestId => finalizeNativeCleanClose(requestId),
    commitAndFlushBeforeClose: requestId => commitAndFlushNativeClose(requestId),
    discardAndPrepareClose: requestId => discardAndPrepareNativeClose(requestId),
    cancelNativeClose: requestId => {
      const res = cancelNativeClose(requestId)
      pushMenuState(true)
      return res
    },
  }

  const unsubStore = useApp.subscribe((state, previous) => {
    if (state.doc !== previous.doc || state.registry !== previous.registry || state.selection !== previous.selection
      || state.generation !== previous.generation || state.saveStatus !== previous.saveStatus
      || effectiveSaveStatus(state) !== effectiveSaveStatus(previous)
      || state.transitionBusy !== previous.transitionBusy || state.leavePrompt !== previous.leavePrompt
      || !!state.editor !== !!previous.editor || (state.editor?.draft !== state.editor?.baseText) !== (previous.editor?.draft !== previous.editor?.baseText)
      || (state.crosslinkEditor?.text !== state.crosslinkEditor?.base) !== (previous.crosslinkEditor?.text !== previous.crosslinkEditor?.base)
      || state.editor?.composing !== previous.editor?.composing
      || state.layoutPickerOpen !== previous.layoutPickerOpen
      || state.crosslinkEditor?.composing !== previous.crosslinkEditor?.composing
      || state.past !== previous.past || state.future !== previous.future || state.toasts !== previous.toasts
      || state.sidebar !== previous.sidebar || state.inspectorOpen !== previous.inspectorOpen
      || state.gridOn !== previous.gridOn || state.snapOn !== previous.snapOn || state.minimapOn !== previous.minimapOn
      || state.drawMode !== previous.drawMode) schedulePush()
  })

  const onFocusOrModal = () => schedulePush()
  document.addEventListener('focusin', onFocusOrModal, true)
  document.addEventListener('focusout', onFocusOrModal, true)

  const dialogSelector = '[role="dialog"][aria-modal="true"]'
  const observer = new MutationObserver(records => {
    if (records.some(record => record.type === 'attributes'
      ? record.target instanceof Element && (record.target.matches(dialogSelector) || record.oldValue === 'dialog' || record.oldValue === 'true')
      : [...Array.from(record.addedNodes), ...Array.from(record.removedNodes)].some(node => node instanceof Element && (node.matches(dialogSelector) || node.querySelector(dialogSelector))))) schedulePush()
  })
  observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeOldValue: true, attributeFilter: ['role', 'aria-modal'] })

  pushMenuState(true)

  return () => {
    if (timer) clearTimeout(timer)
    unsubStore()
    observer.disconnect()
    document.removeEventListener('focusin', onFocusOrModal, true)
    document.removeEventListener('focusout', onFocusOrModal, true)
    if (window.__ommResolveNativeDownload === resolveDownload) delete window.__ommResolveNativeDownload
    delete window.__ommBridge
  }
}
