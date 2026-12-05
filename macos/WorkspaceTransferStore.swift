import CryptoKit
import Foundation

struct TransferRollback: Codable {
    let keys: [String]
    let removeCleanShutdown: Bool
    let reason: String
    var removals: [String: RollbackRemoval]? = nil
    var protectionRaw: String? = nil

    var scope: [String] { removeCleanShutdown ? keys + ["omm.cleanShutdown"] : keys }
}

enum RollbackRemoval: String, Codable {
    case intent
    case retained
    case absent
}

struct TransferKeyIntent: Codable, Equatable {
    let transferId: String
    let key: String
    let sha256: String
}

struct TransferJournal: Codable {
    var version: Int = 2
    var transferId: String
    var packageSha256: String
    var status: String // "in_progress" | "completed" | "rolled_back"
    var startedAt: String
    var updatedAt: String
    var completedKeys: [String]
    var keyDigests: [String: String]
    var totalKeys: Int
    var lastError: String?
    var rollbackPending: TransferRollback? = nil
    var finalFlagOwned: Bool? = nil
    var pendingKey: TransferKeyIntent? = nil
    var blockedKey: String? = nil
}

final class WorkspaceTransferStore {
    let stateDirectory: URL
    private let fm = FileManager.default
    private let protectionKey = "omm.purge-retained.v1"

    init(customDirectory: URL? = nil) {
        if let customDirectory {
            stateDirectory = customDirectory
        } else {
            let appSupport = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
                ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support", isDirectory: true)
            stateDirectory = appSupport.appendingPathComponent("OpenMindmap/transfer", isDirectory: true)
        }
    }

    var journalURL: URL {
        stateDirectory.appendingPathComponent("transfer-journal.json")
    }

    private func ensureSecureDirectory() {
        try? fm.createDirectory(at: stateDirectory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: stateDirectory.path)
    }

    func loadJournal() throws -> TransferJournal? {
        let data: Data
        do {
            data = try Data(contentsOf: journalURL)
        } catch let error as CocoaError where error.code == .fileReadNoSuchFile {
            return nil
        }
        let journal = try JSONDecoder().decode(TransferJournal.self, from: data)
        guard [1, 2, 3, 4].contains(journal.version),
              ["in_progress", "completed", "rolled_back"].contains(journal.status),
              !journal.transferId.isEmpty, isDigest(journal.packageSha256), journal.totalKeys >= 0,
              journal.completedKeys.count <= journal.totalKeys,
              Set(journal.completedKeys) == Set(journal.keyDigests.keys),
              Set(journal.completedKeys).count == journal.completedKeys.count,
              journal.keyDigests.allSatisfy({ isEntryKey($0.key) && isDigest($0.value) }) else {
            throw CocoaError(.fileReadCorruptFile)
        }
        if journal.version >= 3 && journal.status != "rolled_back" {
            guard journal.status == "in_progress", let pending = journal.rollbackPending,
                  let removals = pending.removals, Set(removals.keys).isSubset(of: Set(pending.scope)),
                  verifyRollbackScope(pending, journal),
                  verifyProtection(pending.protectionRaw, journal) else { throw CocoaError(.fileReadCorruptFile) }
        }
        return journal
    }

    private func verifyRollbackScope(_ pending: TransferRollback, _ journal: TransferJournal) -> Bool {
        let keys = journal.completedKeys + (journal.pendingKey.map { [$0.key] } ?? [])
        return keys == pending.keys && Set(keys).count == keys.count && pending.removeCleanShutdown == (journal.finalFlagOwned == true)
    }

    private func verifyProtection(_ raw: String?, _ journal: TransferJournal) -> Bool {
        let expected = journal.keyDigests[protectionKey]
            ?? (journal.pendingKey?.key == protectionKey ? journal.pendingKey?.sha256 : nil)
        return raw.map(Self.sha256Hex) == expected
    }

    func recoveryProtection() throws -> [String: Any] {
        guard let journal = try loadJournal(), journal.status == "in_progress", let pending = journal.rollbackPending,
              pending.keys.contains(protectionKey) else { return [:] }
        guard verifyRollbackScope(pending, journal) else { throw CocoaError(.fileReadCorruptFile) }
        if let raw = pending.protectionRaw {
            guard verifyProtection(raw, journal) else { throw CocoaError(.fileReadCorruptFile) }
            return ["protectionRaw": raw]
        }
        let auxiliary = pending.keys.filter { key in
            ["omm.backup.", "omm.journal.", "omm.session.", "omm.aux.backup.", "omm.aux.journal."].contains(where: { key.hasPrefix($0) })
        }
        return ["legacyKeys": auxiliary]
    }

    private func isDigest(_ string: String) -> Bool {
        string.utf8.count == 64 && string.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    private func isEntryKey(_ key: String) -> Bool {
        ["omm.registry.v3", "omm.settings.v3", "omm.trash.v3", protectionKey].contains(key)
            || (key.unicodeScalars.allSatisfy { scalar in
                switch scalar.properties.generalCategory {
                case .control, .format, .lineSeparator, .paragraphSeparator: return false
                default: return true
                }
            } && ["omm.project.", "omm.backup.", "omm.journal.", "omm.session.", "omm.aux.backup.", "omm.aux.journal."].contains { prefix in
                key.hasPrefix(prefix) && !key.dropFirst(prefix.count).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            })
    }

    func saveJournal(_ journal: TransferJournal) throws {
        ensureSecureDirectory()
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let data = try encoder.encode(journal)
        try data.write(to: journalURL, options: [.atomic])
        try fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: journalURL.path)
    }

    func clearJournal() throws {
        if fm.fileExists(atPath: journalURL.path) {
            try fm.removeItem(at: journalURL)
        }
    }

    func handleBridgeAction(_ payload: [String: Any]) -> [String: Any] {
        guard let action = payload["action"] as? String else {
            return ["ok": false, "error": "Thiếu action cho journal."]
        }
        let existing: TransferJournal?
        do {
            existing = try loadJournal()
        } catch {
            return ["ok": false, "error": "Không đọc được journal: " + error.localizedDescription]
        }

        if action == "getState" {
            return ["ok": true, "journal": existing.map(encodeObj) ?? NSNull(), "stateDir": stateDirectory.path]
        }

        let now = ISO8601DateFormatter().string(from: Date())
        func commit(_ journal: TransferJournal) -> [String: Any] {
            var updated = journal
            updated.updatedAt = now
            do {
                try saveJournal(updated)
                return ["ok": true, "journal": encodeObj(updated)]
            } catch {
                return ["ok": false, "error": "Không lưu được journal: " + error.localizedDescription]
            }
        }

        if action == "beginOrResume" {
            guard let digest = payload["packageSha256"] as? String, isDigest(digest),
                  let totalKeys = payload["totalKeys"] as? Int, totalKeys >= 0 else {
                return ["ok": false, "error": "Thiếu thông tin gói chuyển dữ liệu."]
            }
            if let existing {
                if existing.status == "completed" {
                    return ["ok": false, "code": "already_completed", "error": "Gói chuyển dữ liệu đã hoàn tất trước đó."]
                }
                if existing.status == "in_progress" {
                    guard existing.packageSha256 == digest, existing.totalKeys == totalKeys else {
                        return ["ok": false, "code": "mismatch_in_progress", "error": "Đang có tiến trình chuyển dữ liệu khác chưa hoàn tất."]
                    }
                    if existing.version >= 2 {
                        return ["ok": true, "journal": encodeObj(existing)]
                    }
                    guard existing.transferId == payload["replaceLegacyId"] as? String,
                          existing.completedKeys.isEmpty, existing.pendingKey == nil,
                          existing.rollbackPending == nil, existing.finalFlagOwned != true, existing.blockedKey == nil else {
                        return ["ok": false, "error": "Journal cũ không đủ điều kiện để khởi động lại."]
                    }
                }
            }
            return commit(TransferJournal(
                transferId: UUID().uuidString.lowercased(), packageSha256: digest, status: "in_progress",
                startedAt: now, updatedAt: now, completedKeys: [], keyDigests: [:], totalKeys: totalKeys
            ))
        }

        guard var journal = existing, journal.version >= 2, journal.status == "in_progress", journal.blockedKey == nil,
              journal.transferId == payload["transferId"] as? String,
              journal.packageSha256 == payload["packageSha256"] as? String else {
            return ["ok": false, "error": "Journal không khớp với phiên chuyển đang hoạt động."]
        }
        switch action {
        case "blockIntent":
            guard journal.rollbackPending == nil, let key = payload["key"] as? String,
                  journal.pendingKey?.key == key || (key == "omm.cleanShutdown" && journal.finalFlagOwned == true) else {
                return ["ok": false, "error": "Không xác minh được vị trí dữ liệu có sẵn."]
            }
            journal.blockedKey = key

        case "prepareKey", "markKey":
            guard journal.rollbackPending == nil,
                  let key = payload["key"] as? String, isEntryKey(key),
                  let sha256 = payload["sha256"] as? String, isDigest(sha256) else {
                return ["ok": false, "error": "Không xác minh được khóa chuyển dữ liệu."]
            }
            let intent = TransferKeyIntent(transferId: journal.transferId, key: key, sha256: sha256)
            if action == "prepareKey" {
                guard journal.completedKeys.count < journal.totalKeys, journal.keyDigests[key] == nil,
                      journal.pendingKey == nil || journal.pendingKey == intent else {
                    return ["ok": false, "error": "Có ý định ghi khác hoặc khóa đã được xác nhận."]
                }
                journal.pendingKey = intent
            } else {
                if journal.pendingKey == nil, journal.completedKeys.last == key, journal.keyDigests[key] == sha256 {
                    return ["ok": true, "journal": encodeObj(journal)]
                }
                guard journal.pendingKey == intent, journal.completedKeys.count < journal.totalKeys,
                      journal.keyDigests[key] == nil else {
                    return ["ok": false, "error": "Khóa chưa có ý định ghi hợp lệ."]
                }
                journal.completedKeys.append(key)
                journal.keyDigests[key] = sha256
                journal.pendingKey = nil
            }

        case "prepareRollback":
            guard let keys = payload["keys"] as? [String], let removeFlag = payload["removeCleanShutdown"] as? Bool,
                  let reason = payload["reason"] as? String else {
                return ["ok": false, "error": "Thiếu phạm vi hoàn tác."]
            }
            let protection = payload["protectionRaw"] as? String
            var next = TransferRollback(keys: keys, removeCleanShutdown: removeFlag, reason: reason, protectionRaw: protection)
            guard verifyRollbackScope(next, journal), verifyProtection(protection, journal) else {
                return ["ok": false, "error": "Không xác thực được phạm vi hoàn tác hoặc dấu bảo vệ."]
            }
            if let pending = journal.rollbackPending {
                guard pending.keys == keys, pending.removeCleanShutdown == removeFlag, pending.reason == reason else {
                    return ["ok": false, "error": "Đã có yêu cầu hoàn tác khác chờ xử lý."]
                }
                if journal.version == 4 {
                    guard pending.protectionRaw == protection else {
                        return ["ok": false, "error": "Dấu bảo vệ không khớp journal."]
                    }
                    return ["ok": true, "journal": encodeObj(journal)]
                }
                // Older rollbacks did not record every ownership observation.
                next.removals = Dictionary(uniqueKeysWithValues: next.scope.map { ($0, pending.removals?[$0] ?? .intent) })
            } else {
                next.removals = [:]
            }
            journal.version = 4
            journal.rollbackPending = next

        case "recordRollbackKey":
            guard journal.version == 4, var pending = journal.rollbackPending,
                  let key = payload["key"] as? String, pending.scope.contains(key),
                  let raw = payload["phase"] as? String, let phase = RollbackRemoval(rawValue: raw),
                  (pending.removals?[key] == phase
                    || phase == .intent && pending.removals?[key] == nil
                    || phase == .retained && pending.removals?[key] == .intent
                    || phase == .absent && pending.removals?[key] != nil) else {
                return ["ok": false, "error": "Bước hoàn tác không khớp journal."]
            }
            pending.removals?[key] = phase
            journal.rollbackPending = pending

        case "prepareFinalFlag", "complete":
            guard journal.rollbackPending == nil, journal.pendingKey == nil,
                  journal.completedKeys.count == journal.totalKeys else {
                return ["ok": false, "error": "Chưa xác nhận đủ dữ liệu để hoàn tất."]
            }
            if action == "prepareFinalFlag" {
                journal.finalFlagOwned = true
            } else {
                journal.status = "completed"
                journal.lastError = nil
            }

        case "rollback":
            guard journal.version == 4, let pending = journal.rollbackPending, pending.reason == payload["reason"] as? String,
                  pending.scope.allSatisfy({ pending.removals?[$0] == .absent }) else {
                return ["ok": false, "error": "Journal không có yêu cầu hoàn tác tương ứng."]
            }
            journal.version = 2
            journal.status = "rolled_back"
            journal.rollbackPending = nil
            journal.finalFlagOwned = nil
            journal.pendingKey = nil
            journal.lastError = pending.reason

        default:
            return ["ok": false, "error": "Action không hợp lệ: " + action]
        }
        return commit(journal)
    }

    func writePackageFile(at url: URL, jsonString: String) throws {
        guard let data = jsonString.data(using: .utf8) else {
            throw NSError(domain: "OpenMindmapTransfer", code: 1, userInfo: [NSLocalizedDescriptionKey: "Dữ liệu UTF-8 không hợp lệ."])
        }
        let temp = url.deletingLastPathComponent().appendingPathComponent(".openmindmap-transfer-\(UUID().uuidString)")
        guard fm.createFile(atPath: temp.path, contents: nil, attributes: [.posixPermissions: 0o600]) else {
            throw CocoaError(.fileWriteUnknown)
        }
        defer { try? fm.removeItem(at: temp) }
        try data.write(to: temp)
        // Replace in the same directory so the private file is published atomically.
        if rename(temp.path, url.path) != 0 {
            throw POSIXError(POSIXErrorCode(rawValue: errno) ?? .EIO)
        }
    }

    static func sha256Hex(_ string: String) -> String {
        let digest = SHA256.hash(data: Data(string.utf8))
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    private func encodeObj(_ journal: TransferJournal) -> Any {
        guard let data = try? JSONEncoder().encode(journal),
              let obj = try? JSONSerialization.jsonObject(with: data) else {
            return [:]
        }
        return obj
    }
}
