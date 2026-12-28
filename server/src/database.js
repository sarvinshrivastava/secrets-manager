import fs from "node:fs";
import path from "node:path";
import DatabaseDriver from "better-sqlite3";

function utcNowIso() {
  return new Date().toISOString();
}

export class Database {
  constructor(dbPath) {
    fs.mkdirSync(path.dirname(dbPath) || ".", { recursive: true });
    this.db = new DatabaseDriver(dbPath);
    this.initSchema();
    this._prepareStatements();
  }

  initSchema() {
    this.db.pragma("journal_mode = WAL");

    // Secrets: no updated_at, auto-increment id, UNIQUE(folder, key). Create never
    // overwrites; PATCH (editSecret) may rename, move or re-encrypt in place.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS secrets (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        key         TEXT NOT NULL,
        folder      TEXT NOT NULL DEFAULT 'Root',
        nonce       BLOB NOT NULL,
        ciphertext  BLOB NOT NULL,
        created_at  TEXT NOT NULL,
        UNIQUE (folder, key)
      );

      CREATE TABLE IF NOT EXISTS tokens (
        name        TEXT PRIMARY KEY,
        role        TEXT NOT NULL CHECK(role IN ('read', 'write')),
        salt        BLOB NOT NULL,
        token_hash  BLOB NOT NULL,
        scope       TEXT NOT NULL DEFAULT '*',
        created_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL,
        expires_at  TEXT,
        revoked_at  TEXT
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp   TEXT NOT NULL,
        token_name  TEXT,
        action      TEXT NOT NULL,
        key_name    TEXT,
        status      TEXT NOT NULL,
        ip_address  TEXT,
        details     TEXT
      );
    `);

    // Secrets table migration: rebuild if missing id column (old schema had no autoincrement PK)
    const secretCols = this.db
      .prepare("PRAGMA table_info(secrets)")
      .all()
      .map((c) => c.name);
    if (!secretCols.includes("id")) {
      this.db.exec(`
        ALTER TABLE secrets RENAME TO secrets_old;

        CREATE TABLE secrets (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          key         TEXT NOT NULL,
          folder      TEXT NOT NULL DEFAULT 'Root',
          nonce       BLOB NOT NULL,
          ciphertext  BLOB NOT NULL,
          created_at  TEXT NOT NULL,
          UNIQUE (folder, key)
        );

        INSERT INTO secrets (key, folder, nonce, ciphertext, created_at)
        SELECT key, COALESCE(folder, 'Root'), nonce, ciphertext, COALESCE(updated_at, datetime('now'))
        FROM secrets_old;

        DROP TABLE secrets_old;
      `);
    }

    // Lightweight migrations for tokens table (if upgrading existing DB)
    const tokenCols = this.db
      .prepare("PRAGMA table_info(tokens)")
      .all()
      .map((c) => c.name);
    if (!tokenCols.includes("expires_at")) {
      this.db.exec("ALTER TABLE tokens ADD COLUMN expires_at TEXT");
    }
    if (!tokenCols.includes("revoked_at")) {
      this.db.exec("ALTER TABLE tokens ADD COLUMN revoked_at TEXT");
    }
    if (!tokenCols.includes("scope")) {
      // Existing tokens predate scoping — grant them '*' (all folders).
      this.db.exec(
        "ALTER TABLE tokens ADD COLUMN scope TEXT NOT NULL DEFAULT '*'",
      );
      this.db.exec(
        "UPDATE tokens SET scope = '*' WHERE scope IS NULL OR scope = ''",
      );
    }

    // Sweep quarantine marker (user directive 2026-12-28): a quarantined key
    // is NOT moved — it keeps its folder, key name and value, and every
    // existing path (GET /api/secrets/:folder/:key, exports, scoped tokens,
    // analytics) treats it identically to a normal key. The marker only makes
    // the key visible to the sweep's own delete stage. NULL = normal. Additive
    // and idempotent, same pattern as the tokens columns above; reversible
    // with `ALTER TABLE secrets DROP COLUMN quarantined_at`.
    if (!secretCols.includes("quarantined_at")) {
      this.db.exec("ALTER TABLE secrets ADD COLUMN quarantined_at TEXT");
    }

    // Range scans for the analytics page (and the daily prune) filter on
    // timestamp, then on action. Additive and idempotent; reversible with
    // DROP INDEX idx_audit_logs_ts_action.
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_audit_logs_ts_action ON audit_logs(timestamp, action)",
    );
  }

  _prepareStatements() {
    // Secrets
    this.listSecretKeysStmt = this.db.prepare(
      "SELECT key, folder FROM secrets ORDER BY key ASC",
    );
    this.getSecretStmt = this.db.prepare(
      "SELECT id, key, folder, nonce, ciphertext, created_at, quarantined_at FROM secrets WHERE folder = ? AND key = ?",
    );
    this.createSecretStmt = this.db.prepare(
      "INSERT OR IGNORE INTO secrets (key, folder, nonce, ciphertext, created_at) VALUES (?, ?, ?, ?, ?)",
    );
    this.updateSecretStmt = this.db.prepare(
      "UPDATE secrets SET nonce = ?, ciphertext = ? WHERE folder = ? AND key = ?",
    );
    // Single UPDATE keeps id and created_at. The value variant also replaces
    // nonce + ciphertext.
    this.editSecretStmt = this.db.prepare(
      "UPDATE secrets SET key = ?, folder = ? WHERE folder = ? AND key = ?",
    );
    this.editSecretWithValueStmt = this.db.prepare(
      "UPDATE secrets SET key = ?, folder = ?, nonce = ?, ciphertext = ? WHERE folder = ? AND key = ?",
    );
    this.deleteSecretStmt = this.db.prepare(
      "DELETE FROM secrets WHERE folder = ? AND key = ?",
    );
    this.renameFolderStmt = this.db.prepare(
      "UPDATE secrets SET folder = ? WHERE folder = ?",
    );
    this.folderKeyCollisionStmt = this.db.prepare(
      "SELECT key FROM secrets WHERE folder = ? AND key IN (SELECT key FROM secrets WHERE folder = ?) ORDER BY key ASC",
    );
    this.listFoldersStmt = this.db.prepare(
      "SELECT DISTINCT folder FROM secrets ORDER BY folder ASC",
    );
    this.listSecretsForExportStmt = this.db.prepare(
      "SELECT id, key, folder, nonce, ciphertext FROM secrets ORDER BY key ASC",
    );
    this.migrateSecretEncryptionStmt = this.db.prepare(
      "UPDATE secrets SET nonce = ?, ciphertext = ? WHERE id = ?",
    );

    // Tokens
    // Count only tokens that are usable RIGHT NOW: write role, not revoked, and
    // not expired. An expired write token must NOT keep the vault "healthy".
    this.countWriteTokensStmt = this.db.prepare(
      "SELECT COUNT(*) AS total FROM tokens WHERE role = 'write' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)",
    );
    // ORDER BY name is load-bearing, not cosmetic: the legacy bare-token scan in
    // middleware/auth.js caps how many rows it will hash (MAX_SCAN_TOKENS). Without
    // a stable order SQLite may return rows in any order, so WHICH tokens fall
    // inside that cap would vary between calls and a valid bare/bootstrap token
    // could authenticate intermittently.
    this.listTokensStmt = this.db.prepare(
      "SELECT name, role, salt, token_hash, scope, created_at, updated_at, expires_at, revoked_at FROM tokens ORDER BY name",
    );
    this.upsertTokenStmt = this.db.prepare(`
      INSERT INTO tokens (name, role, salt, token_hash, scope, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        role = excluded.role,
        salt = excluded.salt,
        token_hash = excluded.token_hash,
        scope = excluded.scope,
        updated_at = excluded.updated_at,
        revoked_at = NULL
    `);
    // Upsert on create too: recreating a token whose name is a revoked tombstone
    // must overwrite it (a plain INSERT would hit the PRIMARY KEY and 500).
    this.createTokenStmt = this.db.prepare(`
      INSERT INTO tokens (name, role, salt, token_hash, scope, created_at, updated_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        role = excluded.role,
        salt = excluded.salt,
        token_hash = excluded.token_hash,
        scope = excluded.scope,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at,
        expires_at = excluded.expires_at,
        revoked_at = NULL
    `);
    this.getTokenByNameStmt = this.db.prepare(
      "SELECT name, role, salt, token_hash, scope, created_at, updated_at, expires_at, revoked_at FROM tokens WHERE name = ?",
    );
    this.revokeTokenStmt = this.db.prepare(
      "UPDATE tokens SET revoked_at = ? WHERE name = ?",
    );
    this.rotateTokenStmt = this.db.prepare(
      "UPDATE tokens SET salt = ?, token_hash = ?, updated_at = ?, revoked_at = NULL WHERE name = ?",
    );

    // Audit logs
    this.insertAuditLogStmt = this.db.prepare(`
      INSERT INTO audit_logs (timestamp, token_name, action, key_name, status, ip_address, details)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    this.pruneAuditLogsStmt = this.db.prepare(
      "DELETE FROM audit_logs WHERE timestamp < ?",
    );

    // ── Unused-secret sweep (routes/maintenance.js) ─────────────────────────
    // Same discipline as the analytics block: bounded range scans over
    // [since, until] (ISO strings, inclusive), aggregation in code.
    this.sweepSecretsStmt = this.db.prepare(
      "SELECT folder, key, created_at, quarantined_at FROM secrets ORDER BY folder ASC, key ASC",
    );
    // Quarantine marker (user directive 2026-12-28): quarantine is a metadata
    // flag, never a move — the key stays readable at its original path.
    this.markSecretQuarantinedStmt = this.db.prepare(
      "UPDATE secrets SET quarantined_at = ? WHERE folder = ? AND key = ?",
    );
    this.clearSecretQuarantinedStmt = this.db.prepare(
      "UPDATE secrets SET quarantined_at = NULL WHERE folder = ? AND key = ?",
    );
    // Oldest surviving audit row — the coverage gate compares it with the
    // window start (retention pruning keeps it at the 90 d boundary).
    this.oldestAuditTimestampStmt = this.db.prepare(
      "SELECT MIN(timestamp) AS ts FROM audit_logs",
    );
    this.countAuditRowsStmt = this.db.prepare(
      "SELECT COUNT(*) AS n FROM audit_logs WHERE timestamp >= ? AND timestamp <= ?",
    );
    // Evidence rows for the strict usage definition. The sweep's OWN token rows
    // are excluded so the sweep can never self-justify (token_name = ? is the
    // sweep token's NAME; every other token's rows stay in evidence).
    this.sweepAuditEvidenceStmt = this.db.prepare(
      `SELECT timestamp, action, status, key_name, details
       FROM audit_logs
       WHERE timestamp >= ? AND timestamp <= ?
         AND action IN ('get_secret', 'secret_edited', 'folder_renamed')
         AND (token_name IS NULL OR token_name != ?)`,
    );
  }

  // ── Secrets ──────────────────────────────────────────────────────────────

  listSecretKeys() {
    return this.listSecretKeysStmt.all().map((row) => ({
      key: row.key,
      folder: row.folder,
    }));
  }

  getSecret(folder, key) {
    return this.getSecretStmt.get(folder, key) || null;
  }

  /** Returns true if inserted, false if (folder, key) already exists. */
  createSecret(folder, key, nonce, ciphertext) {
    const now = utcNowIso();
    const result = this.createSecretStmt.run(
      key,
      folder,
      nonce,
      ciphertext,
      now,
    );
    return result.changes > 0;
  }

  /** Returns true if an existing (folder, key) was updated, false if absent. */
  updateSecret(folder, key, nonce, ciphertext) {
    const result = this.updateSecretStmt.run(nonce, ciphertext, folder, key);
    return result.changes > 0;
  }

  /**
   * Rename and/or move a secret (and optionally replace its value) in one
   * UPDATE. Pass `encrypted` ({nonce, ciphertext}) to replace the value.
   * Returns true if a row was updated, false if the source is absent. Throws
   * SQLITE_CONSTRAINT_UNIQUE when the target (folder, key) already exists.
   */
  editSecret(fromFolder, fromKey, toFolder, toKey, encrypted = null) {
    const result = encrypted
      ? this.editSecretWithValueStmt.run(
          toKey,
          toFolder,
          encrypted.nonce,
          encrypted.ciphertext,
          fromFolder,
          fromKey,
        )
      : this.editSecretStmt.run(toKey, toFolder, fromFolder, fromKey);
    return result.changes > 0;
  }

  deleteSecret(folder, key) {
    const result = this.deleteSecretStmt.run(folder, key);
    return result.changes > 0;
  }

  renameFolder(fromFolder, toFolder) {
    const result = this.renameFolderStmt.run(toFolder, fromFolder);
    return Number(result.changes || 0);
  }

  /** Keys present in BOTH folders — a rename would violate UNIQUE(folder, key). */
  folderKeyCollisions(fromFolder, toFolder) {
    return this.folderKeyCollisionStmt
      .all(toFolder, fromFolder)
      .map((r) => r.key);
  }

  listFolders() {
    return this.listFoldersStmt.all().map((r) => r.folder);
  }

  listSecretsForExport() {
    return this.listSecretsForExportStmt.all();
  }

  /** Migration-only: re-encrypt a secret by id without immutability check. */
  migrateSecretEncryption(id, nonce, ciphertext) {
    this.migrateSecretEncryptionStmt.run(nonce, ciphertext, id);
  }

  // ── Tokens ───────────────────────────────────────────────────────────────

  countWriteTokens() {
    const row = this.countWriteTokensStmt.get(utcNowIso());
    return Number(row.total || 0);
  }

  listTokens() {
    return this.listTokensStmt.all();
  }

  /** Bootstrap upsert — used only for env-var tokens at startup. Clears revoked_at. */
  upsertToken(name, role, salt, tokenHash, scope = "*") {
    const now = utcNowIso();
    this.upsertTokenStmt.run(name, role, salt, tokenHash, scope, now, now);
  }

  /**
   * API create. Upserts so a revoked-tombstone name can be recreated. Callers
   * (routes) reject recreating an ACTIVE name before reaching here.
   */
  createToken(name, role, salt, tokenHash, expiresAt = null, scope = "*") {
    const now = utcNowIso();
    this.createTokenStmt.run(
      name,
      role,
      salt,
      tokenHash,
      scope,
      now,
      now,
      expiresAt,
    );
  }

  getTokenByName(name) {
    return this.getTokenByNameStmt.get(name) || null;
  }

  revokeToken(name) {
    this.revokeTokenStmt.run(utcNowIso(), name);
  }

  rotateToken(name, salt, tokenHash) {
    this.rotateTokenStmt.run(salt, tokenHash, utcNowIso(), name);
  }

  // ── Audit logs ───────────────────────────────────────────────────────────

  listAuditLogs({
    action = null,
    status = null,
    key = null,
    tokenName = null,
    limit = 100,
  } = {}) {
    const clauses = [];
    const params = [];

    if (action) {
      clauses.push("action = ?");
      params.push(action);
    }
    if (status) {
      clauses.push("status = ?");
      params.push(status);
    }
    if (key) {
      clauses.push("key_name LIKE ?");
      params.push(`%${key}%`);
    }
    if (tokenName) {
      clauses.push("token_name LIKE ?");
      params.push(`%${tokenName}%`);
    }

    const whereClause = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const statement = this.db.prepare(`
      SELECT id, timestamp, token_name, action, key_name, status, ip_address, details
      FROM audit_logs
      ${whereClause}
      ORDER BY id DESC
      LIMIT ?
    `);

    return statement.all(...params, limit).map((row) => ({
      id: row.id,
      timestamp: row.timestamp,
      token_name: row.token_name,
      action: row.action,
      key_name: row.key_name,
      status: row.status,
      ip_address: row.ip_address,
      details: row.details,
    }));
  }

  insertAuditLog({
    tokenName,
    action,
    keyName,
    status,
    ipAddress,
    details = null,
  }) {
    this.insertAuditLogStmt.run(
      utcNowIso(),
      tokenName,
      action,
      keyName,
      status,
      ipAddress,
      details,
    );
  }

  pruneAuditLogs(cutoffIso) {
    this.pruneAuditLogsStmt.run(cutoffIso);
  }
  // ── Unused-secret sweep ───────────────────────────────────────────────────

  /** Every secret with its creation time + quarantine marker — the sweep's enumeration. */
  sweepSecrets() {
    return this.sweepSecretsStmt.all();
  }

  /** Marks a secret quarantined at `quarantinedAt` (ISO). True if the row exists. */
  markSecretQuarantined(folder, key, quarantinedAt) {
    const result = this.markSecretQuarantinedStmt.run(quarantinedAt, folder, key);
    return result.changes > 0;
  }

  /** Clears the quarantine marker (auto-restore). True if the row exists. */
  clearSecretQuarantined(folder, key) {
    const result = this.clearSecretQuarantinedStmt.run(folder, key);
    return result.changes > 0;
  }

  /** Oldest surviving audit timestamp (ISO string) or null when empty. */
  oldestAuditTimestamp() {
    const row = this.oldestAuditTimestampStmt.get();
    return row?.ts ?? null;
  }

  countAuditRows(since, until) {
    const row = this.countAuditRowsStmt.get(since, until);
    return Number(row?.n ?? 0);
  }

  /** Evidence rows for the strict usage definition, minus the sweep's own rows. */
  sweepAuditEvidence(since, until, excludeTokenName) {
    return this.sweepAuditEvidenceStmt.all(since, until, excludeTokenName);
  }

  // ── Analytics ────────────────────────────────────────────────────────────
  // Every audit query below is ONE bounded range scan over [since, until]
  // (ISO strings, inclusive). Aggregation beyond GROUP BY happens in code.
  // Statements are prepared once per SQL text and reused.

  _analyticsStmt(sql) {
    if (!this._analyticsStmts) this._analyticsStmts = new Map();
    let stmt = this._analyticsStmts.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this._analyticsStmts.set(sql, stmt);
    }
    return stmt;
  }

  /**
   * Grouped counts per (bucket, action, status). `bucketLen` is the ISO prefix
   * length that identifies a bucket: 13 = hour (YYYY-MM-DDTHH), 10 = day.
   */
  analyticsActivityCounts(since, until, bucketLen, actions) {
    const marks = actions.map(() => "?").join(", ");
    return this._analyticsStmt(
      `SELECT substr(timestamp, 1, ?) AS bucket, action, status, COUNT(*) AS n
       FROM audit_logs
       WHERE timestamp >= ? AND timestamp <= ? AND action IN (${marks})
       GROUP BY bucket, action, status`,
    ).all(bucketLen, since, until, ...actions);
  }

  /** Top ok get_secret rows grouped by key name alone (folders merge). */
  analyticsTopKeys(since, until, limit) {
    return this._analyticsStmt(
      `SELECT key_name AS key, COUNT(*) AS reads
       FROM audit_logs
       WHERE timestamp >= ? AND timestamp <= ? AND action = 'get_secret'
         AND status = 'ok' AND key_name IS NOT NULL
       GROUP BY key_name
       ORDER BY reads DESC, key_name ASC
       LIMIT ?`,
    ).all(since, until, limit);
  }

  /** Top token names by audit rows of any action/status. */
  analyticsTopTokens(since, until, limit) {
    return this._analyticsStmt(
      `SELECT token_name AS name, COUNT(*) AS events
       FROM audit_logs
       WHERE timestamp >= ? AND timestamp <= ? AND token_name IS NOT NULL
       GROUP BY token_name
       ORDER BY events DESC, token_name ASC
       LIMIT ?`,
    ).all(since, until, limit);
  }

  /** DISTINCT ok rows that prove a secret was read (see routes/analytics.js). */
  analyticsReadEvidence(since, until) {
    return this._analyticsStmt(
      `SELECT DISTINCT action, key_name, details
       FROM audit_logs
       WHERE timestamp >= ? AND timestamp <= ? AND status = 'ok'
         AND action IN ('get_secret', 'export_env', 'secret_edited', 'folder_renamed')`,
    ).all(since, until);
  }

  /**
   * Secrets created before `before` (ISO). Legacy migrated rows hold
   * `YYYY-MM-DD HH:MM:SS`, so the compare normalises the space to a T; the
   * returned created_at is the raw stored value.
   */
  analyticsSecretsCreatedBefore(before) {
    return this._analyticsStmt(
      `SELECT folder, key, created_at FROM secrets
       WHERE replace(created_at, ' ', 'T') < ?
       ORDER BY replace(created_at, ' ', 'T') ASC, folder ASC, key ASC`,
    ).all(before);
  }

  analyticsSecretFolderCounts() {
    return this._analyticsStmt(
      "SELECT folder, COUNT(*) AS count FROM secrets GROUP BY folder",
    ).all();
  }

  analyticsTokenCounts(nowIso, in7dIso) {
    const row = this._analyticsStmt(
      `SELECT
         COALESCE(SUM(CASE WHEN revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?) THEN 1 ELSE 0 END), 0) AS active,
         COALESCE(SUM(CASE WHEN revoked_at IS NULL AND expires_at > ? AND expires_at <= ? THEN 1 ELSE 0 END), 0) AS expiring_7d,
         COALESCE(SUM(CASE WHEN revoked_at IS NULL AND expires_at <= ? THEN 1 ELSE 0 END), 0) AS expired,
         COALESCE(SUM(CASE WHEN revoked_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS revoked_all_time
       FROM tokens`,
    ).get(nowIso, nowIso, in7dIso, nowIso);
    return {
      active: Number(row.active),
      expiring_7d: Number(row.expiring_7d),
      expired: Number(row.expired),
      revoked_all_time: Number(row.revoked_all_time),
    };
  }
}
