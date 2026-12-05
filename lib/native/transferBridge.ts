import type { TransferJournalState } from '../transfer/workspaceTransfer'
import type { TransferRecoveryProtection } from '../storage/projects'

type TransferBridgeMsg = { ok?: boolean; code?: string; error?: string; journal?: TransferJournalState | null; path?: string; protectionRaw?: string; legacyKeys?: string[] }

const pendingNativeCalls = new Map<string, (res: TransferBridgeMsg) => void>()

function resolveNativeTransfer(env: { reqId: string; result: TransferBridgeMsg }) {
  const resolve = pendingNativeCalls.get(env.reqId)
  if (resolve) {
    pendingNativeCalls.delete(env.reqId)
    resolve(env.result)
  }
}

export function callNativeTransfer(payload: Record<string, unknown>): Promise<TransferBridgeMsg> {
  if (typeof window === 'undefined') return Promise.resolve({ ok: false, error: 'Chưa kết nối với cầu nối macOS.' })
  const wk = (window as unknown as { webkit?: { messageHandlers?: { ommTransfer?: { postMessage: (msg: unknown) => void } } } }).webkit
  if (!wk?.messageHandlers?.ommTransfer) {
    return Promise.resolve({ ok: false, error: 'Chưa kết nối với cầu nối macOS.' })
  }
  ;(window as unknown as { __ommResolveNativeTransfer?: typeof resolveNativeTransfer }).__ommResolveNativeTransfer = resolveNativeTransfer
  const reqId = `tr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  return new Promise((resolve) => {
    const timer = payload.action === 'savePackageFile' ? null : setTimeout(() => {
      pendingNativeCalls.delete(reqId)
      resolve({ ok: false, error: 'Quá thời gian phản hồi journal macOS.' })
    }, 5000)
    pendingNativeCalls.set(reqId, (res) => {
      if (timer !== null) clearTimeout(timer)
      resolve(res)
    })
    try {
      wk.messageHandlers!.ommTransfer!.postMessage({ ...payload, reqId })
    } catch (error) {
      if (timer !== null) clearTimeout(timer)
      pendingNativeCalls.delete(reqId)
      resolve({ ok: false, error: String(error) })
    }
  })
}

export function hasNativeTransferBridge(): boolean {
  return typeof window !== 'undefined' && !!(window as unknown as {
    webkit?: { messageHandlers?: { ommTransfer?: unknown } }
  }).webkit?.messageHandlers?.ommTransfer
}

export async function readTransferRecoveryProtection(): Promise<TransferRecoveryProtection> {
  try {
    const response = await callNativeTransfer({ action: 'readRecoveryProtection' })
    if (response.ok && (response.protectionRaw === undefined || typeof response.protectionRaw === 'string')
      && (response.legacyKeys === undefined || Array.isArray(response.legacyKeys)
        && response.legacyKeys.every(key => typeof key === 'string'))) {
      return { raw: response.protectionRaw, legacyKeys: response.legacyKeys }
    }
  } catch { /* Recovery waits for verified journal evidence. */ }
  return { unavailable: true }
}
