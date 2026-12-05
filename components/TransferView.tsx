'use client'

import React, { useCallback, useEffect, useState } from 'react'
import {
  EXPECTED_LOCAL_ORIGIN, WORKSPACE_TRANSFER_MAX_BYTES,
  WorkspaceTransferPackage,
  TransferJournalState,
  prepareWorkspaceExport,
  validateTransferPackage,
  importWorkspaceTransactional,
  listExistingWorkspaceKeys,
  type TransferJournalHooks,
} from '../lib/transfer/workspaceTransfer'
import { download } from '../lib/io/exporters'
import { isNativeMacOS, mountNativeBridge } from '../lib/native/bridge'
import { callNativeTransfer, readTransferRecoveryProtection } from '../lib/native/transferBridge'
import { registerMenuUiActions } from '../lib/core/menuCatalog'
import { AboutDialog, GuideDialog, ShortcutsDialog } from './dialogs'

export function TransferView() {
  const [role] = useState<'source' | 'target'>(() => {
    if (typeof window === 'undefined') return 'target'
    return new URLSearchParams(window.location.search).get('role') === 'source' ? 'source' : 'target'
  })
  const [nativeMac] = useState<boolean>(() => isNativeMacOS())
  const [sourcePkg, setSourcePkg] = useState<WorkspaceTransferPackage | null>(null)
  const [settingsChange, setSettingsChange] = useState<'omitted' | 'normalized' | null>(null)
  const [targetPkg, setTargetPkg] = useState<WorkspaceTransferPackage | null>(null)
  const [rollbackOnly, setRollbackOnly] = useState(false)
  const [journal, setJournal] = useState<TransferJournalState | null>(null)
  const [existingCount, setExistingCount] = useState(0)
  const [status, setStatus] = useState<{ kind: 'idle' | 'busy' | 'ok' | 'error'; text: string }>({ kind: 'idle', text: '' })
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)

  const [guide, setGuide] = useState(false)
  const [about, setAbout] = useState(false)
  useEffect(() => {
    if (!nativeMac) return
    const unregister = registerMenuUiActions({ openGuide: () => setGuide(true), openAbout: () => setAbout(true), openTrash: () => {} })
    const unmount = mountNativeBridge()
    return () => { unmount(); unregister() }
  }, [nativeMac])

  const refreshTargetState = useCallback(async () => {
    setExistingCount(listExistingWorkspaceKeys(window.localStorage).length)
    if (isNativeMacOS()) {
      const res = await callNativeTransfer({ action: 'getState' })
      if (res.ok) setJournal(res.journal ?? null)
    }
  }, [])

  useEffect(() => {
    let active = true
    if (role === 'source') {
      void prepareWorkspaceExport(window.localStorage, window.location.origin, nativeMac ? readTransferRecoveryProtection : undefined).then(({ pkg, settingsChange }) => {
        if (active) {
          setSourcePkg(pkg)
          setSettingsChange(settingsChange)
        }
      }).catch(error => { if (active) setStatus({ kind: 'error', text: String(error) }) })
    } else {
      void Promise.resolve().then(() => {
        if (active) void refreshTargetState()
      })
    }
    return () => { active = false }
  }, [role, nativeMac, refreshTargetState])

  const handleSaveSourcePackage = async () => {
    if (!sourcePkg) return
    const json = JSON.stringify(sourcePkg, null, 2)
    const fileName = `openmindmap-workspace-transfer-${sourcePkg.createdAt.slice(0, 10)}.json`
    if (nativeMac) {
      const res = await callNativeTransfer({ action: 'savePackageFile', fileName, json })
      if (res.ok) setStatus({ kind: 'ok', text: `Đã lưu gói chuyển dữ liệu (${sourcePkg.summary.totalEntries} khóa).` })
      else if (res.error) setStatus({ kind: 'error', text: res.error })
    } else {
      download(new Blob([json], { type: 'application/json' }), fileName)
      setStatus({ kind: 'ok', text: `Đã tải xuống ${fileName}. Hãy mở OpenMindmap macOS ở chế độ chuyển dữ liệu để nạp gói này.` })
    }
  }

  const handleSelectPackageFile = async (file: File) => {
    setTargetPkg(null)
    setRollbackOnly(false)
    if (file.size > WORKSPACE_TRANSFER_MAX_BYTES) {
      setStatus({ kind: 'error', text: 'Gói chuyển dữ liệu vượt giới hạn dung lượng.' })
      return
    }
    setStatus({ kind: 'busy', text: 'Đang xác minh gói chuyển dữ liệu…' })
    try {
      const check = await validateTransferPackage(await file.text(), window.location.origin)
      if (!check.ok) {
        if (check.rollbackPackage && nativeMac) {
          const state = (await callNativeTransfer({ action: 'getState' })).journal
          if (state && (state.version === 2 || state.version === 3 || state.version === 4) && state.status === 'in_progress' && !state.blockedKey
            && state.packageSha256 === check.rollbackPackage.digestSha256 && state.totalKeys === check.rollbackPackage.entries.length) {
            setTargetPkg(check.rollbackPackage)
            setRollbackOnly(true)
          }
        }
        setStatus({ kind: 'error', text: check.message })
        return
      }
      setTargetPkg(check.pkg)
      setStatus({ kind: 'idle', text: `Đã kiểm tra SHA-256 hợp lệ: ${check.pkg.summary.projects} dự án, ${check.pkg.summary.journals} bản nháp, ${check.pkg.summary.trashCount} thùng rác.` })
    } catch (error) {
      setStatus({ kind: 'error', text: String(error) })
    }
  }

  const handleRunImport = async () => {
    if (!targetPkg || status.kind === 'busy') return
    setStatus({ kind: 'busy', text: rollbackOnly ? 'Đang xác minh và hoàn tác phiên chuyển…' : 'Đang nạp và xác minh SHA-256 từng khóa dữ liệu…' })
    setProgress({ done: 0, total: targetPkg.entries.length })

    const packageSha256 = targetPkg.digestSha256
    const nativeJournalWrite = async (action: string, payload: Record<string, unknown> = {}) => {
      const res = await callNativeTransfer({ action, ...payload, packageSha256 })
      return res.ok ? { ok: true as const } : { ok: false as const, error: res.error ?? 'Lỗi journal macOS.' }
    }
    const hooks: TransferJournalHooks = {
      getState: async () => {
        const res = await callNativeTransfer({ action: 'getState' })
        if (!res.ok) throw new Error(res.error ?? 'Không đọc được trạng thái journal.')
        return res.journal ?? null
      },
      beginOrResume: (packageSha256, totalKeys, replaceLegacyId) => nativeMac
        ? nativeJournalWrite('beginOrResume', { packageSha256, totalKeys, replaceLegacyId: replaceLegacyId ?? null })
        : Promise.resolve({ ok: false, error: 'Chế độ đích chỉ chạy trong ứng dụng OpenMindmap macOS.' }),
      blockIntent: (transferId, key) => nativeJournalWrite('blockIntent', { transferId, key }),
      prepareKey: intent => nativeJournalWrite('prepareKey', intent),
      markKey: intent => nativeJournalWrite('markKey', intent),
      prepareRollback: (transferId, pending) => nativeJournalWrite('prepareRollback', { transferId, ...pending }),
      recordRollbackKey: (transferId, key, phase) => nativeJournalWrite('recordRollbackKey', { transferId, key, phase }),
      prepareFinalFlag: transferId => nativeJournalWrite('prepareFinalFlag', { transferId }),
      complete: transferId => nativeJournalWrite('complete', { transferId }),
      rollback: (transferId, reason) => nativeJournalWrite('rollback', { transferId, reason }),
    }

    try {
      const input = rollbackOnly ? { rollbackPackage: targetPkg, expectedOrigin: window.location.origin } : targetPkg
      const result = await importWorkspaceTransactional(input, window.localStorage, hooks, {
        expectedOrigin: window.location.origin,
        onProgress: (done, total) => setProgress({ done, total }),
      })
      const rollbackFinished = rollbackOnly && result.rolledBackKeys !== undefined
      if (rollbackFinished) setTargetPkg(null)
      setStatus({ kind: result.ok || result.verifiedComplete || rollbackFinished ? 'ok' : 'error', text: result.message })
    } catch (error) {
      setStatus({ kind: 'error', text: `Chưa xác nhận được việc chuyển dữ liệu: ${error instanceof Error ? error.message : String(error)}. Hãy thử lại với cùng gói.` })
    } finally {
      setProgress(null)
      await refreshTargetState().catch(() => {})
    }
  }

  const handleOpenMainApp = async () => {
    const result = await callNativeTransfer({ action: 'exitTransferToApp', transferId: journal?.transferId ?? null })
    if (!result.ok) setStatus({ kind: 'error', text: result.error ?? 'Chưa xác nhận được dữ liệu đã chuyển.' })
  }

  return (
    <main className="min-h-dvh bg-[var(--bg)] px-6 py-10 text-[var(--text)]">
      <div className="mx-auto max-w-2xl rounded-2xl border border-[var(--border)] bg-[var(--panel)] p-6 shadow-md">
        <div className="flex items-center justify-between gap-3 border-b border-[var(--border)] pb-4">
          <div>
            <h1 className="text-[18px] font-semibold">Chuyển dữ liệu không gian làm việc OpenMindmap</h1>
            <p className="mt-1 text-[12.5px] text-[var(--text2)]">
              Công cụ nâng cấp một lần tại loopback cục bộ ({EXPECTED_LOCAL_ORIGIN}) — hoàn toàn không gửi dữ liệu ra mạng.
            </p>
          </div>
          <span className="rounded-md bg-[var(--accentSoft)] px-2.5 py-1 text-[11px] font-semibold text-[var(--accent)]">
            {role === 'source' ? 'Nguồn trình duyệt (chỉ đọc)' : 'Ứng dụng macOS đích (tiền khởi tạo)'}
          </span>
        </div>

        {role === 'source' ? (
          <div className="mt-5 space-y-4">
            <div className="rounded-xl border border-[var(--border)] bg-[var(--bg)] p-4 text-[13px]">
              <div className="font-medium">Ảnh chụp chỉ đọc từ trình duyệt hiện tại</div>
              {sourcePkg ? (
                <ul className="mt-2 space-y-1 text-[12.5px] text-[var(--text2)]">
                  <li>Dự án: <strong>{sourcePkg.summary.projects}</strong> · Bản sao lưu: <strong>{sourcePkg.summary.backups}</strong></li>
                  <li>Bản nháp Recovery: <strong>{sourcePkg.summary.journals}</strong> · Thùng rác: <strong>{sourcePkg.summary.trashCount}</strong></li>
                  <li>Phiên camera: <strong>{sourcePkg.summary.sessions}</strong> · cleanShutdown gốc: <code>{sourcePkg.cleanShutdown ?? 'null (chưa tắt sạch)'}</code></li>
                  <li>SHA-256 gói: <code className="break-all text-[11px]">{sourcePkg.digestSha256}</code></li>
                </ul>
              ) : (
                <p className="mt-2 text-[12px] text-[var(--text3)]">Đang đọc dữ liệu cục bộ dưới khóa ghi an toàn…</p>
              )}
            </div>
            {settingsChange && <p className="text-[12.5px] text-[var(--text2)]">
              {settingsChange === 'omitted' ? 'Cài đặt nguồn không đọc được. Máy đích sẽ dùng cài đặt mặc định.'
                : 'Máy đích sẽ dùng giá trị mặc định cho các cài đặt nguồn không hợp lệ.'}
            </p>}
            <button
              type="button"
              disabled={!sourcePkg || sourcePkg.summary.totalEntries === 0}
              onClick={() => void handleSaveSourcePackage()}
              className="h-10 rounded-lg bg-[var(--accent)] px-4 text-[13px] font-medium text-[var(--onAccent)] hover:bg-[var(--accentStrong)] disabled:opacity-40"
            >
              Xuất gói chuyển dữ liệu có chữ ký SHA-256…
            </button>
          </div>
        ) : (
          <div className="mt-5 space-y-4">
            <div className="rounded-xl border border-[var(--border)] bg-[var(--bg)] p-4 text-[12.5px] text-[var(--text2)]">
              <div>Trạng thái kho dữ liệu đích: <strong>{existingCount}</strong> khóa hiện có</div>
              {journal && (
                <div className="mt-1">
                  Journal chuyển dữ liệu: <code>{journal.status}</code> ({journal.completedKeys.length}/{journal.totalKeys} khóa)
                </div>
              )}
            </div>

            <label className="flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed border-[var(--border)] p-6 text-center hover:border-[var(--accent)]">
              <span className="text-[13px] font-medium">Chọn tệp gói chuyển dữ liệu (<code>openmindmap-workspace-transfer-*.json</code>)</span>
              <input
                type="file"
                disabled={status.kind === 'busy'}
                accept=".json"
                className="hidden"
                onChange={(e) => {
                  const f = e.currentTarget.files?.[0]
                  e.currentTarget.value = ''
                  if (f) void handleSelectPackageFile(f)
                }}
              />
            </label>

            {targetPkg && (
              <div className="rounded-xl border border-[var(--border)] bg-[var(--bg)] p-4 text-[12.5px]">
                <div>Dự án: <strong>{targetPkg.summary.projects}</strong> · Backup: <strong>{targetPkg.summary.backups}</strong> · Recovery journal: <strong>{targetPkg.summary.journals}</strong> · Trash: <strong>{targetPkg.summary.trashCount}</strong></div>
                <div className="mt-1 text-[11px] text-[var(--text3)]">SHA-256: <code className="break-all">{targetPkg.digestSha256}</code></div>
              </div>
            )}

            {progress && (
              <div className="text-[12px] text-[var(--text2)]">Tiến độ: {progress.done}/{progress.total} khóa</div>
            )}

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={!targetPkg || status.kind === 'busy'}
                onClick={() => void handleRunImport()}
                className="h-10 rounded-lg bg-[var(--accent)] px-4 text-[13px] font-medium text-[var(--onAccent)] hover:bg-[var(--accentStrong)] disabled:opacity-40"
              >
                {rollbackOnly ? 'Hoàn tác phiên chuyển' : journal?.status === 'in_progress' ? 'Tiếp tục chuyển dữ liệu' : 'Bắt đầu chuyển dữ liệu'}
              </button>
              {status.kind === 'ok' && nativeMac && journal?.status === 'completed' && (
                <button
                  type="button"
                  onClick={() => void handleOpenMainApp()}
                  className="h-10 rounded-lg border border-[var(--accent)] px-4 text-[13px] font-medium text-[var(--accent)] hover:bg-[var(--hover)]"
                >
                  Mở OpenMindmap ngay
                </button>
              )}
            </div>
          </div>
        )}

        {status.text && (
          <div
            role="status"
            className={`mt-4 rounded-lg border p-3 text-[12.5px] ${
              status.kind === 'error'
                ? 'border-[var(--danger)] bg-[var(--dangerSoft)] text-[var(--danger)]'
                : status.kind === 'ok'
                  ? 'border-[var(--success)] bg-[var(--successSoft)] text-[var(--success)]'
                  : 'border-[var(--border)] bg-[var(--bg)] text-[var(--text)]'
            }`}
          >
            {status.text}
          </div>
        )}
        {nativeMac && <>
        <GuideDialog open={guide} onClose={() => setGuide(false)} />
        <AboutDialog open={about} onClose={() => setAbout(false)} />
        <ShortcutsDialog />
      </>}
    </div>
    </main>
  )
}
