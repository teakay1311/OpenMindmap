import { sha256Hex, sha256HexSync } from '../storage/sha256'
import { withStorageWrite } from '../storage/persistence'
import { LIMITS, parseProjectJSON, type ProjectDocV3 } from '../core/types'
import { inspectTrashRestore, isValidTrashItem, matchesTrashSource, normalizeSettings, validCamera, parseGenerationAuxiliaryKey, parsePurgeRetention, retentionAuxiliaryKey, parseRegistry, parseTrash, readStoredProject, STORAGE_KEYS, type TrashItem, type TransferRecoveryProtection } from '../storage/projects'

export { sha256Hex } from '../storage/sha256'

export const WORKSPACE_TRANSFER_MAX_BYTES = LIMITS.jsonBytes * 2

export const WORKSPACE_TRANSFER_FORMAT = 'openmindmap-workspace-transfer' as const
export const WORKSPACE_TRANSFER_VERSION = 1 as const
export const EXPECTED_LOCAL_ORIGIN = 'http://127.0.0.1:41735'

export interface WorkspaceTransferEntry {
  key: string
  value: string
  sha256: string
  bytes: number
}

export interface WorkspaceTransferSummary {
  projects: number
  backups: number
  journals: number
  sessions: number
  trashCount: number
  totalEntries: number
  totalBytes: number
}

export interface WorkspaceTransferPackage {
  format: typeof WORKSPACE_TRANSFER_FORMAT
  version: typeof WORKSPACE_TRANSFER_VERSION
  origin: string
  createdAt: string
  sourceMode: 'browser-readonly'
  cleanShutdown: string | null
  summary: WorkspaceTransferSummary
  digestSha256: string
  entries: WorkspaceTransferEntry[]
}

export interface TransferRollback {
  keys: string[]
  removeCleanShutdown: boolean
  reason: string
  removals?: Record<string, RollbackRemoval>
  protectionRaw?: string
}

type RollbackRemoval = 'intent' | 'retained' | 'absent'

type TransferKeyIntent = { transferId: string; key: string; sha256: string }

export interface TransferJournalState {
  version: number
  transferId: string
  packageSha256: string
  status: 'in_progress' | 'completed' | 'rolled_back'
  startedAt: string
  updatedAt: string
  completedKeys: string[]
  keyDigests: Record<string, string>
  totalKeys: number
  lastError?: string | null
  rollbackPending?: TransferRollback
  finalFlagOwned?: boolean
  pendingKey?: TransferKeyIntent
  blockedKey?: string
}

export interface StorageLike {
  readonly length: number
  key(index: number): string | null
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

const EXACT_KEYS = new Set([
  'omm.registry.v3',
  'omm.settings.v3',
  'omm.trash.v3',
  'omm.cleanShutdown',
  STORAGE_KEYS.purgeRetention,
])

const KEY_PREFIXES = [
  'omm.project.',
  'omm.backup.',
  'omm.journal.',
  'omm.session.',
  'omm.aux.',
]

function belongsToWorkspace(key: string): boolean {
  return EXACT_KEYS.has(key) || KEY_PREFIXES.some(prefix => key.startsWith(prefix))
}

export function isTransferWorkspaceKey(key: string): boolean {
  if (EXACT_KEYS.has(key)) return true
  if (key.startsWith('omm.aux.')) return parseGenerationAuxiliaryKey(key) !== null
  return !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(key)
    && KEY_PREFIXES.some(prefix => key.startsWith(prefix) && !!key.slice(prefix.length).trim())
}

// UTF-8 byte order is Unicode scalar order for valid keys, independent of the active locale.
function compareTransferKeys(a: string, b: string): number {
  const aa = utf8Bytes(a), bb = utf8Bytes(b)
  for (let i = 0; i < Math.min(aa.length, bb.length); i++) {
    if (aa[i] !== bb[i]) return aa[i] - bb[i]
  }
  return aa.length - bb.length
}

function utf8Bytes(str: string): Uint8Array {
  return new TextEncoder().encode(str)
}

function summarizeEntries(entries: WorkspaceTransferEntry[]): WorkspaceTransferSummary {
  let projects = 0
  let backups = 0
  let journals = 0
  let sessions = 0
  let trashCount = 0
  let totalBytes = 0
  for (const e of entries) {
    totalBytes += e.bytes
    if (e.key.startsWith('omm.project.')) projects++
    else if (e.key.startsWith('omm.backup.') || parseGenerationAuxiliaryKey(e.key)?.kind === 'backup') backups++
    else if (e.key.startsWith('omm.journal.') || parseGenerationAuxiliaryKey(e.key)?.kind === 'journal') journals++
    else if (e.key.startsWith('omm.session.')) sessions++
    else if (e.key === 'omm.trash.v3') {
      try {
        const parsed = JSON.parse(e.value)
        if (Array.isArray(parsed)) trashCount = parsed.length
      } catch { /* ignore */ }
    }
  }
  return { projects, backups, journals, sessions, trashCount, totalEntries: entries.length, totalBytes }
}

export async function computePackageDigest(
  origin: string,
  cleanShutdown: string | null,
  entries: WorkspaceTransferEntry[]
): Promise<string> {
  const ordered = [...entries].sort((a, b) => compareTransferKeys(a.key, b.key))
  return digestEntries(origin, cleanShutdown, ordered)
}

function digestEntries(origin: string, cleanShutdown: string | null, ordered: WorkspaceTransferEntry[]) {
  const lines = [
    WORKSPACE_TRANSFER_FORMAT,
    String(WORKSPACE_TRANSFER_VERSION),
    origin,
    cleanShutdown ?? 'null',
    ...ordered.map((e) => `${e.key}\t${e.bytes}\t${e.sha256}`),
  ]
  return sha256Hex(lines.join('\n'))
}

async function withOptionalWriteLock<T>(fn: () => Promise<T>): Promise<T> {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    try {
      return await navigator.locks.request('omm.storage.write', { signal: controller.signal }, async () => {
        clearTimeout(timer)
        return await fn()
      })
    } finally {
      clearTimeout(timer)
    }
  }
  return await fn()
}

export async function exportWorkspaceReadonly(
  storage: StorageLike = window.localStorage,
  origin = typeof window !== 'undefined' ? window.location.origin : EXPECTED_LOCAL_ORIGIN,
  readProtection?: () => Promise<TransferRecoveryProtection>
): Promise<WorkspaceTransferPackage> {
  return withOptionalWriteLock(async () => {
    const protection = readProtection ? await readProtection() : undefined
    if (protection?.unavailable || protection?.legacyKeys?.some(key => storage.getItem(key) !== null)) {
      throw new Error('Chưa xác minh được bằng chứng bảo vệ của phiên chuyển dở.')
    }
    const keys: string[] = []
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i)
      if (k && k !== 'omm.cleanShutdown' && belongsToWorkspace(k)) {
        if (!isTransferWorkspaceKey(k)) throw new Error('Tên khóa dữ liệu không hợp lệ.')
        keys.push(k)
      }
    }
    let manifest: string | undefined
    if (protection?.raw) {
      const local = parsePurgeRetention(storage.getItem(STORAGE_KEYS.purgeRetention))
      for (const incoming of parsePurgeRetention(protection.raw)) {
        const same = local.find(row => row.id === incoming.id && row.deletionId === incoming.deletionId
          && row.createdAt === incoming.createdAt && row.storageEpoch === incoming.storageEpoch)
        if (!same) { local.push(incoming); continue }
        for (const kind of ['journal', 'backup'] as const) {
          if (retentionAuxiliaryKey(same, kind) !== retentionAuxiliaryKey(incoming, kind)) {
            throw new Error('Dấu bảo vệ của phiên chuyển không khớp khóa dữ liệu.')
          }
        }
        if (same.journal !== incoming.journal) {
          const raw = storage.getItem(retentionAuxiliaryKey(same, 'journal'))
          const hash = raw === null ? null : sha256HexSync(raw)
          same.journal = hash === same.journal || hash === incoming.journal ? hash : null
        }
        if (same.session !== incoming.session) {
          const raw = storage.getItem(STORAGE_KEYS.session(same.id))
          const hash = raw === null ? null : sha256HexSync(raw)
          same.session = hash === same.session || hash === incoming.session ? hash : null
        }
        same.backups = [...new Set([...same.backups, ...incoming.backups])]
      }
      const retained = local.filter(row => row.journal || row.session || row.backups.length)
      if (retained.length) {
        manifest = JSON.stringify(retained)
        if (!keys.includes(STORAGE_KEYS.purgeRetention)) keys.push(STORAGE_KEYS.purgeRetention)
      }
    }
    keys.sort(compareTransferKeys)
    const cleanShutdown = storage.getItem('omm.cleanShutdown')
    const entries: WorkspaceTransferEntry[] = []
    for (const key of keys) {
      const value = key === STORAGE_KEYS.purgeRetention && manifest !== undefined ? manifest : storage.getItem(key)
      if (value === null) continue
      entries.push({
        key,
        value,
        bytes: utf8Bytes(value).length,
        sha256: await sha256Hex(value),
      })
    }
    const summary = summarizeEntries(entries)
    const digestSha256 = await digestEntries(origin, cleanShutdown, entries)
    return {
      format: WORKSPACE_TRANSFER_FORMAT,
      version: WORKSPACE_TRANSFER_VERSION,
      origin,
      createdAt: new Date().toISOString(),
      sourceMode: 'browser-readonly',
      cleanShutdown,
      summary,
      digestSha256,
      entries,
    }
  })
}

export async function prepareWorkspaceExport(storage: StorageLike, origin: string, readProtection?: () => Promise<TransferRecoveryProtection>) {
  const pkg = await exportWorkspaceReadonly(storage, origin, readProtection)
  const index = pkg.entries.findIndex(entry => entry.key === STORAGE_KEYS.settings)
  let settingsChange: 'omitted' | 'normalized' | null = null
  if (index !== -1) {
    const entry = pkg.entries[index]
    let fields: unknown
    try { fields = JSON.parse(entry.value) } catch { /* Source remains untouched. */ }
    if (!isObject(fields)) {
      pkg.entries.splice(index, 1)
      settingsChange = 'omitted'
    } else {
      const normalized = normalizeSettings(fields)
      const updated = { ...fields }
      for (const field of Object.keys(normalized) as (keyof typeof normalized)[]) {
        if (Object.hasOwn(fields, field)) updated[field] = normalized[field]
      }
      if (Object.hasOwn(fields, 'sessionByProject')) {
        updated.sessionByProject = Object.fromEntries(Object.entries(normalized.sessionByProject).flatMap(([id, session]) => {
          if (!isObject(session)) return []
          if (session.camera === undefined || validCamera(session.camera)) return [[id, session]]
          const { camera: _invalid, ...rest } = session
          return [[id, rest]]
        }))
      }
      if (JSON.stringify(fields) !== JSON.stringify(updated)) {
        const value = JSON.stringify(updated)
        pkg.entries[index] = { ...entry, value, bytes: utf8Bytes(value).length, sha256: await sha256Hex(value) }
        settingsChange = 'normalized'
      }
    }
  }
  if (settingsChange) {
    pkg.summary = summarizeEntries(pkg.entries)
    pkg.digestSha256 = await computePackageDigest(pkg.origin, pkg.cleanShutdown, pkg.entries)
  }
  const checked = await validateTransferPackage(JSON.stringify(pkg, null, 2), origin)
  if (!checked.ok) throw new Error(checked.message)
  return { pkg: checked.pkg, settingsChange }
}

export function listExistingWorkspaceKeys(storage: StorageLike): string[] {
  const out: string[] = []
  for (let i = 0; i < storage.length; i++) {
    const k = storage.key(i)
    if (k && belongsToWorkspace(k)) out.push(k)
  }
  return out.sort(compareTransferKeys)
}

export type TransferErrorCode =
  | 'invalid_format'
  | 'unsupported_version'
  | 'origin_mismatch'
  | 'invalid_key'
  | 'digest_mismatch'
  | 'non_empty_target'
  | 'already_completed'
  | 'mismatch_in_progress'
  | 'resume_integrity_failed'
  | 'write_verify_failed'
  | 'rollback_pending'
  | 'interrupted'
  | 'cancelled'

export async function validateTransferPackage(
  rawText: string,
  expectedOrigin = EXPECTED_LOCAL_ORIGIN
): Promise<{ ok: true; pkg: WorkspaceTransferPackage } | { ok: false; code: TransferErrorCode; message: string; rollbackPackage?: WorkspaceTransferPackage }> {
  if (new Blob([rawText]).size > WORKSPACE_TRANSFER_MAX_BYTES) {
    return { ok: false, code: 'invalid_format', message: 'Gói chuyển dữ liệu vượt giới hạn dung lượng.' }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    return { ok: false, code: 'invalid_format', message: 'Tệp chuyển dữ liệu không phải JSON hợp lệ.' }
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, code: 'invalid_format', message: 'Cấu trúc gói chuyển dữ liệu không hợp lệ.' }
  }
  const obj = parsed as Partial<WorkspaceTransferPackage>
  if (obj.format !== WORKSPACE_TRANSFER_FORMAT) {
    return { ok: false, code: 'invalid_format', message: 'Tệp không đúng định dạng openmindmap-workspace-transfer.' }
  }
  if (obj.version !== WORKSPACE_TRANSFER_VERSION) {
    return { ok: false, code: 'unsupported_version', message: `Phiên bản gói không được hỗ trợ: ${String(obj.version)}.` }
  }
  if (obj.origin !== expectedOrigin) {
    return { ok: false, code: 'origin_mismatch', message: `Origin nguồn không khớp (${String(obj.origin)} !== ${expectedOrigin}).` }
  }
  if (!Array.isArray(obj.entries) || typeof obj.digestSha256 !== 'string') {
    return { ok: false, code: 'invalid_format', message: 'Thiếu entries hoặc digest SHA-256.' }
  }
  const seenKeys = new Set<string>()
  const projects = new Map<string, { doc: ProjectDocV3; raw: string }>()
  let registryRaw: string | null = null
  let trash: TrashItem[] = []
  for (const entry of obj.entries) {
    if (!entry || typeof entry.key !== 'string' || typeof entry.value !== 'string' || typeof entry.sha256 !== 'string' || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0) {
      return { ok: false, code: 'invalid_format', message: 'Mục dữ liệu trong gói không hợp lệ.' }
    }
    if (!isTransferWorkspaceKey(entry.key) || entry.key === 'omm.cleanShutdown' || seenKeys.has(entry.key.normalize('NFC'))) {
      return { ok: false, code: 'invalid_key', message: `Khóa không hợp lệ hoặc trùng lặp: ${entry.key}` }
    }
    seenKeys.add(entry.key.normalize('NFC'))
    const actualBytes = utf8Bytes(entry.value).length
    const actualHash = await sha256Hex(entry.value)
    if (actualBytes !== entry.bytes || actualHash !== entry.sha256) {
      return { ok: false, code: 'digest_mismatch', message: `Sai lệch chữ ký SHA-256 tại khóa ${entry.key}. Gói dữ liệu đã bị hỏng hoặc chỉnh sửa.` }
    }
  }
  const cleanShutdown = obj.cleanShutdown === undefined ? null : obj.cleanShutdown
  if (cleanShutdown !== null && cleanShutdown !== '1') {
    return { ok: false, code: 'invalid_format', message: 'Trường cleanShutdown không hợp lệ.' }
  }
  const expectedDigest = await computePackageDigest(obj.origin, cleanShutdown, obj.entries)
  if (expectedDigest !== obj.digestSha256
    && await digestEntries(obj.origin, cleanShutdown, obj.entries) !== obj.digestSha256
    && await digestEntries(obj.origin, cleanShutdown, [...obj.entries].sort((a, b) => a.key.localeCompare(b.key))) !== obj.digestSha256) {
    return { ok: false, code: 'digest_mismatch', message: 'Sai lệch chữ ký tổng thể SHA-256 của gói chuyển dữ liệu.' }
  }
  const { format, version, origin, createdAt, sourceMode, digestSha256, entries } = obj
  const pkg = { format, version, origin, createdAt, sourceMode, digestSha256, entries, cleanShutdown,
    summary: summarizeEntries(entries) } as WorkspaceTransferPackage
  try {
    for (const entry of obj.entries) {
      if (entry.key === STORAGE_KEYS.registry) registryRaw = entry.value
      if (entry.key === STORAGE_KEYS.trash) trash = parseTrash(entry.value)
      if (entry.key.startsWith('omm.project.')) {
        if (entry.bytes > LIMITS.jsonBytes) throw new Error('Dự án vượt giới hạn dung lượng.')
        const id = entry.key.slice('omm.project.'.length)
        parseProjectJSON(entry.value, { storedDepth: true, validationSource: 'stored-compatible' })
        const doc = readStoredProject(entry.value, id)
        if (!doc) throw new Error('ID hoặc cấu trúc dự án không khớp khóa lưu trữ.')
        projects.set(id, { doc, raw: entry.value })
      }
    }
    for (const item of trash) {
      const raw = JSON.stringify(item.doc)
      if (utf8Bytes(raw).length > LIMITS.jsonBytes || !readStoredProject(raw, item.id)) throw new Error('Dữ liệu trong Thùng rác không hợp lệ.')
      parseProjectJSON(raw, { storedDepth: true, validationSource: 'stored-compatible' })
    }
    const deletedDocs = new Map<string, TrashItem>()
    for (const item of trash) {
      if (deletedDocs.has(item.id)) throw new Error('ID mục Thùng rác bị trùng.')
      deletedDocs.set(item.id, item)
    }
    const registry = parseRegistry(registryRaw, id => projects.get(id)?.doc ?? deletedDocs.get(id)?.doc)
    const metadata = new Map(registry.map(meta => [meta.id, meta]))
    if (metadata.size !== registry.length) throw new Error('Danh sách dự án có ID trùng.')
    const values = new Map(pkg.entries.map(entry => [entry.key, entry.value]))
    const markers = new Set<string>()
    const invalidRestore = trash.some(item => {
      if (!isValidTrashItem(item)) return true
      if (!item.restoreId) return false
      if (markers.has(item.restoreId)) return true
      markers.add(item.restoreId)
      return inspectTrashRestore(item, projects.get(item.restoreId)?.raw ?? null, metadata.get(item.restoreId), key => values.get(key) ?? null) === 'invalid'
    })
    if (invalidRestore) {
      return { ok: false, code: 'invalid_format', message: 'Không xác minh được danh tính khôi phục trong gói.', rollbackPackage: pkg }
    }
    const invalid = registry.some(meta => {
      const live = projects.get(meta.id)
      if (meta.pendingNativeOpen) {
        return live !== undefined && sha256HexSync(live.raw) !== meta.pendingNativeOpen.rawDigest
      }
      if (markers.has(meta.id)) return false
      if (live) return meta.createdAt !== undefined && meta.createdAt !== live.doc.created_at
      const deleted = trash.filter(item => item.id === meta.id)
      return deleted.length !== 1 || deleted[0].restoreId !== undefined || deleted[0].restoreEpoch !== undefined
        || deleted[0].restorePrepared !== undefined || !matchesTrashSource(deleted[0], meta)
    })
    if (invalid) {
      throw new Error('Danh sách dự án không khớp dữ liệu trong gói.')
    }
    validateAuxiliaryEntries(entries, projects, deletedDocs, metadata)
    return { ok: true, pkg }
  } catch (error) {
    return { ok: false, code: 'invalid_format', message: error instanceof Error ? error.message : 'Dữ liệu trong gói không hợp lệ.', rollbackPackage: pkg }
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function validateAuxiliaryEntries(entries: WorkspaceTransferEntry[],
  projects: ReadonlyMap<string, { doc: ProjectDocV3 }>, deleted: ReadonlyMap<string, TrashItem>,
  metadata: ReadonlyMap<string, { storageEpoch?: string; ignoreLegacyAuxiliary?: true }>) {
  const invalid = (key: string): never => { throw new Error('Dữ liệu phụ không hợp lệ tại ' + key) }
  const retained = parsePurgeRetention(entries.find(entry => entry.key === STORAGE_KEYS.purgeRetention)?.value ?? null)
  const documents = (id: string, epoch?: string) => {
    if (!epoch) return projects.get(id)?.doc ?? deleted.get(id)?.doc
    if (metadata.get(id)?.storageEpoch === epoch) return projects.get(id)?.doc
    const trash = deleted.get(id)
    if (trash?.sourceStorageEpoch === epoch) return trash.doc
    if (trash?.restoreEpoch === epoch && trash.restoreId === id) return projects.get(id)?.doc
    return undefined
  }
  const identity = (id: string, epoch?: string) => JSON.stringify([id, epoch])

  const backups = new Map<string, ProjectDocV3[]>()
  // Backup bases can be referenced by journals. Read those before validating journals.
  for (const { key, value } of entries) {
    const scoped = parseGenerationAuxiliaryKey(key)
    if (!key.startsWith('omm.backup.') && scoped?.kind !== 'backup') continue
    const id = scoped?.id ?? key.slice('omm.backup.'.length)
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed)) throw new Error('Bản sao lưu không hợp lệ tại ' + key)
    const owner = documents(id, scoped?.epoch)
    const copies: ProjectDocV3[] = []
    for (const row of parsed) {
      if (!isObject(row) || typeof row.json !== 'string' || !Number.isSafeInteger(row.rev) || Number(row.rev) < 0) invalid(key)
      const raw = String(row.json)
      const backup = readStoredProject(raw, id)
      if (!backup || backup.document_revision !== row.rev) throw new Error('Danh tính bản sao lưu không hợp lệ tại ' + key)
      parseProjectJSON(raw, { storedDepth: true, validationSource: 'stored-compatible' })
      if (!scoped && metadata.get(id)?.ignoreLegacyAuxiliary) continue
      if (retained.some(mark => retentionAuxiliaryKey(mark, 'backup') === key && mark.backups.includes(sha256HexSync(raw)))) continue
      if (!owner || backup.created_at === owner.created_at) copies.push(backup)
      else if (scoped || deleted.get(id)?.doc.created_at !== backup.created_at) invalid(key)
    }
    backups.set(identity(id, scoped?.epoch), copies)
  }
  for (const { key, value } of entries) {
    const scoped = parseGenerationAuxiliaryKey(key)
    if (key === STORAGE_KEYS.settings) {
      const parsed: unknown = JSON.parse(value)
      if (!isObject(parsed)) throw new Error('Cài đặt trong gói không hợp lệ.')
      const normalized = normalizeSettings(parsed)
      for (const field of Object.keys(normalized) as (keyof typeof normalized)[]) {
        if (Object.hasOwn(parsed, field) && parsed[field] !== normalized[field]) invalid(key)
      }
      for (const session of Object.values(normalized.sessionByProject)) {
        if (!isObject(session) || session.camera !== undefined && !validCamera(session.camera)) invalid(key)
      }
    } else if (key.startsWith('omm.session.')) {
      const id = key.slice('omm.session.'.length)
      const session: unknown = JSON.parse(value)
      if (!isObject(session) || !validCamera(session.camera) || session.storageEpoch !== undefined
        && (typeof session.storageEpoch !== 'string' || !session.storageEpoch.trim())) invalid(key)
      if (retained.some(mark => mark.id === id && mark.session === sha256HexSync(value))) continue
      const meta = metadata.get(id)
      const epoch = meta?.storageEpoch ?? deleted.get(id)?.sourceStorageEpoch
      const sessionEpoch = isObject(session) ? session.storageEpoch : undefined
      if (typeof epoch === 'string' && typeof sessionEpoch === 'string' && epoch !== sessionEpoch
        && !meta?.ignoreLegacyAuxiliary && deleted.get(id)?.sourceStorageEpoch !== sessionEpoch) invalid(key)
    } else if (key.startsWith('omm.journal.') || scoped?.kind === 'journal') {
      const id = scoped?.id ?? key.slice('omm.journal.'.length)
      const rec: unknown = JSON.parse(value)
      if (!isObject(rec)) throw new Error('Bản nháp không hợp lệ tại ' + key)
      if (rec.project_id !== id || rec.journal_schema_version !== 1 || typeof rec.node_id !== 'string' || !rec.node_id.trim()
        || rec.field !== 'title' && rec.field !== 'notes' || !Number.isSafeInteger(rec.base_document_revision)
        || Number(rec.base_document_revision) < 0 || typeof rec.draft_text !== 'string' || typeof rec.timestamp !== 'string'
        || !Number.isFinite(Date.parse(rec.timestamp))
        || rec.base_field_value !== undefined && typeof rec.base_field_value !== 'string'
        || rec.editor_session_id !== undefined && typeof rec.editor_session_id !== 'string'
        || rec.project_created_at !== undefined && typeof rec.project_created_at !== 'string') invalid(key)
      if (!scoped && metadata.get(id)?.ignoreLegacyAuxiliary) continue
      if (retained.some(mark => retentionAuxiliaryKey(mark, 'journal') === key && mark.journal === sha256HexSync(value))) continue
      const owner = documents(id, scoped?.epoch)
      if (owner && rec.project_created_at !== undefined && rec.project_created_at !== owner.created_at) {
        if (scoped || deleted.get(id)?.doc.created_at !== rec.project_created_at) invalid(key)
        continue
      }
      const possible = [...(owner ? [owner] : []), ...backups.get(identity(id, scoped?.epoch)) ?? []]
      const bases = possible.filter(doc => doc.document_revision === rec.base_document_revision)
      if (bases.length && !bases.some(doc => doc.topics.some(topic => topic.id === rec.node_id
        && (rec.base_field_value === undefined || rec.base_field_value === (rec.field === 'title' ? topic.text : topic.notes ?? ''))))) invalid(key)
    }
  }
}

type JournalWriteResult = { ok: true } | { ok: false; error: string }

export interface TransferJournalHooks {
  getState: () => Promise<TransferJournalState | null>
  beginOrResume: (packageSha256: string, totalKeys: number, replaceLegacyId?: string) => Promise<JournalWriteResult>
  blockIntent: (transferId: string, key: string) => Promise<JournalWriteResult>
  prepareKey: (intent: TransferKeyIntent) => Promise<JournalWriteResult>
  markKey: (intent: TransferKeyIntent) => Promise<JournalWriteResult>
  prepareRollback: (transferId: string, pending: TransferRollback) => Promise<JournalWriteResult>
  recordRollbackKey: (transferId: string, key: string, phase: RollbackRemoval) => Promise<JournalWriteResult>
  prepareFinalFlag: (transferId: string) => Promise<JournalWriteResult>
  complete: (transferId: string) => Promise<JournalWriteResult>
  rollback: (transferId: string, reason: string) => Promise<JournalWriteResult>
}

function writePriority(key: string): number {
  if (key === STORAGE_KEYS.purgeRetention) return 0
  if (key.startsWith('omm.project.')) return 1
  const scoped = parseGenerationAuxiliaryKey(key)
  if (key.startsWith('omm.backup.') || scoped?.kind === 'backup') return 2
  if (key.startsWith('omm.journal.') || scoped?.kind === 'journal') return 3
  if (key.startsWith('omm.session.')) return 4
  if (key === 'omm.trash.v3') return 5
  if (key === 'omm.settings.v3') return 6
  if (key === 'omm.registry.v3') return 7
  return 8
}

/** Older runtimes used locale order within each write-priority group. */
const supportsRollbackJournal = (version?: number) => version === 2 || version === 3 || version === 4

function orderForResume(canonical: WorkspaceTransferEntry[], state: TransferJournalState | null): WorkspaceTransferEntry[] {
  if (!state || !supportsRollbackJournal(state.version) || state.status === 'rolled_back') return canonical
  const byKey = new Map(canonical.map(entry => [entry.key, entry]))
  const done = state.completedKeys.map(key => byKey.get(key))
  const pending = state.pendingKey && byKey.get(state.pendingKey.key)
  if (done.some((entry, i) => !entry || entry.sha256 !== state.keyDigests[state.completedKeys[i]])
    || state.pendingKey && (!pending || pending.sha256 !== state.pendingKey.sha256)) return canonical
  const prefix = [...done as WorkspaceTransferEntry[], ...(pending ? [pending] : [])]
  const used = new Set(prefix.map(entry => entry.key))
  if (used.size !== prefix.length) return canonical
  const order = [...prefix, ...canonical.filter(entry => !used.has(entry.key))]
  if (order.some((entry, i) => i > 0 && writePriority(entry.key) < writePriority(order[i - 1].key))) return canonical
  return order
}

export interface ImportTransferResult {
  ok: boolean
  code?: TransferErrorCode
  message: string
  writtenKeys: number
  resumedFromKeys: number
  rolledBackKeys?: number
  verifiedComplete?: boolean
}

export async function importWorkspaceTransactional(
  input: WorkspaceTransferPackage | { rollbackPackage: WorkspaceTransferPackage; expectedOrigin: string },
  storage: StorageLike,
  journal: TransferJournalHooks,
  options: {
    expectedOrigin?: string
    onProgress?: (done: number, total: number, currentKey: string) => void
    shouldAbortBeforeKey?: (key: string, writtenInRun: number) => 'interrupt' | 'cancel' | false
  } = {}
): Promise<ImportTransferResult> {
  const failure = (code: TransferErrorCode, message: string): ImportTransferResult =>
    ({ ok: false, code, message, writtenKeys: 0, resumedFromKeys: 0 })
  const messageOf = (error: unknown) => error instanceof Error ? error.message : String(error)
  try {
    const rollbackOnly = 'rollbackPackage' in input
    let pkg: WorkspaceTransferPackage
    if (rollbackOnly) {
      const check = await validateTransferPackage(JSON.stringify(input.rollbackPackage), input.expectedOrigin)
      if (check.ok || !check.rollbackPackage) return failure('invalid_format', 'Gói không khớp điều kiện hoàn tác phiên chuyển.')
      pkg = check.rollbackPackage
    } else {
      const check = await validateTransferPackage(JSON.stringify(input), options.expectedOrigin ?? EXPECTED_LOCAL_ORIGIN)
      if (!check.ok) return failure(check.code, check.message)
      pkg = check.pkg
    }
    return await withStorageWrite(async () => {
      const cleanKey = 'omm.cleanShutdown'
      const canonical = [...pkg.entries].sort((a, b) => writePriority(a.key) - writePriority(b.key) || compareTransferKeys(a.key, b.key))
      let state = await journal.getState()
      const ordered = orderForResume(canonical, state?.packageSha256 === pkg.digestSha256 ? state : null)
      const matchesPackage = (state: TransferJournalState) =>
        state.packageSha256 === pkg.digestSha256 && state.totalKeys === ordered.length
      const matchesPrefix = (state: TransferJournalState) =>
        Object.keys(state.keyDigests).length === state.completedKeys.length
        && state.completedKeys.every((key, index) => {
          const entry = ordered[index]
          return key === entry?.key && state.keyDigests[key] === entry.sha256
        })
      const completeContents = () => ordered.every(entry => storage.getItem(entry.key) === entry.value)
        && storage.getItem(cleanKey) === pkg.cleanShutdown
        && listExistingWorkspaceKeys(storage).length === ordered.length + Number(pkg.cleanShutdown !== null)

      if (rollbackOnly && (!state || !supportsRollbackJournal(state.version) || state.status !== 'in_progress' || !matchesPackage(state))) {
        return failure('resume_integrity_failed', 'Gói không khớp phiên chuyển đang dở để hoàn tác.')
      }
      if (state?.status === 'completed') {
        const verifiedComplete = matchesPackage(state) && matchesPrefix(state)
          && !state.blockedKey && !state.pendingKey && !state.rollbackPending && state.completedKeys.length === ordered.length && completeContents()
        return { ...failure('already_completed', verifiedComplete
          ? 'Gói này đã chuyển xong và dữ liệu được xác minh.'
          : 'Đã có phiên chuyển hoàn tất. Dữ liệu hiện tại không khớp gói này.'), verifiedComplete }
      }
      if (state?.status === 'in_progress' && !matchesPackage(state)) {
        return failure('mismatch_in_progress', 'Đang có tiến trình chuyển dữ liệu cho gói khác.')
      }
      if (state?.status === 'in_progress' && state.version === 1
        && (state.completedKeys.length || Object.keys(state.keyDigests).length
          || state.rollbackPending || state.finalFlagOwned || state.pendingKey || state.blockedKey || listExistingWorkspaceKeys(storage).length)) {
        return failure('resume_integrity_failed', 'Journal cũ không đủ thông tin để xác minh quyền ghi. Dữ liệu được giữ nguyên.')
      }
      if (!state || state.status === 'rolled_back' || state.version === 1) {
        if (listExistingWorkspaceKeys(storage).length) {
          return failure('non_empty_target', 'Ứng dụng đích đã có dữ liệu. Từ chối ghi đè.')
        }
        const previousId = state?.transferId
        await journal.beginOrResume(pkg.digestSha256, ordered.length, state?.status === 'in_progress' ? previousId : undefined)
          .catch(() => undefined)
        state = await journal.getState()
        if (!state || state.transferId === previousId || state.completedKeys.length || state.pendingKey
          || state.rollbackPending || state.finalFlagOwned || state.blockedKey) {
          return failure('interrupted', 'Chưa xác nhận được journal mới. Hãy thử lại với cùng gói.')
        }
      }
      if (!supportsRollbackJournal(state.version) || state.status !== 'in_progress' || !matchesPackage(state) || !matchesPrefix(state)) {
        return failure('resume_integrity_failed', 'Journal không khớp với tiến trình chuyển.')
      }
      if (state.blockedKey) return failure('non_empty_target', 'Phát hiện dữ liệu có sẵn tại ' + state.blockedKey + '. Dữ liệu được giữ nguyên.')
      const transferId = state.transferId
      const readState = async () => {
        const latest = await journal.getState()
        if (!latest || !supportsRollbackJournal(latest.version) || latest.transferId !== transferId || !matchesPackage(latest) || !matchesPrefix(latest)) {
          throw new Error('Không xác minh được journal của phiên chuyển.')
        }
        return latest
      }
      const matchesIntent = (intent: TransferKeyIntent | undefined, entry: WorkspaceTransferEntry | undefined) =>
        !!intent && !!entry && intent.transferId === transferId && intent.key === entry.key && intent.sha256 === entry.sha256
      const ownedKeys = (current: TransferJournalState) => [
        ...current.completedKeys, ...(current.pendingKey ? [current.pendingKey.key] : []),
      ]
      const flagOwned = (current: TransferJournalState) => current.finalFlagOwned === true
        && pkg.cleanShutdown !== null && current.completedKeys.length === ordered.length && !current.pendingKey

      // A forward intent alone cannot establish who wrote a value after a restart.
      const verifiedWrites = new Set<string>()
      const finishRollback = async (current: TransferJournalState, pending: TransferRollback): Promise<ImportTransferResult> => {
        try {
          const keys = ownedKeys(current)
          const removeCleanShutdown = flagOwned(current)
          if (pending.keys.length !== keys.length || pending.keys.some((key, index) => key !== keys[index])
            || pending.removeCleanShutdown !== removeCleanShutdown) throw new Error('Phạm vi hoàn tác không khớp journal.')
          const entries = ordered.slice(0, keys.length).reverse()
          const protection = entries.find(entry => entry.key === STORAGE_KEYS.purgeRetention)
          const scope = new Set(removeCleanShutdown ? [...keys, cleanKey] : keys)
          const matchesRollback = (observed: TransferJournalState) => {
            const rollback = observed.rollbackPending
            return observed.status === 'in_progress' && observed.version === 4 && !observed.blockedKey
              && rollback?.reason === pending.reason && rollback.keys.length === keys.length
              && rollback.keys.every((key, index) => key === keys[index])
              && rollback.removeCleanShutdown === removeCleanShutdown && rollback.protectionRaw === protection?.value
              && rollback.removals !== undefined && Object.entries(rollback.removals).every(([key, phase]) =>
                scope.has(key) && (phase === 'intent' || phase === 'retained' || phase === 'absent'))
          }
          if (current.version !== 4) {
            await journal.prepareRollback(transferId, { keys, removeCleanShutdown, reason: pending.reason, protectionRaw: protection?.value })
              .catch(() => undefined)
            current = await readState()
          }
          if (!matchesRollback(current)) throw new Error('Chưa xác nhận được bằng chứng hoàn tác.')
          const record = async (key: string, phase: RollbackRemoval) => {
            await journal.recordRollbackKey(transferId, key, phase).catch(() => undefined)
            current = await readState()
            if (!matchesRollback(current) || current.rollbackPending?.removals?.[key] !== phase) {
              throw new Error('Chưa xác nhận được trạng thái hoàn tác tại ' + key)
            }
          }
          const retained: string[] = []
          const marks = parsePurgeRetention(protection?.value ?? null)
          const stillProtected = () => marks.some(mark =>
            mark.journal !== null && storage.getItem(retentionAuxiliaryKey(mark, 'journal')) !== null
            || mark.session !== null && storage.getItem(STORAGE_KEYS.session(mark.id)) !== null
            || mark.backups.length > 0 && storage.getItem(retentionAuxiliaryKey(mark, 'backup')) !== null)
          const removeOwned = async (key: string, expected: string | null) => {
            const phase = current.rollbackPending?.removals?.[key]
            // Persist the first inspection before observing ownership or absence.
            if (!phase) await record(key, 'intent')
            const value = storage.getItem(key)
            if (value === null) {
              if (phase !== 'absent') await record(key, 'absent')
              return
            }
            const ownsWrite = Object.hasOwn(current.keyDigests, key) || verifiedWrites.has(key)
            if (phase || value !== expected || !ownsWrite || key === protection?.key && stillProtected()) {
              if (!phase) await record(key, 'retained')
              retained.push(key)
              return
            }
            storage.removeItem(key)
            if (storage.getItem(key) !== null) throw new Error('Không xác thực được hoàn tác ' + key)
            await record(key, 'absent')
          }
          for (const entry of entries) if (entry !== protection) await removeOwned(entry.key, entry.value)
          if (removeCleanShutdown) await removeOwned(cleanKey, pkg.cleanShutdown)
          if (retained.length) return failure('rollback_pending', 'Đã giữ các khóa chưa xác minh được quyền sở hữu: ' + retained.join(', '))
          if (protection) {
            if (stillProtected()) return failure('rollback_pending', 'Dữ liệu phụ vẫn còn. Bằng chứng bảo vệ được giữ lại.')
            await removeOwned(protection.key, protection.value)
          }
          if (retained.length || stillProtected() || [...scope].some(key => storage.getItem(key) !== null
            || current.rollbackPending?.removals?.[key] !== 'absent')) {
            return failure('rollback_pending', 'Dữ liệu xuất hiện lại hoặc chưa được xác nhận đã dọn.')
          }
          await journal.rollback(transferId, pending.reason).catch(() => undefined)
          const latest = await readState()
          if (latest.status !== 'rolled_back' || latest.rollbackPending) throw new Error('Chưa xác nhận được journal đã hoàn tác.')
          const cancelled = pending.reason === 'user_cancelled'
          return { ...failure(cancelled ? 'cancelled' : 'write_verify_failed',
            cancelled ? 'Đã hủy chuyển dữ liệu và hoàn tác sạch các khóa đã ghi.'
              : 'Đã hoàn tác chuyển dữ liệu (' + pending.reason + '). Hãy thử lại với cùng gói.'),
            rolledBackKeys: entries.length }
        } catch (error) {
          return failure('rollback_pending', 'Chưa hoàn tác xong: ' + messageOf(error) + ' Hãy tiếp tục với cùng gói.')
        }
      }
      const validActiveState = (current: TransferJournalState) => current.status === 'in_progress' && !current.blockedKey
        && (!current.pendingKey || matchesIntent(current.pendingKey, ordered[current.completedKeys.length]))
        && (!current.finalFlagOwned || flagOwned(current))
      const requestRollback = async (reason: string): Promise<ImportTransferResult> => {
        try {
          const latest = await readState()
          if (!validActiveState(latest)) throw new Error('Journal không ở trạng thái có thể hoàn tác.')
          const keys = ownedKeys(latest)
          const protection = ordered.slice(0, keys.length).find(entry => entry.key === STORAGE_KEYS.purgeRetention)
          const pending = { keys, removeCleanShutdown: flagOwned(latest), reason, protectionRaw: protection?.value }
          await journal.prepareRollback(transferId, pending).catch(() => undefined)
          const prepared = await readState()
          if (!validActiveState(prepared) || prepared.rollbackPending?.reason !== reason) {
            throw new Error('Chưa xác nhận được ý định hoàn tác trong journal.')
          }
          return await finishRollback(prepared, prepared.rollbackPending)
        } catch (error) {
          return failure('rollback_pending', reason + '. Chưa hoàn tác: ' + messageOf(error) + ' Hãy tiếp tục với cùng gói.')
        }
      }

      if (!validActiveState(state)) return failure('resume_integrity_failed', 'Ý định ghi trong journal không hợp lệ.')
      if (state.rollbackPending) return finishRollback(state, state.rollbackPending)
      if (state.version !== 2) return failure('resume_integrity_failed', 'Thiếu bằng chứng hoàn tác của phiên chuyển.')
      if (rollbackOnly) return requestRollback('user_cancelled')
      const owned = new Set(ownedKeys(state))
      for (const entry of ordered.slice(0, state.completedKeys.length)) {
        if (storage.getItem(entry.key) !== entry.value) {
          return failure('resume_integrity_failed', 'Dữ liệu đã ghi bị thay đổi hoặc thiếu tại ' + entry.key)
        }
      }
      const pendingEntry = state.pendingKey ? ordered[state.completedKeys.length] : undefined
      if (listExistingWorkspaceKeys(storage).some(key => key !== cleanKey && !owned.has(key))
        || (pendingEntry && storage.getItem(pendingEntry.key) !== null && storage.getItem(pendingEntry.key) !== pendingEntry.value)) {
        return failure('non_empty_target', 'Phát hiện dữ liệu ngoài phiên chuyển hoặc đã thay đổi.')
      }
      const initialFlag = storage.getItem(cleanKey)
      if (initialFlag !== null && (!flagOwned(state) || initialFlag !== pkg.cleanShutdown)) {
        return failure('non_empty_target', 'Cờ phiên không thuộc tiến trình chuyển.')
      }

      async function blockUnexpectedWrite(key: string) {
        await journal.blockIntent(transferId, key).catch(() => undefined)
        const blocked = await readState()
        if (blocked.blockedKey !== key) throw new Error('Chưa làm rõ được nguồn dữ liệu tại ' + key)
        return failure('non_empty_target', 'Dữ liệu có sẵn được giữ nguyên tại ' + key)
      }

      const resumedFromKeys = state.completedKeys.length + Number(!!pendingEntry && storage.getItem(pendingEntry.key) !== null)
      let writtenInRun = 0
      for (const [index, entry] of ordered.entries()) {
        if (index < state.completedKeys.length) continue
        const abort = options.shouldAbortBeforeKey?.(entry.key, writtenInRun)
        if (abort === 'interrupt') {
          return { ...failure('interrupted', 'Phiên chuyển dữ liệu tạm dừng trước khóa ' + entry.key), writtenKeys: writtenInRun, resumedFromKeys }
        }
        if (abort === 'cancel') return requestRollback('user_cancelled')

        const intent = { transferId, key: entry.key, sha256: entry.sha256 }
        if (!state.pendingKey) {
          if (storage.getItem(entry.key) !== null) {
            return failure('non_empty_target', 'Dữ liệu đã xuất hiện tại ' + entry.key)
          }
          await journal.prepareKey(intent).catch(() => undefined)
          state = await readState()
          if (!validActiveState(state) || state.rollbackPending || state.completedKeys.length !== index
            || !matchesIntent(state.pendingKey, entry)) {
            return failure('interrupted', 'Chưa xác nhận được ý định ghi. Hãy thử lại với cùng gói.')
          }
          if (storage.getItem(entry.key) !== null) return blockUnexpectedWrite(entry.key)
        }
        const current = storage.getItem(entry.key)
        if (current !== null && current !== entry.value) {
          return failure('non_empty_target', 'Dữ liệu đã thay đổi tại ' + entry.key)
        }
        try {
          if (current === null) {
            storage.setItem(entry.key, entry.value)
            if (storage.getItem(entry.key) === entry.value) verifiedWrites.add(entry.key)
            writtenInRun++
          }
          const readBack = storage.getItem(entry.key)
          if (readBack !== entry.value || (await sha256Hex(readBack)) !== entry.sha256) {
            throw new Error('Xác minh đọc lại thất bại tại ' + entry.key)
          }
        } catch (error) { return requestRollback(messageOf(error)) }

        await journal.markKey(intent).catch(() => undefined)
        state = await readState()
        if (!validActiveState(state) || state.rollbackPending || state.pendingKey || state.completedKeys.length !== index + 1) {
          return failure('interrupted', 'Chưa xác nhận được khóa đã ghi. Hãy thử lại với cùng gói.')
        }
        options.onProgress?.(index + 1, ordered.length, entry.key)
      }

      if (pkg.cleanShutdown !== null && storage.getItem(cleanKey) === null) {
        if (!flagOwned(state)) {
          await journal.prepareFinalFlag(transferId).catch(() => undefined)
          state = await readState()
          if (!validActiveState(state) || state.rollbackPending || !flagOwned(state)) {
            return failure('interrupted', 'Chưa xác nhận được ý định ghi cờ phiên.')
          }
          if (storage.getItem(cleanKey) !== null) return blockUnexpectedWrite(cleanKey)
        }
        try {
          storage.setItem(cleanKey, pkg.cleanShutdown)
          if (storage.getItem(cleanKey) !== pkg.cleanShutdown) throw new Error('Không xác minh được việc ghi cờ phiên.')
          verifiedWrites.add(cleanKey)
        } catch (error) { return requestRollback(messageOf(error)) }
      }
      if (!completeContents()) return failure('resume_integrity_failed', 'Dữ liệu đích đã thay đổi trước khi hoàn tất.')
      await journal.complete(transferId).catch(() => undefined)
      state = await readState()
      if (state.status === 'completed' && completeContents()) {
        return { ok: true, message: 'Đã chuyển và xác minh ' + ordered.length + ' khóa dữ liệu sang OpenMindmap macOS.',
          writtenKeys: writtenInRun, resumedFromKeys }
      }
      return failure('interrupted', 'Chưa xác nhận được việc hoàn tất chuyển dữ liệu. Hãy thử lại với cùng gói.')
    })
  } catch (error) {
    return failure('resume_integrity_failed', 'Chưa xác nhận được việc chuyển dữ liệu: ' + messageOf(error))
  }
}
