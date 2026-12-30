import { sha256HexSync } from './sha256'
import { uuid, ProjectDocV3, assertDepthChange, assertUniqueTopicIds, topicDepths, assertProjectTimestamps, stableSeed, assertValidImportedProject, ImportValidationSource } from '../core/types'
import { loadRegistry, metaFromDoc, upsertMeta, saveProjectAtomic, loadSettings, saveSettings, pushBackup, readStoredProject, trashList, isTrashRestorePending, STORAGE_KEYS, assertRegistryTarget, rawRegistryEntry, sameCanonicalProject, retireVerifiedRestore } from './projects'

export { sameCanonicalProject } from './projects'

export type WriteResult =
  | { kind: 'saved'; raw: string }
  | { kind: 'conflict'; message: string }
  | { kind: 'error'; message: string; writtenRaw?: string }

export type NativeCollisionCheck =
  | { kind: 'free' }
  | { kind: 'equivalent'; raw: string; doc: ProjectDocV3 }
  | { kind: 'collision'; reason: 'different_content' | 'in_trash' | 'orphan_metadata' | 'unreadable_target' | 'unregistered_target'; message: string }

export interface NativeComparisonOptions {
  validationSource?: ImportValidationSource
  ignoreUpdatedAt?: boolean
  normalizedV3RevisionZero?: true
}

// Match only the defaults normalizeTopic fills during native parsing.
// Keep the original objects/raw for opening and every writer/proof check.
function nativeComparisonView(doc: ProjectDocV3): ProjectDocV3 {
  return { ...doc, topics: doc.topics.map(topic => ({
    ...topic,
    branch_color_seed: topic.branch_color_seed ?? stableSeed(topic.id),
    style: { ...topic.style, text: topic.style?.text ?? {},
      box_style: topic.style?.box_style ?? {}, hierarchy_edge: topic.style?.hierarchy_edge ?? {} },
  })) }
}

export function inspectNativeImportId(doc: ProjectDocV3, options: NativeComparisonOptions = {}): NativeCollisionCheck {
  try { assertRegistryTarget(doc.project_id, readStoredProject(projectRaw(doc.project_id), doc.project_id)) }
  catch { return { kind: 'collision', reason: 'unreadable_target', message: 'Không xác minh được danh tính dự án hiện tại. Dữ liệu được giữ nguyên.' } }
  if (trashList().some((item) => item.id === doc.project_id || item.restoreId === doc.project_id)) {
    return {
      kind: 'collision',
      reason: 'in_trash',
      message: 'ID dự án đang nằm trong Thùng rác. Hãy chọn "Nhập thành dự án mới (remap ID)" hoặc khôi phục từ Thùng rác.',
    }
  }
  if (loadRegistry().find(meta => meta.id === doc.project_id)?.pendingNativeOpen) {
    return { kind: 'collision', reason: 'unregistered_target', message: 'Hãy mở lại đúng tệp để hoàn tất lần nhập V3 đang dở.' }
  }
  const raw = projectRaw(doc.project_id)
  if (raw === null) {
    if (loadRegistry().some((m) => m.id === doc.project_id)) {
      return {
        kind: 'collision',
        reason: 'orphan_metadata',
        message: 'Tìm thấy metadata dự án mồ côi cho project_id này nhưng thiếu dữ liệu gốc. Hãy chọn "Nhập thành dự án mới (remap ID)".',
      }
    }
    return { kind: 'free' }
  }
  const stored = readStoredProject(raw, doc.project_id)
  if (!stored) {
    return {
      kind: 'collision',
      reason: 'unreadable_target',
      message: 'Dữ liệu dự án hiện có cùng project_id không đọc được. Từ chối ghi đè; hãy chọn "Nhập thành dự án mới (remap ID)".',
    }
  }
  if (!loadRegistry().some((m) => m.id === doc.project_id)) {
    return {
      kind: 'collision',
      reason: 'unregistered_target',
      message: 'Đã tồn tại dữ liệu nháp/chưa hoàn tất metadata cho project_id này từ một tác vụ khác. Không thể kế thừa quyền ghi; hãy chọn "Nhập thành dự án mới (remap ID)".',
    }
  }
  const comparison = options.normalizedV3RevisionZero && stored.document_revision === 0 && doc.document_revision === 1
    ? { ...doc, document_revision: 0 } : doc
  if (sameCanonicalProject(nativeComparisonView(comparison), nativeComparisonView(stored), options.ignoreUpdatedAt)) {
    return { kind: 'equivalent', raw, doc: stored }
  }
  return {
    kind: 'collision',
    reason: 'different_content',
    message: `Đã tồn tại dự án "${stored.name}" có cùng project_id nhưng khác nội dung. Không thể ghi đè; hãy chọn "Nhập thành dự án mới (remap ID)".`,
  }
}

export function projectRaw(id: string): string | null {
  return localStorage.getItem(STORAGE_KEYS.project(id))
}

export async function withStorageWrite<T>(write: () => T | Promise<T>): Promise<T> {
  if (typeof navigator === 'undefined' || !navigator.locks) throw new Error('Môi trường không hỗ trợ khóa ghi an toàn. Hãy dùng localhost/HTTPS và trình duyệt hỗ trợ Web Locks; nội dung vẫn có thể Xuất.')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5000)
  try {
    // ponytail: one origin-wide lock also protects registry read/modify/write.
    return await navigator.locks.request('omm.storage.write', { signal: controller.signal }, async () => {
      clearTimeout(timer)
      return await write()
    })
  } catch (e) {
    if (controller.signal.aborted) throw new Error('Hết thời gian chờ khóa ghi (5 giây). Hãy thử lại.')
    throw e
  } finally { clearTimeout(timer) }
}

function prepareProjectMetadata(doc: ProjectDocV3, activate: boolean, opened: boolean, checkLegacyBackup = false) {
  assertRegistryTarget(doc.project_id, doc)
  const expected = metaFromDoc(doc, loadRegistry().find(m => m.id === doc.project_id), opened, checkLegacyBackup)
  if (activate && expected.storageEpoch === undefined) expected.storageEpoch = uuid()
  return expected
}

function verifyMetadataWrite(expected: ReturnType<typeof metaFromDoc>, keepPosition = false) {
  upsertMeta(expected, keepPosition)
  if (JSON.stringify(rawRegistryEntry(expected.id)) !== JSON.stringify(expected)) throw new Error('Xác thực danh sách dự án thất bại')
}

function writeLastProject(id: string) {
  const settings = { ...loadSettings(), lastProjectId: id }
  saveSettings(settings)
  if (JSON.stringify(loadSettings()) !== JSON.stringify(settings)) throw new Error('Xác thực dự án mở gần nhất thất bại')
}

export function writeAndVerifyMetadata(doc: ProjectDocV3, activate: boolean, setStage: (s: string) => void, opened = activate) {
  setStage('cập nhật danh sách dự án')
  verifyMetadataWrite(prepareProjectMetadata(doc, activate, opened))
  if (activate) {
    setStage('lưu dự án mở gần nhất')
    writeLastProject(doc.project_id)
  }
}

export interface NativeOpenProof {
  raw: string
  previousMeta?: string
  expectedMeta: ReturnType<typeof metaFromDoc>
  registryVerified: boolean
}

export type NativeOpenResult =
  | { kind: 'saved'; doc: ProjectDocV3; raw: string }
  | { kind: 'conflict'; message: string; dropVerified?: boolean }
  | { kind: 'error'; message: string; proof?: NativeOpenProof }

function matchesNativeMetadata(current: unknown, expected: unknown): boolean {
  if (!current || !expected) return current === expected
  const identity = (value: unknown) => Object.entries(value as Record<string, unknown>)
    .filter(([key]) => key !== 'recentHidden' && key !== 'lastOpened').sort(([a], [b]) => a.localeCompare(b))
  return JSON.stringify(identity(current)) === JSON.stringify(identity(expected))
}

/** The activation callback runs synchronously inside the same write lock. */
export async function commitNativeOpen(
  doc: ProjectDocV3,
  options: NativeComparisonOptions & { proof?: NativeOpenProof; beforeOpen?: () => Promise<void>; onOpen?: (doc: ProjectDocV3, raw: string) => void } = {},
): Promise<NativeOpenResult> {
  let proof = options.proof
  let stage = 'lấy khóa ghi'
  try {
    assertValidImportedProject(doc, { validationSource: options.validationSource })
    return await withStorageWrite(async () => {
      if (options.beforeOpen) await options.beforeOpen()
      const pendingMeta = loadRegistry().find(meta => meta.id === doc.project_id && meta.pendingNativeOpen)
      if (pendingMeta?.pendingNativeOpen) {
        const pending = pendingMeta.pendingNativeOpen
        const resumedDoc = pending.ignoreUpdatedAt && options.ignoreUpdatedAt
          ? { ...doc, updated_at: pendingMeta.updatedAt } : doc
        const pendingRaw = JSON.stringify(resumedDoc)
        if (pending.candidateDigest !== sha256HexSync(pendingRaw) || pending.rawDigest !== sha256HexSync(pendingRaw)
          || pending.normalizedV3RevisionZero !== options.normalizedV3RevisionZero
          || pending.ignoreUpdatedAt !== options.ignoreUpdatedAt
          || proof && proof.expectedMeta.storageEpoch !== pendingMeta.storageEpoch
          || trashList().some(item => item.id === doc.project_id || item.restoreId === doc.project_id)) {
          return { kind: 'conflict', message: 'Tệp hoặc thế hệ khác với lần nhập đang dở.' }
        }
        const current = projectRaw(doc.project_id)
        if (current !== null && sha256HexSync(current) !== pending.rawDigest) return { kind: 'conflict', message: 'Dữ liệu của lần nhập đã thay đổi.' }
        if (current === null) {
          const result = saveProjectAtomic(resumedDoc)
          if (!result.ok) throw new Error(result.error)
        }
        const { pendingNativeOpen: _pending, ...expectedMeta } = pendingMeta
        proof = { raw: pendingRaw, previousMeta: JSON.stringify(pendingMeta), expectedMeta, registryVerified: false }
      }
      let stored: ProjectDocV3
      let expectedRegistryPresent = false
      let latestRecents: Pick<ReturnType<typeof metaFromDoc>, 'lastOpened' | 'recentHidden'> | undefined
      if (proof) {
        stage = 'xác minh lại bản đã ghi'
        const current = projectRaw(doc.project_id)
        const meta = rawRegistryEntry(doc.project_id)
        const previous = proof.previousMeta === undefined ? undefined : JSON.parse(proof.previousMeta)
        expectedRegistryPresent = matchesNativeMetadata(meta, proof.expectedMeta)
        const matchesRegistry = expectedRegistryPresent || !proof.registryVerified && matchesNativeMetadata(meta, previous)
        const target = readStoredProject(current, doc.project_id)
        if (!matchesRegistry || current !== proof.raw || !target
          || trashList().some(item => item.id === doc.project_id || item.restoreId === doc.project_id)) {
          return { kind: 'conflict', dropVerified: true, message: 'Dự án đã thay đổi hoặc đổi thế hệ trước khi hoàn tất metadata.' }
        }
        stored = target
        if (!expectedRegistryPresent && meta && previous) {
          const recent = meta as ReturnType<typeof metaFromDoc>
          if (recent.recentHidden !== previous.recentHidden || recent.lastOpened !== previous.lastOpened) {
            latestRecents = { lastOpened: recent.lastOpened, recentHidden: recent.recentHidden }
          }
        }
      } else {
        stage = 'kiểm tra xung đột project_id'
        const check = inspectNativeImportId(doc, options)
        if (check.kind === 'collision') return { kind: 'conflict', message: check.message }
        stored = check.kind === 'equivalent' ? check.doc : doc
        const raw = check.kind === 'equivalent' ? check.raw : JSON.stringify(doc)
        const previousMeta = JSON.stringify(rawRegistryEntry(doc.project_id))
        const expectedMeta = prepareProjectMetadata(stored, true, true, check.kind === 'free')
        if (check.kind === 'free' && expectedMeta.ignoreLegacyAuxiliary) {
          stage = 'ghi và xác thực dấu nhập'
          verifyMetadataWrite({ ...expectedMeta, pendingNativeOpen: { rawDigest: sha256HexSync(raw), candidateDigest: sha256HexSync(JSON.stringify(doc)),
            ...(options.normalizedV3RevisionZero ? { normalizedV3RevisionZero: true } : {}),
            ...(options.ignoreUpdatedAt !== undefined ? { ignoreUpdatedAt: options.ignoreUpdatedAt } : {}) } })
          proof = { raw, previousMeta: JSON.stringify(rawRegistryEntry(doc.project_id)), expectedMeta, registryVerified: false }
        }
        if (check.kind === 'free') {
          stage = 'ghi và xác thực dự án'
          const result = saveProjectAtomic(doc)
          if (!result.ok) throw new Error(result.error)
          if (projectRaw(doc.project_id) !== raw) throw new Error('Dữ liệu đọc lại không khớp bản ứng viên')
        }
        proof ??= { raw, previousMeta, expectedMeta, registryVerified: false }
      }
      stage = 'cập nhật danh sách dự án'
      if (!proof.registryVerified) {
        if (!expectedRegistryPresent) {
          const { recentHidden: _hidden, ...expected } = proof.expectedMeta
          if (latestRecents) {
            verifyMetadataWrite({ ...expected, lastOpened: latestRecents.lastOpened,
              ...(latestRecents.recentHidden ? { recentHidden: true } : {}) }, true)
          } else verifyMetadataWrite(proof.expectedMeta)
        }
        proof = { ...proof, registryVerified: true }
      }
      stage = 'lưu dự án mở gần nhất'
      writeLastProject(doc.project_id)
      const { raw } = proof
      options.onOpen?.(stored, raw)
      return { kind: 'saved', doc: stored, raw }
    })
  } catch (e) {
    return { kind: 'error', message: `Không thể ${stage}: ${e instanceof Error ? e.message : String(e)}`, proof }
  }
}

/** Caller retains writtenRaw even when a subsequent metadata write fails. */
type PersistOptions = {
  auxiliaryProtection?: import('./projects').TransferRecoveryProtection
  legacyDepths?: ReadonlyMap<string, number>
  activate?: boolean
  opened?: boolean
  backupCount?: number
  identity?: { storageEpoch?: string }
  afterSave?: () => void
  beforeSave?: () => void
}

export async function persistProject(doc: ProjectDocV3, expected: string | null, options: PersistOptions & { beforeLockedSave?: () => Promise<void> } = {}): Promise<WriteResult> {
  try {
    return await withStorageWrite(async () => {
      if (options.beforeLockedSave) await options.beforeLockedSave()
      return persistProjectLocked(doc, expected, options)
    })
  } catch (e) {
    return { kind: 'error', message: `Không thể lấy khóa ghi: ${e instanceof Error ? e.message : String(e)}` }
  }
}

/** Called inside the shared write lock when storage and another record must change together. */
export function persistProjectLocked(doc: ProjectDocV3, expected: string | null, options: PersistOptions = {}): WriteResult {
  let writtenRaw: string | undefined
  let stage = 'kiểm tra bản nền'
  try {
    options.beforeSave?.()
    const raw = JSON.stringify(doc)
    const current = projectRaw(doc.project_id)
    const stored = readStoredProject(current, doc.project_id)
    assertRegistryTarget(doc.project_id, stored ?? doc)
    const currentEpoch = loadRegistry().find(item => item.id === doc.project_id)?.storageEpoch
    if (loadRegistry().find(meta => meta.id === doc.project_id)?.pendingNativeOpen || isTrashRestorePending(doc.project_id, currentEpoch, options.auxiliaryProtection)
      || (options.identity && currentEpoch !== options.identity.storageEpoch) || (current !== expected && current !== raw)) return { kind: 'conflict' as const, message: 'Dự án đã bị thay đổi hoặc xóa ở tab khác. Hãy Tải lại hoặc Lưu thành.' }
    if (raw !== current) {
      stage = 'kiểm tra cấu trúc dự án'
      assertUniqueTopicIds(doc.topics)
      if (stored) assertDepthChange(topicDepths(stored.topics, stored.central_topic_id), doc, options.legacyDepths)
      else topicDepths(doc.topics, doc.central_topic_id)
      stage = 'xác thực và dọn dấu khôi phục'
      retireVerifiedRestore(doc.project_id, current, options.auxiliaryProtection)
      stage = 'ghi và xác thực dự án'
      const result = saveProjectAtomic(doc)
      if (!result.ok) {
        if (options.backupCount !== undefined) pushBackup(doc, options.backupCount, currentEpoch, options.auxiliaryProtection)
        throw new Error(result.error)
      }
    }
    writtenRaw = raw
    writeAndVerifyMetadata(doc, !!options.activate, (s) => { stage = s }, options.opened)
    options.afterSave?.()
    if (raw !== current && options.backupCount !== undefined) {
      const savedEpoch = currentEpoch ?? loadRegistry().find(item => item.id === doc.project_id)?.storageEpoch
      pushBackup(doc, options.backupCount, savedEpoch, options.auxiliaryProtection)
    }
    return { kind: 'saved' as const, raw }
  } catch (e) {
    return { kind: 'error', message: `Không thể ${stage}: ${e instanceof Error ? e.message : String(e)}`, writtenRaw }
  }
}
