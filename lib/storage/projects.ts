/* ============================================================
 * OpenMindmap — lib/storage/projects.ts
 * LOCK-09: Auto Save thật, atomic/revision-aware, backup/recovery,
 * conflict detection; `Đã lưu` chỉ khi ghi được xác thực.
 * DraftJournal tách khỏi Document (17.3).
 * Lưu trữ: localStorage (bản web của "app-data"); multi-tab qua
 * storage event = external conflict.
 * ============================================================ */
import { assertProjectReferences, assertUniqueTopicIds, topicDepths, LAYOUT_DEFAULTS, ProjectDocV3, uuid, validProjectTimestamp } from '../core/types'
import { sha256HexSync } from './sha256'

const K = {
  registry: 'omm.registry.v3',
  settings: 'omm.settings.v3',
  project: (id: string) => `omm.project.${id}`,
  backup: (id: string) => `omm.backup.${id}`,
  journal: (id: string) => `omm.journal.${id}`,
  trash: 'omm.trash.v3',
  purgeRetention: 'omm.purge-retained.v1',
  cleanShutdown: 'omm.cleanShutdown',
  session: (id: string) => `omm.session.${id}`,
}

type AuxiliaryKind = 'backup' | 'journal'

export function generationAuxiliaryKey(kind: AuxiliaryKind, id: string, epoch: string) {
  return `omm.aux.${kind}.${encodeURIComponent(JSON.stringify([id, epoch]))}`
}

export function parseGenerationAuxiliaryKey(key: string) {
  const match = /^omm\.aux\.(backup|journal)\.(.+)$/.exec(key)
  if (!match) return null
  try {
    const ids: unknown = JSON.parse(decodeURIComponent(match[2]))
    if (!Array.isArray(ids) || ids.length !== 2 || !ids.every(id => typeof id === 'string' && !!id.trim())) return null
    const [id, epoch] = ids as [string, string]
    const kind = match[1] as AuxiliaryKind
    return generationAuxiliaryKey(kind, id, epoch) === key ? { kind, id, epoch } : null
  } catch { return null }
}

export function auxiliaryKey(kind: AuxiliaryKind, id: string, epoch?: string) {
  const scoped = epoch ? generationAuxiliaryKey(kind, id, epoch) : undefined
  return scoped && localStorage.getItem(scoped) !== null ? scoped : K[kind](id)
}

export interface ProjectMeta {
  id: string
  name: string
  createdAt: string
  updatedAt: string
  revision: number
  lastOpened: string
  nodeCount: number
  recentHidden?: boolean
  storageEpoch?: string
  ignoreLegacyAuxiliary?: true
  pendingNativeOpen?: { rawDigest: string; candidateDigest: string; normalizedV3RevisionZero?: true; ignoreUpdatedAt?: boolean }
}

export interface DraftJournalRecord {
  journal_schema_version: 1
  editor_session_id?: string
  project_created_at?: string
  project_id: string
  node_id: string
  field: 'title' | 'notes'
  base_document_revision: number
  base_field_value?: string
  draft_text: string
  timestamp: string
}

function safeParse<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback
  try { return JSON.parse(raw) as T } catch { return fallback }
}

/* ---------- Registry ---------- */
function registryRows(raw: string | null): unknown[] {
  if (raw === null) return []
  const list = safeParse<unknown>(raw, null)
  if (!Array.isArray(list)) throw new Error('Danh sách dự án không hợp lệ.')
  return list
}
function registryId(row: unknown): string | undefined {
  return isRecord(row) && typeof row.id === 'string' && row.id.trim() ? row.id : undefined
}
function validRegistryRow(row: unknown): row is ProjectMeta {
  return isRecord(row) && !!registryId(row)
    && typeof row.name === 'string' && row.name.length > 0
    && ['createdAt', 'updatedAt', 'lastOpened'].every(key => validProjectTimestamp(row[key]))
    && (row.storageEpoch === undefined || typeof row.storageEpoch === 'string' && !!row.storageEpoch.trim())
    && ['revision', 'nodeCount'].every(key => typeof row[key] === 'number' && Number.isSafeInteger(row[key]) && row[key] >= 0)
    && (row.recentHidden === undefined || typeof row.recentHidden === 'boolean')
    && (row.ignoreLegacyAuxiliary === undefined || row.ignoreLegacyAuxiliary === true)
    && (row.pendingNativeOpen === undefined || isRecord(row.pendingNativeOpen)
      && row.ignoreLegacyAuxiliary === true && typeof row.storageEpoch === 'string'
      && isDigest(row.pendingNativeOpen.rawDigest) && isDigest(row.pendingNativeOpen.candidateDigest)
      && (row.pendingNativeOpen.normalizedV3RevisionZero === undefined || row.pendingNativeOpen.normalizedV3RevisionZero === true)
      && (row.pendingNativeOpen.ignoreUpdatedAt === undefined || typeof row.pendingNativeOpen.ignoreUpdatedAt === 'boolean'))
}
function repairRegistryRow(row: unknown, doc: ProjectDocV3 | null | undefined): ProjectMeta | undefined {
  const id = registryId(row)
  if (isRecord(row) && row.pendingNativeOpen !== undefined) return undefined
  if (!id || !doc || doc.project_id !== id || !isRecord(row)
    || (row.createdAt !== undefined && row.createdAt !== doc.created_at)
    || (row.storageEpoch !== undefined && (typeof row.storageEpoch !== 'string' || !row.storageEpoch.trim()))) return undefined
  return { id, name: doc.name, createdAt: doc.created_at, updatedAt: doc.updated_at,
    revision: doc.document_revision, nodeCount: doc.topics.length,
    lastOpened: validProjectTimestamp(row.lastOpened) ? row.lastOpened : doc.updated_at,
    ...(row.recentHidden === true ? { recentHidden: true } : {}),
    ...(typeof row.storageEpoch === 'string' ? { storageEpoch: row.storageEpoch } : {}),
    ...(row.ignoreLegacyAuxiliary === true ? { ignoreLegacyAuxiliary: true } : {}) }
}

export function parseRegistry(raw: string | null, resolveProject?: (id: string) => ProjectDocV3 | undefined): ProjectMeta[] {
  return registryRows(raw).map(row => {
    if (validRegistryRow(row)) return row
    const id = registryId(row)
    const repaired = id && resolveProject ? repairRegistryRow(row, resolveProject(id)) : undefined
    if (!repaired) throw new Error('Danh sách dự án không hợp lệ.')
    return repaired
  })
}
export function registryContainsId(id: string): boolean {
  return registryRows(localStorage.getItem(K.registry)).some(row => registryId(row) === id)
}
function uniqueRegistryRow(rows: unknown[], id: string): Record<string, unknown> | undefined {
  const matches = rows.filter(row => registryId(row) === id)
  const row = matches[0]
  if (matches.length > 1 || isRecord(row) && row.storageEpoch !== undefined && typeof row.storageEpoch !== 'string') {
    throw new Error('Không xác minh được danh tính dự án trong danh sách.')
  }
  return isRecord(row) ? row : undefined
}
export function assertRegistryTarget(id: string, current?: ProjectDocV3 | null): void {
  const row = uniqueRegistryRow(registryRows(localStorage.getItem(K.registry)), id)
  if (current && typeof row?.createdAt === 'string' && row.createdAt !== current.created_at) {
    throw new Error('Ngày tạo dự án không khớp danh tính lưu trữ.')
  }
}
export function rawRegistryEntry(id: string): unknown {
  return uniqueRegistryRow(registryRows(localStorage.getItem(K.registry)), id)
}
export function loadRegistry(onUnreadable: (id?: string) => void = () => {}, verifyStoredIdentity = false): ProjectMeta[] {
  let rows: unknown[]
  try { rows = registryRows(localStorage.getItem(K.registry)) }
  catch { onUnreadable(); return [] }
  const counts = new Map<string, number>()
  for (const row of rows) {
    const id = registryId(row)
    if (id) counts.set(id, (counts.get(id) ?? 0) + 1)
  }
  const result: ProjectMeta[] = []
  for (const row of rows) {
    const id = registryId(row)
    if (!id || counts.get(id) !== 1 || !isRecord(row)) { onUnreadable(id ?? K.registry); continue }
    if (validRegistryRow(row)) {
      if (verifyStoredIdentity && typeof row.createdAt === 'string') {
        const stored = safeParse<Pick<ProjectDocV3, 'project_id' | 'created_at'> | null>(localStorage.getItem(K.project(id)), null)
        if (stored?.project_id === id && typeof stored.created_at === 'string' && stored.created_at !== row.createdAt) {
          onUnreadable(id)
          continue
        }
      }
      result.push(row)
      continue
    }
    onUnreadable(id)
    const repaired = repairRegistryRow(row, loadProject(id))
    if (repaired) result.push(repaired)
  }
  return result
}
function saveRegistry(list: unknown[]) {
  const expected = JSON.stringify(list)
  localStorage.setItem(K.registry, expected)
  if (localStorage.getItem(K.registry) !== expected) throw new Error('Xác thực danh sách dự án thất bại')
}
export function upsertMeta(meta: ProjectMeta, keepPosition = false) {
  const rows = registryRows(localStorage.getItem(K.registry))
  const previous = uniqueRegistryRow(rows, meta.id)
  saveRegistry(keepPosition && previous ? rows.map(row => row === previous ? meta : row)
    : [meta, ...rows.filter(row => row !== previous)])
}
export function removeMeta(id: string) {
  const rows = registryRows(localStorage.getItem(K.registry))
  const previous = uniqueRegistryRow(rows, id)
  saveRegistry(rows.filter(row => row !== previous))
}
export function recentProjects(registry: ProjectMeta[], deleted?: TrashItem[]): ProjectMeta[] {
  return visibleRegistry(registry, deleted).filter(meta => !meta.recentHidden)
}
export function visibleRegistry(registry: ProjectMeta[], deleted?: TrashItem[]): ProjectMeta[] {
  if (typeof localStorage === 'undefined') return [...registry]
  try {
    const trash = deleted ?? trashList()
    return registry.filter(meta => !meta.pendingNativeOpen && (!trash.some(item => matchesTrashSource(item, meta)) || projectExists(meta.id)))
  } catch { return registry.filter(meta => !meta.pendingNativeOpen) }
}

export function metaFromDoc(doc: ProjectDocV3, prev?: ProjectMeta, opened = true, checkLegacyBackup = false): ProjectMeta {
  return {
    id: doc.project_id,
    name: doc.name,
    createdAt: prev?.createdAt ?? doc.created_at,
    updatedAt: doc.updated_at,
    revision: doc.document_revision,
    lastOpened: !opened && prev?.recentHidden ? prev.lastOpened : new Date().toISOString(),
    nodeCount: doc.topics.length,
    ...(!opened && prev?.recentHidden ? { recentHidden: true } : {}),
    ...(prev ? (prev.storageEpoch ? { storageEpoch: prev.storageEpoch } : {}) : { storageEpoch: uuid() }),
    ...(prev?.ignoreLegacyAuxiliary || !prev && typeof localStorage !== 'undefined'
      && (localStorage.getItem(K.journal(doc.project_id)) !== null || localStorage.getItem(K.session(doc.project_id)) !== null
        || checkLegacyBackup && localStorage.getItem(K.backup(doc.project_id)) !== null)
      ? { ignoreLegacyAuxiliary: true } : {}),
  }
}

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key]
      if (v !== undefined) out[key] = canonicalizeValue(v)
    }
    return out
  }
  return value
}

export function sameCanonicalProject(a: ProjectDocV3, b: ProjectDocV3, ignoreUpdatedAt = false): boolean {
  const norm = (d: ProjectDocV3) => {
    const copy: Record<string, unknown> = { ...d, version_note: d.version_note ?? null }
    if (ignoreUpdatedAt) delete copy.updated_at
    return JSON.stringify(canonicalizeValue(copy))
  }
  return norm(a) === norm(b)
}

/* ---------- Trash (Delete to Trash — PR05) ---------- */
type RestoreAuxiliaryProof = {
  source: string
  target: string
  digest: string | null
  phase: 'copying' | 'copied' | 'removing' | 'done' | 'kept' | 'retained'
}

export interface TrashItem {
  id: string
  name: string
  deletedAt: string
  doc: ProjectDocV3
  deletionId?: string
  sourceStorageEpoch?: string | null
  ignoreLegacyAuxiliary?: true
  restoreId?: string
  restoreEpoch?: string
  restorePrepared?: true
  purgeProof?: TrashPurgeProof
  purgePending?: PurgeField | null
  scopedAuxiliary?: AuxiliaryKind[]
  restoreAuxiliary?: Partial<Record<AuxiliaryKind, RestoreAuxiliaryProof>>
}
export function matchesTrashSource(item: TrashItem, meta: ProjectMeta): boolean {
  const doc = item.doc
  return Array.isArray(doc.topics) && (item.sourceStorageEpoch === undefined || item.sourceStorageEpoch === (meta.storageEpoch ?? null))
    && meta.id === doc.project_id && meta.name === doc.name && meta.createdAt === doc.created_at
    && meta.updatedAt === doc.updated_at && meta.revision === doc.document_revision && meta.nodeCount === doc.topics.length
}
export function isSameTrashItem(current: TrashItem | undefined, expected: TrashItem): current is TrashItem {
  return !!current && current.id === expected.id && current.deletionId === expected.deletionId && current.deletedAt === expected.deletedAt
    && JSON.stringify(current.doc) === JSON.stringify(expected.doc)
}
export function parseTrash(raw: string | null): TrashItem[] {
  if (raw === null) return []
  const list = safeParse<unknown>(raw, null)
  if (!Array.isArray(list) || list.some(item => !isRecord(item) || typeof item.id !== 'string' || !item.id
    || typeof item.name !== 'string' || typeof item.deletedAt !== 'string'
    || !isRecord(item.doc) || item.doc.project_id !== item.id)) {
    throw new Error('Danh sách thùng rác không hợp lệ.')
  }
  return list as TrashItem[]
}
export function trashList(): TrashItem[] { return parseTrash(localStorage.getItem(K.trash)) }
export function isValidTrashItem(item: TrashItem): boolean {
  const doc = readStoredProject(JSON.stringify(item.doc), item.id)
  if (item.ignoreLegacyAuxiliary !== undefined && item.ignoreLegacyAuxiliary !== true) return false
  if (!doc || item.purgeProof !== undefined && !isTrashPurgeProof(item.purgeProof)) return false
  if (item.purgePending !== undefined && (!item.purgeProof || (item.purgePending !== null
    && (!purgeFields.includes(item.purgePending) || item.purgeProof[item.purgePending] === null)))) return false
  if (item.scopedAuxiliary !== undefined && (!Array.isArray(item.scopedAuxiliary)
    || !item.sourceStorageEpoch || new Set(item.scopedAuxiliary).size !== item.scopedAuxiliary.length
    || item.scopedAuxiliary.some(kind => kind !== 'journal' && kind !== 'backup'))) return false
  if (item.restoreAuxiliary !== undefined) {
    if (!isRecord(item.restoreAuxiliary) || !item.restorePrepared || item.restoreId !== item.id
      || !item.restoreEpoch || item.restoreEpoch === item.sourceStorageEpoch) return false
    for (const [kind, proof] of Object.entries(item.restoreAuxiliary)) {
      if ((kind !== 'backup' && kind !== 'journal')
        || !isRecord(proof) || proof.source !== trashAuxiliaryKey(item, kind)
        || proof.target !== generationAuxiliaryKey(kind, item.id, item.restoreEpoch)
        || !['copying', 'copied', 'removing', 'done', 'kept', 'retained'].includes(proof.phase)
        || !(isDigest(proof.digest) || proof.phase === 'done' && proof.digest === null)) return false
    }
  }
  try { assertProjectReferences(doc) } catch { return false }
  return (item.restoreId === undefined
    ? item.restoreEpoch === undefined && item.restorePrepared === undefined
    : typeof item.restoreId === 'string' && !!item.restoreId.trim()
      && (item.restoreEpoch === undefined || typeof item.restoreEpoch === 'string' && !!item.restoreEpoch.trim())
      && (item.restorePrepared === undefined || item.restorePrepared === true && item.restoreEpoch !== undefined))

}

export function trashCandidate(item: TrashItem, restoreId: string): ProjectDocV3 {
  const doc = { ...item.doc, project_id: restoreId }
  if (restoreId !== item.id) doc.name += ' (khôi phục)'
  return doc
}

export function inspectTrashRestore(item: TrashItem, raw: string | null, meta: ProjectMeta | undefined,
  read: (key: string) => string | null = key => localStorage.getItem(key), protection?: TransferRecoveryProtection): 'pending' | 'complete' | 'invalid' {
  if (!item.restoreId || !isValidTrashItem(item)) return 'invalid'
  const candidate = trashCandidate(item, item.restoreId)
  const checked = inspectRestoreAuxiliary(item, read)
  const auxiliary = checked === 'complete' && restoreProtectionPending(item, read, protection) ? 'pending' : checked
  if (auxiliary === 'invalid') return 'invalid'
  if (!item.restoreEpoch) {
    return meta && raw === JSON.stringify(candidate) && (meta.createdAt === undefined || meta.createdAt === candidate.created_at)
      ? auxiliary : 'invalid'
  }
  if (meta?.storageEpoch === item.restoreEpoch) {
    const live = readStoredProject(raw, item.restoreId)
    if (!item.restorePrepared || !live || live.created_at !== candidate.created_at
      || (meta.createdAt !== undefined && meta.createdAt !== live.created_at)) return 'invalid'
    try { assertProjectReferences(live) } catch { return 'invalid' }
    if (live.document_revision === candidate.document_revision && sameCanonicalProject(live, candidate)) return auxiliary
    return live.document_revision > candidate.document_revision && meta.createdAt === live.created_at
      && meta.revision === live.document_revision && meta.name === live.name && meta.updatedAt === live.updated_at
      && meta.nodeCount === live.topics.length ? auxiliary : 'invalid'
  }
  const oldRow = meta && item.restoreId === item.id && raw === null && !item.restorePrepared && matchesTrashSource(item, meta)
  return (!meta || oldRow) && (raw === null ? !item.restorePrepared : raw === JSON.stringify(candidate)) ? 'pending' : 'invalid'
}

export function isTrashRestorePending(id: string, storageEpoch?: string, protection?: TransferRecoveryProtection): boolean {
  const raw = localStorage.getItem(K.trash)
  if (!raw?.includes(JSON.stringify(id))) return false
  const candidates = parseTrash(raw).filter(item => item.restoreId === id)
  if (!candidates.length) return false
  if (candidates.length !== 1) return true
  const meta = loadRegistry().find(entry => entry.id === id && entry.storageEpoch === storageEpoch)
  return inspectTrashRestore(candidates[0], localStorage.getItem(K.project(id)), meta, undefined, protection) !== 'complete'
}

/** Called under the existing write lock before changing the bytes used as restore evidence. */
export function retireVerifiedRestore(id: string, raw: string | null, protection?: TransferRecoveryProtection): void {
  const trash = localStorage.getItem(K.trash)
  if (!trash?.includes(JSON.stringify(id))) return
  const items = parseTrash(trash)
  const matches = items.filter(item => item.restoreId === id)
  if (!matches.length) return
  const meta = loadRegistry().find(entry => entry.id === id)
  if (matches.length !== 1 || inspectTrashRestore(matches[0], raw, meta, undefined, protection) !== 'complete') {
    throw new Error('Không xác minh được lượt khôi phục.')
  }
  removeVerifiedTrashItem(matches[0], true, protection)
}

export function removeVerifiedTrashItem(item: TrashItem, restored = false, protection?: TransferRecoveryProtection): void {
  const list = trashList()
  const matches = list.filter(entry => entry.id === item.id)
  if (matches.length !== 1 || JSON.stringify(matches[0]) !== JSON.stringify(item)) {
    throw new Error('Mục trong thùng rác đã thay đổi.')
  }
  if (restored) {
    const live = item.restoreId ? localStorage.getItem(K.project(item.restoreId)) : null
    const meta = loadRegistry().find(row => row.id === item.restoreId)
    if (inspectTrashRestore(item, live, meta, undefined, protection) !== 'complete') throw new Error('Không xác minh được lượt khôi phục.')
    const previous = localStorage.getItem(K.purgeRetention)
    const retained = parsePurgeRetention(previous)
    const remaining = retained.filter(row => row.id !== item.id || row.deletionId !== deletionIdentity(item)
      || row.createdAt !== item.doc.created_at)
    if (remaining.length !== retained.length) writePurgeRetention(previous, remaining.length ? JSON.stringify(remaining) : null)
  }
  const next = JSON.stringify(list.filter(entry => entry !== matches[0]))
  localStorage.setItem(K.trash, next)
  if (localStorage.getItem(K.trash) !== next) throw new Error('Không xác thực được việc cập nhật thùng rác.')
}

const purgeFields = ['journal', 'session', 'backup', 'registry', 'settings'] as const
type PurgeField = typeof purgeFields[number]
type TrashPurgeProof = Record<PurgeField, string | null>

const isDigest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
export interface TransferRecoveryProtection {
  raw?: string
  legacyKeys?: readonly string[]
  unavailable?: boolean
}

function recoveryRetention(transfer?: TransferRecoveryProtection, localRaw = localStorage.getItem(K.purgeRetention)) {
  if (transfer?.unavailable) throw new Error('Chưa xác minh được bằng chứng bảo vệ Transfer.')
  return [...parsePurgeRetention(localRaw), ...parsePurgeRetention(transfer?.raw ?? null)]
}

const rawDigest = (raw: string | null) => raw === null ? null : sha256HexSync(raw)
const deletionIdentity = (item: TrashItem) => item.deletionId ?? `legacy:${item.deletedAt}`

function isTrashPurgeProof(value: unknown): value is TrashPurgeProof {
  return isRecord(value) && purgeFields.every(field => value[field] === null || isDigest(value[field]))
}

export interface PurgeRetention {
  id: string
  deletionId: string
  createdAt: string
  storageEpoch: string | null
  journal: string | null
  session: string | null
  backups: string[]
  journalKey?: string
  backupKey?: string
}

export function retentionAuxiliaryKey(row: PurgeRetention, kind: AuxiliaryKind) {
  return (kind === 'backup' ? row.backupKey : row.journalKey) ?? K[kind](row.id)
}

function validRetentionKey(key: unknown, kind: AuxiliaryKind, row: Record<string, unknown>) {
  if (key === undefined) return true
  if (typeof key !== 'string') return false
  const parsed = parseGenerationAuxiliaryKey(key)
  return parsed?.kind === kind && parsed.id === row.id && parsed.epoch === row.storageEpoch
}

export function parsePurgeRetention(raw: string | null): PurgeRetention[] {
  if (raw === null) return []
  const list = safeParse<unknown>(raw, null)
  if (!Array.isArray(list) || !list.length || list.some(row => !isRecord(row)
    || ![row.id, row.deletionId, row.createdAt].every(value => typeof value === 'string' && !!value.trim())
    || row.storageEpoch !== null && (typeof row.storageEpoch !== 'string' || !row.storageEpoch.trim())
    || !validRetentionKey(row.journalKey, 'journal', row) || !validRetentionKey(row.backupKey, 'backup', row)
    || row.journal !== null && !isDigest(row.journal) || row.session !== null && !isDigest(row.session)
    || !Array.isArray(row.backups) || !row.backups.every(isDigest) || new Set(row.backups).size !== row.backups.length
    || row.journal === null && row.session === null && !row.backups.length)) throw new Error('Không xác minh được dữ liệu giữ lại sau khi dọn Thùng rác.')
  const identity = list.map(row => JSON.stringify([row.id, row.deletionId, row.createdAt, row.storageEpoch]))
  if (new Set(identity).size !== identity.length) throw new Error('Dấu bảo vệ dữ liệu Thùng rác bị trùng.')
  return list
}

function backupDigests(raw: string | null): string[] {
  const list = safeParse<unknown>(raw, null)
  return Array.isArray(list) ? [...new Set(list.flatMap(row => isRecord(row) && typeof row.json === 'string'
    ? [sha256HexSync(row.json)] : []))] : []
}

function writePurgeRetention(previous: string | null, next: string | null) {
  if (previous === next) return
  if (localStorage.getItem(K.purgeRetention) !== previous) throw new Error('Dấu bảo vệ dữ liệu Thùng rác đã thay đổi.')
  if (next === null) localStorage.removeItem(K.purgeRetention)
  else localStorage.setItem(K.purgeRetention, next)
  if (localStorage.getItem(K.purgeRetention) !== next) throw new Error('Không xác minh được dấu bảo vệ dữ liệu Thùng rác.')
}

function protectTrashAuxiliaries(entries: ReadonlyMap<TrashItem, ReturnType<typeof inspectTrashCleanup>>) {
  const previous = localStorage.getItem(K.purgeRetention)
  const retained = parsePurgeRetention(previous).flatMap(row => {
    const journal = row.journal && row.journal === rawDigest(localStorage.getItem(retentionAuxiliaryKey(row, 'journal'))) ? row.journal : null
    const session = row.session && row.session === rawDigest(localStorage.getItem(K.session(row.id))) ? row.session : null
    const liveBackups = new Set(row.backups.length ? backupDigests(localStorage.getItem(retentionAuxiliaryKey(row, 'backup'))) : [])
    const backups = row.backups.filter(digest => liveBackups.has(digest))
    return journal || session || backups.length ? [{ ...row, journal, session, backups }] : []
  })
  for (const [item, owned] of entries) {
    const journal = rawDigest(owned.journal[1]), session = rawDigest(owned.session[1]), backups = backupDigests(owned.backup[1])
    if (!journal && !session && !backups.length) continue
    const storageEpoch = item.sourceStorageEpoch ?? owned.registry?.storageEpoch ?? null
    const deletionId = deletionIdentity(item)
    const createdAt = item.doc.created_at
    const index = retained.findIndex(row => row.id === item.id && row.deletionId === deletionId
      && row.createdAt === createdAt && row.storageEpoch === storageEpoch)
    const record = { id: item.id, deletionId, createdAt, storageEpoch, journal, session, backups,
      ...(owned.journal[0] === K.journal(item.id) ? {} : { journalKey: owned.journal[0] }),
      ...(owned.backup[0] === K.backup(item.id) ? {} : { backupKey: owned.backup[0] }),
    }
    if (index < 0) retained.push(record)
    else retained[index] = record
  }
  const next = retained.length ? JSON.stringify(retained) : null
  writePurgeRetention(previous, next)
  return { previous, next }
}

function trashAuxiliaryKey(item: TrashItem, kind: AuxiliaryKind) {
  return item.sourceStorageEpoch && item.scopedAuxiliary?.includes(kind)
    ? generationAuxiliaryKey(kind, item.id, item.sourceStorageEpoch) : K[kind](item.id)
}

function restoreAuxiliaryBelongs(item: TrashItem, kind: AuxiliaryKind, raw: string) {
  const data = safeParse<unknown>(raw, null)
  return kind === 'journal'
    ? isRecord(data) && data.project_id === item.id && data.project_created_at === item.doc.created_at
    : Array.isArray(data) && data.length > 0 && data.every(row => isRecord(row) && typeof row.json === 'string'
      && readStoredProject(row.json, item.id)?.created_at === item.doc.created_at)
}

function restoreProtectionPending(item: TrashItem, read: (key: string) => string | null, protection?: TransferRecoveryProtection): boolean {
  if (protection?.unavailable) return true
  try {
    const retained = recoveryRetention(protection, read(K.purgeRetention))
    return restoreAuxiliaryKinds(item).some(kind => {
      const proof = item.restoreAuxiliary?.[kind]
      if (!proof || proof.phase === 'kept') return false
      if (protection?.legacyKeys?.includes(proof.source) || protection?.legacyKeys?.includes(proof.target)) return true
      const source = read(proof.source), target = read(proof.target)
      const raw = source ?? (rawDigest(target) === proof.digest ? target : null)
      const digests = kind === 'backup' ? [...backupDigests(source), ...backupDigests(target)] : []
      return retained.some(row => {
        const key = retentionAuxiliaryKey(row, kind)
        if (key !== proof.source && key !== proof.target) return false
        return kind === 'journal' ? row.journal !== null && (row.journal === proof.digest
          || row.journal === rawDigest(source) || row.journal === rawDigest(target))
          : row.backups.some(digest => digests.includes(digest)) || raw === null && row.backups.length > 0
      })
    })
  } catch { return true }
}

function inspectRestoreAuxiliary(item: TrashItem, read: (key: string) => string | null): 'complete' | 'pending' | 'invalid' {
  if (item.restoreId !== item.id || !item.restoreEpoch) return 'complete'
  let pending = false
  for (const kind of restoreAuxiliaryKinds(item)) {
    const source = read(trashAuxiliaryKey(item, kind))
    const target = read(generationAuxiliaryKey(kind, item.id, item.restoreEpoch))
    const proof = item.restoreAuxiliary?.[kind]
    if (!proof) {
      if (item.restorePrepared && item.restoreAuxiliary === undefined) {
        // A legacy move has no evidence that a present source may be removed.
        if (source !== null || target !== null && !restoreAuxiliaryBelongs(item, kind, target)) return 'invalid'
      } else {
        if (target !== null) return 'invalid'
        pending = true
      }
      continue
    }
    const sourceDigest = rawDigest(source), targetDigest = rawDigest(target)
    switch (proof.phase) {
      case 'copying':
        if (targetDigest !== proof.digest && (sourceDigest !== proof.digest || target !== null)) return 'invalid'
        pending = true
        break
      case 'copied':
        if (targetDigest !== proof.digest) return 'invalid'
        pending = true
        break
      case 'removing':
        if (sourceDigest !== null || targetDigest !== proof.digest) return 'invalid'
        pending = true
        break
      case 'done':
        if (sourceDigest !== null || targetDigest !== proof.digest) return 'invalid'
        break
      case 'retained':
        if (target === null && sourceDigest === proof.digest) pending = true
        else if (targetDigest !== proof.digest) return 'invalid'
        break
      case 'kept':
        if (sourceDigest !== proof.digest || targetDigest !== null) return 'invalid'
        break
    }
  }
  return pending ? 'pending' : 'complete'
}

export function updateVerifiedTrashItem(item: TrashItem, update: TrashItem): TrashItem {
  const items = trashList()
  const current = items.find(other => isSameTrashItem(other, item))
  if (JSON.stringify(current) !== JSON.stringify(item)) throw new Error('Mục trong thùng rác đã thay đổi.')
  saveTrashList(items.map(other => other === current ? update : other))
  const saved = trashList().find(other => isSameTrashItem(other, update))
  if (JSON.stringify(saved) !== JSON.stringify(update)) throw new Error('Không xác thực được phiên khôi phục.')
  return update
}

/** Rebind verified scoped data while the workspace write lock is held. */
export function restoreScopedAuxiliary(item: TrashItem, protection?: TransferRecoveryProtection): TrashItem {
  const read = (key: string) => localStorage.getItem(key)
  if (restoreProtectionPending(item, read, protection)) throw new Error('Chưa xác minh được quyền sử dụng dữ liệu phụ khôi phục.')
  const status = inspectRestoreAuxiliary(item, read)
  if (status === 'invalid') throw new Error('Dữ liệu phụ khôi phục đã thay đổi. Các khóa được giữ nguyên.')
  if (status === 'complete' || !item.restoreEpoch) return item
  const epoch = item.restoreEpoch
  for (const kind of restoreAuxiliaryKinds(item)) {
    const source = trashAuxiliaryKey(item, kind)
    const target = generationAuxiliaryKey(kind, item.id, epoch)
    const raw = read(source)
    let proof = item.restoreAuxiliary?.[kind]
    const resuming = proof !== undefined
    const record = (next: RestoreAuxiliaryProof) => {
      item = updateVerifiedTrashItem(item, { ...item, restoreAuxiliary: { ...item.restoreAuxiliary, [kind]: next } })
      return next
    }
    if (!proof) {
      const phase = raw === null ? 'done'
        : isAuxiliaryProtected(kind, source, raw, protection) || !restoreAuxiliaryBelongs(item, kind, raw) ? 'kept' : 'copying'
      proof = record({ source, target, digest: rawDigest(raw), phase })
    }
    if (proof.phase === 'retained') {
      if (read(target) === null && raw !== null && rawDigest(raw) === proof.digest) localStorage.setItem(target, raw)
      if (rawDigest(read(target)) !== proof.digest) throw new Error('Không xác thực được bản sao giữ nguồn.')
      continue
    }
    if (proof.phase === 'done' || proof.phase === 'kept') continue
    if (raw === null) {
      if (read(source) !== null || rawDigest(read(target)) !== proof.digest) throw new Error('Dữ liệu phụ khôi phục đã thay đổi.')
      if (proof.phase !== 'removing') proof = record({ ...proof, phase: 'removing' })
      if (read(source) !== null || rawDigest(read(target)) !== proof.digest) throw new Error('Dữ liệu phụ khôi phục đã thay đổi.')
      record({ ...proof, phase: 'done' })
      continue
    }
    if (resuming || source === K[kind](item.id)) {
      if (rawDigest(read(target)) !== proof.digest) {
        if (rawDigest(raw) !== proof.digest || read(target) !== null) throw new Error('Không xác minh được bản sao dữ liệu phụ.')
        localStorage.setItem(target, raw)
      }
      if (rawDigest(read(target)) !== proof.digest) throw new Error('Không xác thực được bản sao dữ liệu phụ.')
      record({ ...proof, phase: 'retained' })
      continue
    }
    if (proof.phase === 'removing' || rawDigest(raw) !== proof.digest || isAuxiliaryProtected(kind, source, raw, protection)
      || !restoreAuxiliaryBelongs(item, kind, raw)) throw new Error('Không xác minh được nguồn dữ liệu phụ khôi phục.')
    if (proof.phase === 'copying') {
      if (read(target) === null) localStorage.setItem(target, raw)
      if (read(target) !== raw) throw new Error('Không xác thực được dữ liệu phụ khôi phục.')
      proof = record({ ...proof, phase: 'copied' })
    }
    if (read(target) !== raw || read(source) !== raw) throw new Error('Dữ liệu phụ khôi phục đã thay đổi.')
    proof = record({ ...proof, phase: 'removing' })
    removeVerifiedTrashKey([source, raw])
    record({ ...proof, phase: 'done' })
  }
  return item
}

/** Missing evidence keeps the key. An ownership conflict blocks the item. */
export function inspectTrashCleanup(item: TrashItem, protection?: TransferRecoveryProtection, localRetention?: string | null) {
  const { id, doc, sourceStorageEpoch } = item
  const row = rawRegistryEntry(id)
  if (row !== undefined && (!validRegistryRow(row) || !matchesTrashSource(item, row))) {
    throw new Error('Không xác minh được danh sách dự án của mục Thùng rác.')
  }
  const backupKey = trashAuxiliaryKey(item, 'backup'), journalKey = trashAuxiliaryKey(item, 'journal'), sessionKey = K.session(id)
  const backupRaw = localStorage.getItem(backupKey)
  const journalRaw = localStorage.getItem(journalKey)
  const sessionRaw = localStorage.getItem(sessionKey)
  const keep = new Set<PurgeField>()
  if (isAuxiliaryProtected('backup', backupKey, backupRaw, protection, localRetention)) keep.add('backup')
  if (isAuxiliaryProtected('journal', journalKey, journalRaw, protection, localRetention)) keep.add('journal')
  const backups = new Map<number, ProjectDocV3>()
  if (backupRaw !== null) {
    const list = safeParse<unknown>(backupRaw, null)
    if (!Array.isArray(list) || !list.length) keep.add('backup')
    for (const entry of Array.isArray(list) ? list : []) {
      const backup = isRecord(entry) && typeof entry.json === 'string' ? readStoredProject(entry.json, id) : null
      const foreignId = isRecord(entry) && typeof entry.json === 'string'
        ? safeParse<{ project_id?: string } | null>(entry.json, null)?.project_id : undefined
      const previous = backup && backups.get(backup.document_revision)
      if (typeof foreignId === 'string' && foreignId !== id || backup && (
        backup.created_at !== doc.created_at
        || backup.document_revision === doc.document_revision && !sameCanonicalProject(backup, doc)
        || previous && !sameCanonicalProject(backup, previous))) {
        throw new Error('Bản sao lưu thuộc phiên bản hoặc dự án khác.')
      }
      if (!backup || entry.rev !== backup.document_revision || !Number.isSafeInteger(backup.document_revision)
        || backup.document_revision < 0 || backup.document_revision > doc.document_revision) {
        keep.add('backup')
      } else backups.set(backup.document_revision, backup)
    }
  }
  if (journalRaw !== null) {
    const draft = safeParse<DraftJournalRecord | null>(journalRaw, null)
    if (typeof draft?.project_id === 'string' && draft.project_id !== id
      || typeof draft?.project_created_at === 'string' && draft.project_created_at !== doc.created_at) {
      throw new Error('Bản nháp thuộc dự án khác.')
    }
    const revision = draft?.base_document_revision
    const base = revision === doc.document_revision ? doc : revision === undefined ? undefined : backups.get(revision)
    const node = base?.topics.find(topic => topic.id === draft?.node_id)
    const value = draft?.field === 'title' ? node?.text : node?.notes ?? ''
    if (node && draft?.base_field_value !== undefined && draft.base_field_value !== value) {
      throw new Error('Bản nháp không khớp phiên bản dự án.')
    }
    if (!draft || draft.journal_schema_version !== 1 || draft.project_id !== id || !node
      || (draft.field !== 'title' && draft.field !== 'notes') || typeof draft.draft_text !== 'string' || typeof draft.timestamp !== 'string') {
      keep.add('journal')
    }
  }
  const epoch = typeof sourceStorageEpoch === 'string' ? sourceStorageEpoch : row?.storageEpoch
  const legacyEvidence = row !== undefined || backups.size > 0
  if (sessionRaw !== null) {
    const session = safeParse<SessionView | null>(sessionRaw, null)
    if (typeof session?.storageEpoch === 'string' && epoch !== undefined && session.storageEpoch !== epoch) {
      throw new Error('Vị trí canvas thuộc phiên bản dự án khác.')
    }
    if (!session || !validCamera(session.camera)
      || (session.storageEpoch === undefined ? !legacyEvidence : typeof session.storageEpoch !== 'string' || epoch === undefined)) {
      keep.add('session')
    }
  }
  const settingsRaw = localStorage.getItem(K.settings)
  const settings = safeParse<Record<string, unknown> | null>(settingsRaw, null)
  const malformedSettings = settingsRaw !== null && (!isRecord(settings)
    || (settings.sessionByProject !== undefined && !isRecord(settings.sessionByProject)))
  if (malformedSettings) keep.add('settings')
  const sessions = settings && isRecord(settings.sessionByProject) ? settings.sessionByProject : undefined
  const hasSession = !!sessions && Object.hasOwn(sessions, id)
  const isLastProject = settings?.lastProjectId === id
  const settingsIdentity = isLastProject || hasSession ? JSON.stringify({ isLastProject, session: sessions?.[id] }) : null
  let settingsAfter = settingsRaw
  if (settingsIdentity !== null && !legacyEvidence) keep.add('settings')
  if (settings && settingsIdentity !== null && !keep.has('settings')) {
    if (isLastProject) settings.lastProjectId = null
    if (sessions && hasSession) delete sessions[id]
    settingsAfter = JSON.stringify(settings)
  }
  return { journal: [journalKey, journalRaw] as const, session: [sessionKey, sessionRaw] as const,
    backup: [backupKey, backupRaw] as const, registry: row, settingsRaw, settingsAfter, settingsIdentity, malformedSettings, keep }
}

function cleanupProof(owned: ReturnType<typeof inspectTrashCleanup>): TrashPurgeProof {
  return { journal: rawDigest(owned.journal[1]), session: rawDigest(owned.session[1]), backup: rawDigest(owned.backup[1]),
    settings: rawDigest(owned.settingsIdentity), registry: rawDigest(owned.registry === undefined ? null : JSON.stringify(owned.registry)) }
}

function restoreAuxiliaryKinds(item: TrashItem): AuxiliaryKind[] {
  return (['journal', 'backup'] as const).filter(kind => item.scopedAuxiliary?.includes(kind) || item.restoreAuxiliary?.[kind])
}

/** Capture legacy journal bases before a scoped backup is moved. */
export function prepareRestoreAuxiliary(item: TrashItem, protection?: TransferRecoveryProtection): TrashItem {
  if (item.restoreId !== item.id || !item.restoreEpoch || item.restoreAuxiliary !== undefined) return item
  const proofs: NonNullable<TrashItem['restoreAuxiliary']> = {}
  if (!item.ignoreLegacyAuxiliary && !item.purgeProof) {
    try {
      const verified = inspectTrashCleanup(item, protection)
      for (const kind of ['journal', 'backup'] as const) {
        const source = K[kind](item.id)
        const raw = localStorage.getItem(source)
        if (raw === null || item.scopedAuxiliary?.includes(kind) || verified.keep.has(kind)) continue
        proofs[kind] = { source, target: generationAuxiliaryKey(kind, item.id, item.restoreEpoch),
          digest: rawDigest(raw), phase: 'copying' }
      }
    } catch { /* Unverified legacy bytes stay outside the restored generation. */ }
  }
  return updateVerifiedTrashItem(item, { ...item, restoreAuxiliary: proofs })
}

export function restoredProjectMetadata(item: TrashItem, doc: ProjectDocV3, epoch: string): ProjectMeta {
  const meta = { ...metaFromDoc(doc, undefined, true, true), storageEpoch: epoch }
  if (item.ignoreLegacyAuxiliary || Object.keys(item.restoreAuxiliary ?? {}).length) meta.ignoreLegacyAuxiliary = true
  return meta
}

function assertCleanupProof(item: TrashItem, current: TrashPurgeProof, malformedSettings: boolean) {
  if (item.purgeProof && (purgeFields.some(field => current[field] !== null
    && (item.purgePending === undefined || item.purgePending === field || current[field] !== item.purgeProof?.[field]))
    || malformedSettings && (item.purgePending === 'settings' || item.purgeProof.settings !== null))) {
    throw new Error('Dữ liệu dự án đã thay đổi từ lần xóa trước. Dữ liệu được giữ nguyên.')
  }
}

/** Called under the workspace write lock. Persist the evidence before removing any key. */
export function purgeVerifiedTrashItem(item: TrashItem, protection?: TransferRecoveryProtection): boolean {
  const owned = inspectTrashCleanup(item, protection)
  const proof = cleanupProof(owned)
  assertCleanupProof(item, proof, owned.malformedSettings)

  // A missing pending key proves only that the previous removal is complete.
  if (item.purgeProof && (item.purgePending !== null || JSON.stringify(item.purgeProof) !== JSON.stringify(proof))) {
    item = writeTrashPurgeProof(item, proof, null)
  }
  const remove = (field: PurgeField, run: () => void) => {
    if (proof[field] === null || owned.keep.has(field)) return
    item = writeTrashPurgeProof(item, proof, field)
    run()
    proof[field] = null
    item = writeTrashPurgeProof(item, proof, null)
  }
  remove('journal', () => removeVerifiedTrashKey(owned.journal))
  remove('session', () => removeVerifiedTrashKey(owned.session))
  remove('settings', () => removeVerifiedTrashSettings(owned))
  remove('backup', () => removeVerifiedTrashKey(owned.backup))
  remove('registry', () => {
    if (JSON.stringify(rawRegistryEntry(item.id)) !== JSON.stringify(owned.registry)) throw new Error('Danh sách dự án đã thay đổi.')
    removeMeta(item.id)
    if (registryContainsId(item.id)) throw new Error('Không dọn được mục trong danh sách dự án.')
  })
  const remaining = inspectTrashCleanup(item, protection)
  assertCleanupProof(item, cleanupProof(remaining), remaining.malformedSettings)
  protectTrashAuxiliaries(new Map([[item, remaining]]))
  removeVerifiedTrashItem(item)
  return owned.keep.size > 0
}

function writeTrashPurgeProof(item: TrashItem, proof: TrashPurgeProof, pending: PurgeField | null): TrashItem {
  const list = trashList()
  const entry = list.find(row => row.id === item.id)
  if (list.filter(row => row.id === item.id).length !== 1 || JSON.stringify(entry) !== JSON.stringify(item)) {
    throw new Error('Mục trong thùng rác đã thay đổi.')
  }
  const updated = { ...item, purgeProof: { ...proof }, purgePending: pending }
  const expected = JSON.stringify(list.map(row => row === entry ? updated : row))
  localStorage.setItem(K.trash, expected)
  if (localStorage.getItem(K.trash) !== expected) throw new Error('Không xác thực được bằng chứng dọn Thùng rác.')
  return updated
}

export function removeVerifiedTrashKey([key, expected]: readonly [string, string | null]): void {
  if (localStorage.getItem(key) !== expected) throw new Error('Dữ liệu phụ của dự án đã thay đổi.')
  if (expected === null) return
  localStorage.removeItem(key)
  if (localStorage.getItem(key) !== null) throw new Error('Không xác thực được việc dọn dữ liệu dự án.')
}

export function removeVerifiedTrashSettings(owned: Pick<ReturnType<typeof inspectTrashCleanup>, 'settingsRaw' | 'settingsAfter'>): void {
  if (owned.settingsAfter === null || owned.settingsAfter === owned.settingsRaw) return
  if (localStorage.getItem(K.settings) !== owned.settingsRaw) throw new Error('Cài đặt dự án đã thay đổi.')
  localStorage.setItem(K.settings, owned.settingsAfter)
  if (localStorage.getItem(K.settings) !== owned.settingsAfter) throw new Error('Không dọn được tham chiếu dự án trong cài đặt.')
}

export function pushTrash(doc: ProjectDocV3, retired: readonly TrashItem[] = [], sourceStorageEpoch?: string | null, onCleanupError?: (error: unknown) => void, protection?: TransferRecoveryProtection): TrashItem {
  const previous = localStorage.getItem(K.trash)
  const entries = parseTrash(previous)
  if (entries.some(entry => entry.id === doc.project_id && !isValidTrashItem(entry))) {
    throw new Error('Không xác minh được mục Thùng rác hiện có. Dữ liệu được giữ nguyên.')
  }
  const scopedAuxiliary = sourceStorageEpoch ? (['journal', 'backup'] as const).filter(kind =>
    auxiliaryKeyForWrite(kind, doc, sourceStorageEpoch, protection) !== K[kind](doc.project_id)) : []
  const sourceMeta = loadRegistry().find(meta => meta.id === doc.project_id && meta.storageEpoch === sourceStorageEpoch)
  const item: TrashItem = { ...(sourceMeta?.ignoreLegacyAuxiliary ? { ignoreLegacyAuxiliary: true as const } : {}), id: doc.project_id, name: doc.name, deletedAt: new Date().toISOString(), deletionId: uuid(), sourceStorageEpoch, doc,
    ...(scopedAuxiliary.length ? { scopedAuxiliary } : {}) }
  const list = [item, ...entries.filter(entry => entry.id !== doc.project_id && !retired.some(old => isSameTrashItem(entry, old)))]
  const cleanup = new Map<TrashItem, ReturnType<typeof inspectTrashCleanup>>()
  if (list.length > 50) {
    const registry = loadRegistry()
    for (let index = list.length - 1; list.length > 50 && index > 0; index--) {
      const entry = list[index]
      if (!isValidTrashItem(entry) || list.filter(item => item.id === entry.id).length !== 1
        || list.some(item => item !== entry && item.restoreId === entry.id)) continue
      if (entry.restoreId) {
        if (list.filter(item => item.restoreId === entry.restoreId).length !== 1
          || inspectTrashRestore(entry, localStorage.getItem(K.project(entry.restoreId)),
            registry.find(meta => meta.id === entry.restoreId), undefined, protection) !== 'complete') continue
        if (entry.id === entry.restoreId) {
          list.splice(index, 1)
          continue // Completed restore owns the live project and its auxiliary data.
        }
      }
      if (localStorage.getItem(K.project(entry.id)) !== null || registryContainsId(entry.id)) continue
      try {
        const owned = inspectTrashCleanup(entry, protection)
        if (entry.purgeProof) assertCleanupProof(entry, cleanupProof(owned), owned.malformedSettings)
        cleanup.set(entry, owned)
        list.splice(index, 1)
      } catch { /* Preserve entries whose auxiliary data cannot be verified. */ }
    }
    if (list.length > 50) throw new Error('Thùng rác đã đầy. Chưa có mục cũ đủ điều kiện để tự dọn.')
  }
  const retention = cleanup.size ? protectTrashAuxiliaries(cleanup) : undefined
  const expected = JSON.stringify(list)
  try {
    localStorage.setItem(K.trash, expected)
    if (localStorage.getItem(K.trash) !== expected) throw new Error('Không xác thực được danh sách thùng rác.')
  } catch (error) {
    // Keep the source document until the entire trash list, including restore markers, is verified.
    try {
      const current = localStorage.getItem(K.trash)
      if (current !== previous && current === expected) {
        if (previous === null) localStorage.removeItem(K.trash)
        else localStorage.setItem(K.trash, previous)
      }
      if (localStorage.getItem(K.trash) !== previous) throw new Error('Không xác thực được danh sách thùng rác trước đó.')
      if (retention) writePurgeRetention(retention.next, retention.previous)
    } catch { throw new Error('Không xác thực được danh sách thùng rác trước đó. Tài liệu gốc vẫn được giữ.') }
    throw error
  }
  for (const [entry, owned] of cleanup) {
    try {
      if (localStorage.getItem(K.project(entry.id)) !== null || registryContainsId(entry.id)) continue
      // The marker prepared for this eviction protects leftovers if cleanup fails.
      const current = inspectTrashCleanup(entry, protection, retention?.previous)
      if ([owned.journal, owned.session, owned.backup].some(([key, value]) => localStorage.getItem(key) !== value)
        || owned.settingsIdentity !== current.settingsIdentity || owned.malformedSettings !== current.malformedSettings) {
        throw new Error('Dữ liệu phụ đã thay đổi trong khi tự dọn. Các khóa hiện có được giữ lại.')
      }
      if (entry.purgeProof) assertCleanupProof(entry, cleanupProof(current), current.malformedSettings)
      for (const field of ['journal', 'session', 'backup'] as const) {
        if (!owned.keep.has(field) && !current.keep.has(field)) removeVerifiedTrashKey(owned[field])
      }
      removeVerifiedTrashSettings(current)
      if (owned.keep.size || current.keep.size) onCleanupError?.('Dữ liệu phụ chưa rõ quyền sở hữu được giữ lại.')
    } catch (error) { onCleanupError?.(error) }
  }
  return item
}
export function saveTrashList(list: TrashItem[]) {
  localStorage.setItem(K.trash, JSON.stringify(list))
}

/* ---------- Atomic save + verify (LOCK-09) ---------- */
export function saveProjectAtomic(doc: ProjectDocV3): { ok: true; hash: string } | { ok: false; error: string } {
  try {
    const json = JSON.stringify(doc)
    const hash = simpleHash(json)
    const key = K.project(doc.project_id)
    localStorage.setItem(key, json)
    // xác thực ghi: đọc lại + so hash
    const readBack = localStorage.getItem(key)
    if (!readBack || simpleHash(readBack) !== hash) return { ok: false, error: 'Xác thực ghi thất bại' }
    return { ok: true, hash }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'Quota vượt hạn mức' }
  }
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Stored projects already use the app model. Import validation is a separate boundary. */
export function readStoredProject(raw: string | null, id: string): ProjectDocV3 | null {
  const doc = safeParse<ProjectDocV3 | null>(raw, null)
  if (!doc || doc.project_id !== id || typeof doc.name !== 'string'
    || typeof doc.created_at !== 'string' || typeof doc.updated_at !== 'string'
    || !Number.isFinite(doc.document_revision) || typeof doc.central_topic_id !== 'string'
    || !isRecord(doc.layout) || !isRecord(doc.map_style_overrides)
    || !Array.isArray(doc.topics) || !doc.topics.every(t => isRecord(t) && typeof t.id === 'string'
      && typeof t.text === 'string' && (t.notes == null || typeof t.notes === 'string') && isRecord(t.style))
    || !doc.topics.some(t => t.id === doc.central_topic_id)
    || !Array.isArray(doc.crosslinks) || !doc.crosslinks.every(isRecord)
    || !Array.isArray(doc.drawings) || !doc.drawings.every(d => isRecord(d) && Array.isArray(d.points) && d.points.every(isRecord))
    || !Array.isArray(doc.assets) || !doc.assets.every(isRecord)) return null
  try { assertUniqueTopicIds(doc.topics); topicDepths(doc.topics, doc.central_topic_id) } catch { return null }
  return doc
}
export function loadProject(id: string): ProjectDocV3 | null {
  return readStoredProject(localStorage.getItem(K.project(id)), id)
}
export function projectExists(id: string): boolean {
  return localStorage.getItem(K.project(id)) !== null
}

/* ---------- Backup ring (mỗi lần lưu; số lượng theo settings.backupCount) ---------- */
export function isAuxiliaryProtected(kind: AuxiliaryKind, key: string, raw: string | null,
  transfer?: TransferRecoveryProtection, localRetention?: string | null) {
  if (raw === null) return false
  if (transfer?.legacyKeys?.includes(key)) return true
  try {
    const digests = kind === 'backup' ? backupDigests(raw) : [sha256HexSync(raw)]
    return recoveryRetention(transfer, localRetention).some(row => retentionAuxiliaryKey(row, kind) === key
      && (kind === 'backup' ? row.backups.some(digest => digests.includes(digest)) : row.journal === digests[0]))
  } catch { return true }
}

function draftMatchesCreation(record: DraftJournalRecord, createdAt: string | undefined) {
  return !record.project_created_at || !createdAt || record.project_created_at === createdAt
}

export function auxiliaryKeyForWrite(kind: AuxiliaryKind, doc: ProjectDocV3, epoch?: string, transfer?: TransferRecoveryProtection) {
  const id = doc.project_id
  const legacy = K[kind](id)
  const meta = loadRegistry().find(row => row.id === id)
  if (meta?.ignoreLegacyAuxiliary) return epoch && meta.storageEpoch === epoch ? generationAuxiliaryKey(kind, id, epoch) : null
  if (!epoch) return legacy
  const scoped = generationAuxiliaryKey(kind, id, epoch)
  if (localStorage.getItem(scoped) !== null) return scoped
  const raw = localStorage.getItem(legacy)
  if (raw === null) return legacy
  if (isAuxiliaryProtected(kind, legacy, raw, transfer)) return scoped
  if (kind === 'journal') {
    const record = safeParse<DraftJournalRecord | null>(raw, null)
    if (!record || record.project_id !== id || !draftMatchesCreation(record, doc.created_at)) return scoped
  } else {
    const rows = safeParse<unknown>(raw, null)
    if (!Array.isArray(rows) || rows.some(row => !isRecord(row) || typeof row.json !== 'string'
      || readStoredProject(row.json, id)?.created_at !== doc.created_at)) return scoped
  }
  return legacy
}

export function pushBackup(doc: ProjectDocV3, keep = 5, epoch?: string, transfer?: TransferRecoveryProtection) {
  if (keep <= 0) return
  try {
    const key = auxiliaryKeyForWrite('backup', doc, epoch, transfer)
    if (key === null) return
    const raw = localStorage.getItem(key)
    if (isAuxiliaryProtected('backup', key, raw, transfer)) return
    const list = safeParse<{ rev: number; json: string }[]>(raw, [])
    list.unshift({ rev: doc.document_revision, json: JSON.stringify(doc) })
    localStorage.setItem(key, JSON.stringify(list.slice(0, keep)))
  } catch { /* Backup failure does not block the main save. */ }
}
function latestBackup(id: string, onUnreadable: (id: string) => void, onConflict: (id: string) => void,
  retained: PurgeRetention[], legacyKeys: readonly string[], nodeId?: string, createdAt?: string, meta?: ProjectMeta) {
  const keys = meta?.ignoreLegacyAuxiliary ? [] : [K.backup(id)]
  if (meta?.storageEpoch) keys.unshift(generationAuxiliaryKey('backup', id, meta.storageEpoch))
  let best: { rev: number; doc: ProjectDocV3; digest: string; key: string } | undefined
  let conflict = false
  for (const key of keys) {
    if (legacyKeys.includes(key)) continue
    const raw = localStorage.getItem(key)
    if (raw === null) continue
    const list = safeParse<unknown>(raw, null)
    if (!Array.isArray(list)) { onUnreadable(id); continue }
    for (const item of list) {
      const doc = isRecord(item) && typeof item.json === 'string' ? readStoredProject(item.json, id) : null
      if (!doc || !isRecord(item) || typeof item.json !== 'string' || !Number.isSafeInteger(item.rev)
        || item.rev !== doc.document_revision || doc.document_revision < 0) { onUnreadable(id); continue }
      if (createdAt && createdAt !== doc.created_at || nodeId && !doc.topics.some(t => t.id === nodeId)) continue
      const digest = sha256HexSync(item.json)
      if (retained.some(row => retentionAuxiliaryKey(row, 'backup') === key && row.backups.includes(digest))) continue
      try { assertProjectReferences(doc) } catch { onUnreadable(id); continue }
      if (!best || doc.document_revision > best.rev) {
        best = { rev: doc.document_revision, doc, digest, key }
        conflict = false
      } else if (doc.document_revision === best.rev && !sameCanonicalProject(doc, best.doc)) conflict = true
    }
  }
  if (conflict) { onConflict(id); return null }
  return best ?? null
}

/* ---------- DraftJournal (17.3) ---------- */
export function writeDraftJournal(rec: DraftJournalRecord, key = K.journal(rec.project_id)) {
  try { localStorage.setItem(key, JSON.stringify(rec)) } catch { /* không giả an toàn */ }
}
export function readDraftJournal(projectId: string, key = K.journal(projectId)): DraftJournalRecord | null {
  return safeParse<DraftJournalRecord | null>(localStorage.getItem(key), null)
}
export function clearDraftJournal(projectId: string, key = K.journal(projectId)) {
  localStorage.removeItem(key)
}
function allDraftJournals(onUnreadable: (id: string) => void) {
  const out: { draft: DraftJournalRecord; digest: string; key: string; epoch?: string }[] = []
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    if (!key) continue
    const scoped = parseGenerationAuxiliaryKey(key)
    if (key.startsWith('omm.journal.') || scoped?.kind === 'journal') {
      const raw = localStorage.getItem(key)
      const rec = safeParse<DraftJournalRecord | null>(raw, null)
      const id = scoped?.id ?? key.slice('omm.journal.'.length)
      if (isRecord(rec) && rec.project_id === id && typeof rec.node_id === 'string'
        && (rec.field === 'title' || rec.field === 'notes') && Number.isFinite(rec.base_document_revision)
        && (rec.base_field_value === undefined || typeof rec.base_field_value === 'string')
        && (rec.project_created_at === undefined || typeof rec.project_created_at === 'string')
        && typeof rec.draft_text === 'string' && typeof rec.timestamp === 'string' && raw !== null) {
        out.push({ draft: rec, digest: sha256HexSync(raw), key, epoch: scoped?.epoch })
      }
      else onUnreadable(id)
    }
  }
  return out
}

/* ---------- Recovery snapshot khi crash ---------- */
export function markCleanShutdown() { localStorage.setItem(K.cleanShutdown, '1') }
export function wasCleanShutdown(): boolean { return localStorage.getItem(K.cleanShutdown) === '1' }
export function clearCleanShutdownFlag() { localStorage.removeItem(K.cleanShutdown) }

export interface RecoveryCandidate {
  kind: 'draft' | 'backup'
  projectId: string
  projectName: string
  timestamp: string
  detail: string
  doc: ProjectDocV3
  draft?: DraftJournalRecord
  baseRaw?: string
  backupDigest?: string
  backupKey?: string
  journalKey?: string
  sourceEpoch?: string | null
}

export function isRecoveryProtected(candidate: RecoveryCandidate, transfer?: TransferRecoveryProtection): boolean {
  if (transfer?.unavailable) return true
  try {
    if (trashList().some(item => item.restoreId === candidate.projectId
      && restoreProtectionPending(item, key => localStorage.getItem(key), transfer))) return true
  } catch { return true }
  const journalKey = candidate.journalKey ?? K.journal(candidate.projectId)
  const backupKey = candidate.backupKey ?? K.backup(candidate.projectId)
  const meta = loadRegistry().find(row => row.id === candidate.projectId)
  if (meta?.pendingNativeOpen) return true
  if (candidate.sourceEpoch !== undefined && candidate.sourceEpoch !== (meta?.storageEpoch ?? null)) return true
  for (const key of [journalKey, backupKey]) {
    const scoped = parseGenerationAuxiliaryKey(key)
    if (scoped && scoped.epoch !== meta?.storageEpoch) return true
  }
  if (candidate.draft && journalKey === K.journal(candidate.projectId)
    && (meta?.ignoreLegacyAuxiliary || !draftMatchesCreation(candidate.draft, meta?.createdAt ?? candidate.doc.created_at))) return true
  if (candidate.backupDigest !== undefined && backupKey === K.backup(candidate.projectId) && meta?.ignoreLegacyAuxiliary) return true
  if (candidate.draft && transfer?.legacyKeys?.includes(journalKey)
    || candidate.backupDigest !== undefined && transfer?.legacyKeys?.includes(backupKey)) return true
  const journal = candidate.draft ? rawDigest(localStorage.getItem(journalKey)) : null
  return recoveryRetention(transfer).some(row =>
    journal !== null && retentionAuxiliaryKey(row, 'journal') === journalKey && row.journal === journal
    || candidate.backupDigest !== undefined && retentionAuxiliaryKey(row, 'backup') === backupKey && row.backups.includes(candidate.backupDigest))
}

export function recoveryBackupStillExists(candidate: RecoveryCandidate, protection?: TransferRecoveryProtection): boolean {
  const id = candidate.projectId
  const raw = localStorage.getItem(candidate.backupKey ?? K.backup(id))
  if (!candidate.backupDigest) return candidate.kind !== 'backup' || raw !== null
  if (!backupDigests(raw).includes(candidate.backupDigest)) return false
  const meta = loadRegistry().find(row => row.id === id)
  const createdAt = readStoredProject(localStorage.getItem(K.project(id)), id)?.created_at ?? meta?.createdAt ?? candidate.draft?.project_created_at
  const best = latestBackup(id, () => {}, () => {}, recoveryRetention(protection), protection?.legacyKeys ?? [],
    candidate.draft?.node_id, createdAt, meta)
  return !!best && sameCanonicalProject(best.doc, candidate.doc)
}

export function isTransferSessionProtected(id: string, transfer: TransferRecoveryProtection): boolean {
  if (transfer.unavailable || transfer.legacyKeys?.includes(K.session(id))) return true
  if (!transfer.raw) return false
  try {
    const digest = rawDigest(localStorage.getItem(K.session(id)))
    return digest !== null && parsePurgeRetention(transfer.raw).some(row => row.id === id && row.session === digest)
  } catch { return true }
}

export function loadUnprotectedSession(id: string, transfer?: TransferRecoveryProtection): SessionView | null {
  if (transfer?.legacyKeys?.includes(K.session(id))) return null
  const raw = localStorage.getItem(K.session(id))
  if (raw === null) return null
  try {
    const digest = sha256HexSync(raw)
    if (recoveryRetention(transfer).some(row => row.id === id && row.session === digest)) return null
  } catch { return null }
  return safeParse<SessionView | null>(raw, null)
}

export function collectRecoveryCandidates(onUnreadable: (id: string) => void = () => {},
  transfer?: TransferRecoveryProtection, onBackupConflict = onUnreadable): RecoveryCandidate[] {
  const out: RecoveryCandidate[] = []
  const registry = loadRegistry()
  let retained: PurgeRetention[]
  const legacyKeys = transfer?.legacyKeys ?? []
  try { retained = recoveryRetention(transfer) }
  catch { onUnreadable(K.purgeRetention); return out }
  let blocked: Set<string>
  try {
    blocked = new Set(trashList().filter(item => item.restoreId && restoreProtectionPending(item,
      key => localStorage.getItem(key), transfer)).map(item => item.restoreId!))
  } catch { onUnreadable(K.trash); return out }
  for (const { draft: j, digest, key, epoch } of allDraftJournals(onUnreadable)) {
    const id = j.project_id
    if (blocked.has(id)) continue
    if (legacyKeys.includes(key) || retained.some(row => retentionAuxiliaryKey(row, 'journal') === key && row.journal === digest)) continue
    const raw = localStorage.getItem(K.project(id))
    const doc = readStoredProject(raw, id)
    const meta = registry.find(row => row.id === id)
    if (meta?.pendingNativeOpen) continue
    const sourceEpoch = meta?.storageEpoch ?? null
    if (epoch !== undefined && meta?.storageEpoch !== epoch) continue
    if (!epoch && (meta?.ignoreLegacyAuxiliary || auxiliaryKey('journal', id, meta?.storageEpoch) !== key)) continue
    const createdAt = doc?.created_at ?? meta?.createdAt
    if (!draftMatchesCreation(j, createdAt)) continue
    const node = doc?.topics.find(t => t.id === j.node_id)
    if (doc && node) {
      if ((j.field === 'title' ? node.text : node.notes ?? '') === j.draft_text) continue
      out.push({
        kind: 'draft', projectId: id, projectName: doc.name, timestamp: j.timestamp,
        detail: `Bản nháp ${j.field === 'title' ? 'tiêu đề' : 'ghi chú'} tại node "${nodeText(doc, j.node_id)}" (rev ${j.base_document_revision})`,
        doc, draft: j, journalKey: key, sourceEpoch, baseRaw: raw ?? undefined,
      })
    } else {
      onUnreadable(id)
      const b = latestBackup(id, onUnreadable, onBackupConflict, retained, legacyKeys, j.node_id, createdAt ?? j.project_created_at, meta)
      if (b) out.push({ kind: 'draft', projectId: id, projectName: b.doc.name, timestamp: j.timestamp, detail: 'Bản nháp từ bản sao lưu', doc: b.doc, draft: j, journalKey: key, backupDigest: b.digest, backupKey: b.key, sourceEpoch })
    }
  }
  const knownIds = new Set(registry.map(m => m.id))
  const lastId = loadSettings().lastProjectId
  if (lastId) knownIds.add(lastId)
  const clean = wasCleanShutdown()
  for (const id of knownIds) {
    if (blocked.has(id)) continue
    const raw = localStorage.getItem(K.project(id))
    if (raw === null) continue
    const cur = readStoredProject(raw, id)
    if (!cur) onUnreadable(id)
    if (cur && clean) continue
    const meta = registry.find(row => row.id === id)
    if (meta?.pendingNativeOpen) continue
    const b = latestBackup(id, onUnreadable, onBackupConflict, retained, legacyKeys, undefined, cur?.created_at ?? meta?.createdAt, meta)
    if (b && (cur ? b.rev > cur.document_revision : !out.some(candidate => candidate.projectId === id))) {
      out.push({ kind: 'backup', projectId: id, projectName: b.doc.name, timestamp: b.doc.updated_at,
        detail: cur ? `Backup rev ${b.rev} mới hơn bản lưu rev ${cur.document_revision}` : 'Bản lưu chính không đọc được. Có thể khôi phục từ bản sao lưu.',
        doc: b.doc, backupDigest: b.digest, backupKey: b.key, sourceEpoch: meta?.storageEpoch ?? null })
    }
  }
  return out
}
function nodeText(doc: ProjectDocV3, id: string): string {
  return doc.topics.find((t) => t.id === id)?.text?.slice(0, 40) ?? '(node đã xóa)'
}

/* ---------- Conflict multi-tab qua storage event ---------- */
export function watchProjectConflict(projectId: string, onExternalWrite: (raw: string | null) => void): () => void {
  const handler = (e: StorageEvent) => {
    if (e.key === K.project(projectId) || e.key === null) onExternalWrite(e.newValue)
  }
  window.addEventListener('storage', handler)
  return () => window.removeEventListener('storage', handler)
}

/* ---------- Session viewport per project (AppSettings.session_by_project) ---------- */
export interface SessionView { camera: { x: number; y: number; zoom: number }; sidebar?: string; storageEpoch?: string }
export function saveSession(projectId: string, view: SessionView) {
  const raw = JSON.stringify(view)
  localStorage.setItem(K.session(projectId), raw)
  if (localStorage.getItem(K.session(projectId)) !== raw) throw new Error('Không xác thực được vị trí canvas.')
}
export function validCamera(value: unknown): value is SessionView['camera'] {
  return isRecord(value) && [value.x, value.y, value.zoom].every(Number.isFinite)
    && Number(value.zoom) >= 0.1 && Number(value.zoom) <= 4
}

export function loadSession(projectId: string): SessionView | null {
  return safeParse<SessionView | null>(localStorage.getItem(K.session(projectId)), null)
}

/* ---------- AppSettings ---------- */
export interface AppSettings {
  settings_schema_version: 3
  language: 'vi'
  appearance: 'system' | 'light' | 'dark'
  reduceMotion: boolean
  helpTooltips: boolean
  defaultLayout: string
  defaultTheme: string
  autosaveEnabled: boolean
  autosaveIntervalMs: number
  backupCount: number
  draftJournalEnabled: boolean
  gridVisible: boolean
  gridSpacing: number
  snapToGrid: boolean
  minimapDefault: boolean
  /* SET-C16: bán kính Tẩy đối tượng (Object Eraser only) — 4–64 world, mặc định 12 */
  eraserRadius: number
  lastProjectId: string | null
  sessionByProject: Record<string, { camera?: { x: number; y: number; zoom: number } }>
}
export function defaultSettings(): AppSettings {
  return {
    settings_schema_version: 3,
    language: 'vi',
    appearance: 'system',
    reduceMotion: false,
    helpTooltips: true,
    defaultLayout: 'balanced',
    defaultTheme: 'modern-blue',
    autosaveEnabled: true,
    autosaveIntervalMs: 800,
    backupCount: 5,
    draftJournalEnabled: true,
    gridVisible: false,
    gridSpacing: 24,
    snapToGrid: false,
    minimapDefault: false,
    eraserRadius: 12,
    lastProjectId: null,
    sessionByProject: {},
  }
}
const settingRanges = { gridSpacing: [8, 200], autosaveIntervalMs: [200, 10000], backupCount: [0, 10], eraserRadius: [4, 64] } as const

export function normalizeSettings(value: unknown): AppSettings {
  const defaults = defaultSettings()
  if (!isRecord(value)) return defaults
  const settings = { ...defaults }
  for (const key of Object.keys(defaults) as (keyof AppSettings)[]) {
    const field = value[key]
    if (key === 'lastProjectId' ? field === null || typeof field === 'string'
      : key === 'sessionByProject' ? isRecord(field)
      : typeof defaults[key] === 'number' ? typeof field === 'number' && Number.isFinite(field)
      : typeof field === typeof defaults[key]) Object.assign(settings, { [key]: field })
  }
  for (const key of Object.keys(settingRanges) as (keyof typeof settingRanges)[]) {
    const [min, max] = settingRanges[key]
    if (settings[key] < min || settings[key] > max || key === 'backupCount' && !Number.isInteger(settings[key])) settings[key] = defaults[key]
  }
  if (!Object.hasOwn(LAYOUT_DEFAULTS, settings.defaultLayout)) settings.defaultLayout = defaults.defaultLayout
  if (!['system', 'light', 'dark'].includes(settings.appearance)) settings.appearance = defaults.appearance
  settings.settings_schema_version = defaults.settings_schema_version
  settings.language = defaults.language
  return settings
}

export function loadSettings(): AppSettings {
  return normalizeSettings(safeParse<unknown>(localStorage.getItem(K.settings), null))
}
export function saveSettings(s: AppSettings) {
  localStorage.setItem(K.settings, JSON.stringify(s))
}

export function simpleHash(s: string): string {
  let h1 = 0x811c9dc5, h2 = 0x01000193
  for (let i = 0; i < s.length; i++) {
    h1 = Math.imul(h1 ^ s.charCodeAt(i), 16777619)
    h2 = Math.imul(h2 + s.charCodeAt(i), 2246822519)
  }
  return ((h1 >>> 0).toString(16) + (h2 >>> 0).toString(16)).padStart(16, '0')
}

export { K as STORAGE_KEYS }
