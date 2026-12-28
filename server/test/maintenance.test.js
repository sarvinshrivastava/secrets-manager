// Tests for the unused-secret sweep (POST /api/maintenance/unused-secrets-sweep).
// Safety property under test everywhere: real secrets are never touched — the
// suite runs over throwaway temp DBs, and every delete/quarantine path is
// exercised only against seeded fixtures.
//
// Quarantine semantics are the USER DIRECTIVE 2026-12-28 (non-breaking
// marker): a quarantined key keeps its folder/key/value and stays readable via
// GET and exports; usage while quarantined auto-restores it; only markers aged
// past the minimum with no usage become delete candidates.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import nodeCrypto from "node:crypto";

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import request from "supertest";

import { cryptoManager, addToken, bearer } from "./helpers.js";
import { Database } from "../src/database.js";
import { RateLimiter } from "../src/rate-limit.js";
import { createApp } from "../src/app.js";
import { INFLIGHT } from "../src/backup/snapshot.js";

// All timestamps are pinned: the app is built over an injected clock (UTC).
const NOW = "2030-06-15T10:30:00.000Z"; // arbitrary pinned instant
const NOW_MS = Date.parse(NOW);
const DAY_MS = 24 * 60 * 60 * 1000;
const clock = { ms: NOW_MS };

// Sanity floor is 1000 audit rows in the window: seed filler rows that can
// never affect usage evidence (list_keys is not a usage action).
const FILLER = 1005;

let db;
let app;
let settings;
let admin;
let scopedA;
let reader;
let backupDir; // the CURRENT build's backup dir (rebuilds replace it)
const cleanupPaths = [];

const daysAgoIso = (n) => new Date(NOW_MS - n * DAY_MS).toISOString();

function seedAudit(ts, action, o = {}) {
  db.db
    .prepare(
      "INSERT INTO audit_logs (timestamp, token_name, action, key_name, status, ip_address, details) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      ts,
      o.token ?? "ci",
      action,
      o.key ?? null,
      o.status ?? "ok",
      "127.0.0.1",
      o.details ?? null,
    );
}

// Coverage: one row old enough to make the 90-day window fully covered.
function seedCoverage() {
  seedAudit(daysAgoIso(91), "list_keys");
}

function seedFiller() {
  const stmt = db.db.prepare(
    "INSERT INTO audit_logs (timestamp, token_name, action, key_name, status, ip_address, details) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const ts = daysAgoIso(5);
  const tx = db.db.transaction(() => {
    for (let i = 0; i < FILLER; i += 1) {
      stmt.run(ts, "ci", "list_keys", null, "ok", "127.0.0.1", null);
    }
  });
  tx();
}

// createSecret stamps created_at with the REAL clock — rewrite it so the grace
// window is testable against the pinned clock. The value is REALLY encrypted so
// GET/export paths behave exactly as in production.
function seedSecret(folder, key, createdAt = "2030-01-01T00:00:00.000Z") {
  const enc = cryptoManager.encryptValue(`value-of-${key}`);
  db.createSecret(folder, key, enc.nonce, enc.ciphertext);
  db.db
    .prepare("UPDATE secrets SET created_at = ? WHERE folder = ? AND key = ?")
    .run(createdAt, folder, key);
}

// A key already quarantined `days` ago (as a previous sweep run would have).
function seedQuarantined(folder, key, days = 40) {
  seedSecret(folder, key);
  expect(db.markSecretQuarantined(folder, key, daysAgoIso(days))).toBe(true);
}

function build(sweepExtra = {}, extra = {}) {
  const { noBackup, ...rest } = extra;
  const dbPath = path.join(
    os.tmpdir(),
    `sm-sweep-${nodeCrypto.randomBytes(8).toString("hex")}.db`,
  );
  const dir = path.join(
    os.tmpdir(),
    `sm-sweep-bak-${nodeCrypto.randomBytes(8).toString("hex")}`,
  );
  cleanupPaths.push(dbPath, dbPath + "-wal", dbPath + "-shm", dir);
  fs.mkdirSync(dir, { recursive: true });
  db = new Database(dbPath);
  backupDir = dir;
  settings = {
    publicRateLimitPerMinute: 10000,
    trustedProxyIps: ["127.0.0.1", "::1"],
    dbPath,
    now: () => clock.ms,
    backup: noBackup ? null : { dir },
    sweep: { maxMoves: 10, maxDeletes: 10, ...sweepExtra },
    ...rest,
  };
  app = createApp(settings, db, cryptoManager, new RateLimiter(10000, 60, { autoSweep: false }));
  admin = addToken(db, { name: "admin", role: "write" });
  scopedA = addToken(db, { name: "scopedw", role: "write", scope: "A" });
  reader = addToken(db, { name: "reader", role: "read" });
  seedFiller();
}

const post = (token, body) =>
  request(app)
    .post("/api/maintenance/unused-secrets-sweep")
    .set(token ? bearer(token) : {})
    .send(body ?? {});

const candidatePairs = (r) => r.body.candidates.items.map((c) => `${c.folder}/${c.key}`);
const markedCount = () =>
  db.db.prepare("SELECT COUNT(*) AS n FROM secrets WHERE quarantined_at IS NOT NULL").get().n;

beforeEach(() => {
  clock.ms = NOW_MS;
  build();
});
afterEach(() => {
  try {
    db.db.close();
  } catch {
    /* already closed */
  }
  for (const p of cleanupPaths.splice(0)) {
    try {
      fs.rmSync(p, { force: true, recursive: true });
    } catch {
      /* ignore */
    }
  }
  vi.restoreAllMocks();
});

// ── Auth ─────────────────────────────────────────────────────────────────────

describe("auth", () => {
  it("401 without a token, 403 for a read token", async () => {
    expect((await post(null)).status).toBe(401);
    expect((await post(reader)).status).toBe(403);
  });
});

// ── Mode report: compute only ────────────────────────────────────────────────

describe("report mode", () => {
  it("lists unused candidates and mutates nothing", async () => {
    seedSecret("A", "UNUSED_ONE");
    seedSecret("A", "USED_ONE");
    seedAudit(daysAgoIso(10), "get_secret", { key: "USED_ONE", details: "folder=A" });
    const r = await post(admin);
    expect(r.status).toBe(200);
    expect(r.body.mode_used).toBe("report");
    expect(r.body.mode_configured).toBe("report");
    expect(r.body.candidates.total).toBe(1);
    expect(candidatePairs(r)).toEqual(["A/UNUSED_ONE"]);
    expect(r.body.scanned).toBe(2);
    expect(markedCount()).toBe(0); // nothing marked in report mode
    const rows = db.listAuditLogs({ action: "sweep_run", limit: 1 });
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("ok");
  });
});

// ── Usage definition (§3) ────────────────────────────────────────────────────

describe("usage definition", () => {
  it("counts ok get_secret with folder= details", async () => {
    seedSecret("A", "READ_OK");
    seedAudit(daysAgoIso(5), "get_secret", { key: "READ_OK", details: "folder=A" });
    const r = await post(admin);
    expect(candidatePairs(r)).toEqual([]);
  });

  it("counts FAILED get_secret rows too (missing + decrypt-error)", async () => {
    seedSecret("A", "READ_MISSING");
    seedSecret("A", "READ_ERROR");
    seedAudit(daysAgoIso(5), "get_secret", {
      key: "READ_MISSING",
      status: "missing",
      details: "folder=A",
    });
    seedAudit(daysAgoIso(6), "get_secret", {
      key: "READ_ERROR",
      status: "error",
      details: "folder=A Decrypt failure",
    });
    const r = await post(admin);
    expect(candidatePairs(r)).toEqual([]);
  });

  it("counts legacy NULL-details get_secret by key name alone", async () => {
    seedSecret("A", "LEGACY");
    seedSecret("B", "LEGACY");
    seedAudit(daysAgoIso(5), "get_secret", { key: "LEGACY", details: null });
    const r = await post(admin);
    expect(candidatePairs(r)).toEqual([]); // both folders' LEGACY are used
  });

  it("counts ok secret_edited whose to=(F,K) is the secret", async () => {
    seedSecret("A", "EDITED_IN");
    seedAudit(daysAgoIso(5), "secret_edited", {
      key: "EDITED_IN",
      details: "from=B|EDITED_IN to=A|EDITED_IN value_changed=false",
    });
    const r = await post(admin);
    expect(candidatePairs(r)).toEqual([]);
  });

  it("never over-matches a key PREFIX (rev-1 C1 regression)", async () => {
    // MYKEY is edited; MY must stay a candidate — a start-anchored `to=` LIKE
    // or an unanchored key match would mark MY used and silently drop it.
    seedSecret("A", "MY");
    seedSecret("A", "MYKEY");
    seedAudit(daysAgoIso(5), "secret_edited", {
      key: "MYKEY",
      details: "from=A|MYKEY to=A|MYKEY value_changed=true",
    });
    const r = await post(admin);
    expect(candidatePairs(r)).toEqual(["A/MY"]);
  });

  it("marks every key of a folder renamed INTO F as used (rev-1 M3 regression)", async () => {
    seedSecret("NEWF", "SURVIVOR");
    seedAudit(daysAgoIso(5), "folder_renamed", { details: "OLDF -> NEWF (3 secrets)" });
    const r = await post(admin);
    expect(candidatePairs(r)).toEqual([]);
  });

  it("never counts export_env, secret_updated or the sweep's own rows", async () => {
    seedSecret("A", "EXPORTED_BUT_UNUSED");
    seedSecret("A", "UPDATED_BUT_UNUSED");
    seedSecret("A", "SWEEP_READ");
    seedAudit(daysAgoIso(5), "export_env", { details: "folders=A" });
    seedAudit(daysAgoIso(5), "secret_updated", {
      key: "UPDATED_BUT_UNUSED",
      details: "folder=A",
    });
    seedAudit(daysAgoIso(5), "get_secret", {
      key: "SWEEP_READ",
      details: "folder=A",
      token: "sweep",
    });
    const r = await post(admin);
    expect(candidatePairs(r).sort()).toEqual([
      "A/EXPORTED_BUT_UNUSED",
      "A/SWEEP_READ",
      "A/UPDATED_BUT_UNUSED",
    ]);
  });

  it("ignores usage outside the window", async () => {
    seedSecret("A", "OLD_READ");
    seedAudit(daysAgoIso(91), "get_secret", { key: "OLD_READ", details: "folder=A" });
    const r = await post(admin);
    expect(candidatePairs(r)).toEqual(["A/OLD_READ"]);
  });
});

// ── Exemptions (§4 + reel directive) ─────────────────────────────────────────

describe("exemptions", () => {
  it("never names NOTION_CACHE_* — aggregate count only (user directive)", async () => {
    seedSecret("A", "NOTION_CACHE_PAGE_X");
    seedSecret("A", "NOTION_CACHE_PAGE_Y");
    seedSecret("A", "NOTION_CACHE_READ");
    seedAudit(daysAgoIso(5), "get_secret", {
      key: "NOTION_CACHE_READ",
      details: "folder=A",
    });
    const r = await post(admin);
    expect(r.body.protected_inactive).toBe(2);
    expect(JSON.stringify(r.body)).not.toContain("NOTION_CACHE_PAGE");
  });

  it("keeps protected prefixes and exact keys out of the candidates", async () => {
    seedSecret("Root", "PIPELINE_RUNNER_API_TOKEN");
    seedSecret("monitoring", "DISCORD_WEBHOOK_URL");
    seedSecret("Root", "SECRET_MANAGER_SWEEP_TOKEN");
    const r = await post(admin);
    expect(candidatePairs(r)).toEqual([]);
    expect(r.body.protected).toBe(3);
  });

  it("protects every reel variant — folder names (user directive 2026-12-28)", async () => {
    seedSecret("reel-drop", "ANYTHING"); // live folder name
    seedSecret("Reel_Drop", "ANYTHING"); // underscore + case variant
    seedSecret("REEL-DROP-OLD", "ANYTHING"); // hyphen variant, derivative suffix
    seedSecret("reelinsights", "ANYTHING"); // separator-less variant
    const r = await post(admin);
    expect(candidatePairs(r)).toEqual([]);
    expect(r.body.scanned).toBe(0); // opted-out folders are not even scanned
  });

  it("protects every reel variant — key names in any folder (user directive)", async () => {
    seedSecret("A", "REEL_DROP_API_TOKEN"); // case-sensitive prefix mechanism
    seedSecret("A", "reel_drop_master"); // case-insensitive token mechanism
    seedSecret("B", "ReelInsightsThing"); // separator-less + mixed case
    seedSecret("B", "REEL_INSIGHTS_X"); // case-sensitive prefix mechanism
    const r = await post(admin);
    expect(candidatePairs(r)).toEqual([]);
    expect(r.body.protected).toBe(4);
  });

  it("skips keys inside the grace window", async () => {
    seedSecret("A", "FRESH", daysAgoIso(5));
    seedSecret("A", "OLD_ENOUGH", daysAgoIso(31));
    const r = await post(admin);
    expect(candidatePairs(r)).toEqual(["A/OLD_ENOUGH"]);
    expect(r.body.grace_skipped).toBe(1);
  });

  it("honours an operator-added folder opt-out", async () => {
    db.db.close();
    build({ optOutFolders: ["SECRET_HOLDER"] });
    seedSecret("SECRET_HOLDER", "HIDDEN");
    seedSecret("A", "VISIBLE");
    const r = await post(admin);
    expect(candidatePairs(r)).toEqual(["A/VISIBLE"]);
    expect(r.body.scanned).toBe(1);
  });

  it("a scoped token never sees candidates outside its scope", async () => {
    seedSecret("A", "IN_SCOPE");
    seedSecret("B", "OUT_OF_SCOPE");
    const r = await post(scopedA);
    expect(r.status).toBe(200);
    expect(candidatePairs(r)).toEqual(["A/IN_SCOPE"]);
    expect(r.body.scanned).toBe(1);
  });
});

// ── Coverage gate + sanity ───────────────────────────────────────────────────

describe("coverage gate", () => {
  it("downgrades to report while the window is only partly covered", async () => {
    // The filler rows sit at NOW-5d: the oldest audit row is far newer than
    // NOW-90d, so the window is only partly covered. Report mode stays report
    // (nothing to downgrade) — the marker stays untouched either way.
    seedSecret("A", "STALE");
    const r = await post(admin);
    expect(r.status).toBe(200);
    expect(r.body.mode_used).toBe("report");
    expect(r.body.downgrade_reason).toBeNull();
    expect(r.body.coverage.sufficient).toBe(false);
    expect(markedCount()).toBe(0);
  });

  it("an action mode downgrades to report with the reason while coverage is short", async () => {
    db.db.close();
    build({ mode: "quarantine" });
    seedSecret("A", "STALE");
    const r = await post(admin);
    expect(r.body.mode_configured).toBe("quarantine"); // directive 2: mode switched
    expect(r.body.mode_used).toBe("report");
    expect(r.body.downgrade_reason).toBe("coverage_insufficient");
    expect(r.body.coverage.sufficient).toBe(false);
    expect(markedCount()).toBe(0);
  });

  it("normalizes legacy-format timestamps in the coverage comparison (rev-1 m1)", async () => {
    db.db.close();
    build({ mode: "quarantine" });
    // windowStart = NOW-90d = 2030-03-17T10:30:00.000Z. A legacy-format row
    // ("YYYY-MM-DD HH:MM:SS") 3.5 hours NEWER than the window start must NOT
    // count as full coverage: the raw string compare read ' ' < 'T' and flipped
    // sufficient hours early.
    db.db
      .prepare(
        "INSERT INTO audit_logs (timestamp, token_name, action, key_name, status, ip_address, details) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run("2030-03-17 14:00:00", "ci", "list_keys", null, "ok", "127.0.0.1", null);
    seedSecret("A", "STALE");
    const r = await post(admin);
    expect(r.body.coverage.sufficient).toBe(false);
    expect(r.body.mode_used).toBe("report");
    expect(r.body.downgrade_reason).toBe("coverage_insufficient");
    expect(markedCount()).toBe(0);
  });

  it("a legacy-format row exactly at the boundary makes coverage sufficient", async () => {
    db.db.close();
    build({ mode: "quarantine" });
    seedAudit("2030-03-17 10:30:00", "list_keys"); // == windowStart, legacy format
    seedSecret("A", "STALE");
    const r = await post(admin);
    expect(r.body.coverage.sufficient).toBe(true);
    expect(r.body.mode_used).toBe("quarantine");
  });

  it("lets configured quarantine act once the audit log spans the full window", async () => {
    db.db.close();
    build({ mode: "quarantine" });
    seedCoverage();
    seedSecret("A", "STALE");
    const r = await post(admin);
    expect(r.body.coverage.sufficient).toBe(true);
    expect(r.body.mode_used).toBe("quarantine");
    expect(r.body.quarantined.total).toBe(1);
    const row = db.getSecret("A", "STALE");
    expect(row).not.toBeNull(); // STILL at the original path (marker, not a move)
    expect(row.quarantined_at).not.toBeNull();
  });

  it("500s (zero mutations) when the window holds fewer than the sanity floor", async () => {
    db.db.exec("DELETE FROM audit_logs WHERE action = 'list_keys'");
    seedSecret("A", "STALE");
    const r = await post(admin);
    expect(r.status).toBe(500);
    expect(r.body.detail).toBe("sweep_failed");
    expect(r.body.reason).toBe("audit_sanity_low");
    expect(db.getSecret("A", "STALE")).not.toBeNull();
  });
});

// ── Quarantine stage (marker semantics; user directive 2026-12-28) ───────────

describe("quarantine mode", () => {
  beforeEach(() => {
    db.db.close();
    build({ mode: "quarantine" });
    seedCoverage();
    clock.ms = NOW_MS;
  });

  it("marks a candidate without moving it — GET, list and export still work", async () => {
    seedSecret("A", "MOVE_ME");
    const r = await post(admin);
    expect(r.status).toBe(200);
    expect(r.body.quarantined.total).toBe(1);
    expect(r.body.quarantined.items[0]).toEqual({
      folder: "A",
      key: "MOVE_ME",
      quarantined_at: daysAgoIso(0),
    });
    // NON-BREAKING: the key stays at its original folder/key.
    const row = db.getSecret("A", "MOVE_ME");
    expect(row).not.toBeNull();
    expect(row.quarantined_at).toBe(daysAgoIso(0));
    // GET /api/secrets/A/MOVE_ME behaves exactly like a normal key.
    const got = await request(app)
      .get("/api/secrets/A/MOVE_ME")
      .set(bearer(admin));
    expect(got.status).toBe(200);
    expect(got.body.folder).toBe("A");
    // list_keys still shows it.
    const listed = await request(app).get("/api/secrets").set(bearer(admin));
    expect(listed.body.keys.some((k) => k.folder === "A" && k.key === "MOVE_ME")).toBe(true);
    // The bulk export still includes it.
    const exported = await request(app)
      .get("/api/exports")
      .set({ "X-API-Key": admin });
    expect(exported.status).toBe(200);
    expect(exported.text).toContain("MOVE_ME");
    // The quarantine wrote its own audit row.
    const rows = db.listAuditLogs({ action: "sweep_quarantined", limit: 5 });
    expect(rows[0].key_name).toBe("MOVE_ME");
    expect(rows[0].details).toBe(`folder=A quarantined_at=${daysAgoIso(0)}`);
  });

  it("is idempotent: a second run marks nothing new and reports the current set", async () => {
    seedSecret("A", "ONCE");
    expect((await post(admin)).body.quarantined.total).toBe(1);
    const r2 = await post(admin);
    expect(r2.body.quarantined.total).toBe(0);
    expect(r2.body.candidates.total).toBe(0);
    expect(r2.body.quarantined_current.total).toBe(1);
    expect(r2.body.quarantined_current.items[0].key).toBe("ONCE");
  });

  it("respects maxMoves and reports the excess as capped", async () => {
    db.db.close();
    build({ mode: "quarantine", maxMoves: 2 });
    seedCoverage();
    seedSecret("A", "ONE");
    seedSecret("A", "TWO");
    seedSecret("A", "THREE");
    const r = await post(admin);
    expect(r.body.quarantined.total).toBe(2);
    expect(r.body.capped).toBe(true);
    expect(r.body.skipped).toBe(1);
    // Alphabetical candidates (ONE, THREE, TWO): the first two are marked, TWO stays.
    expect(db.getSecret("A", "TWO").quarantined_at).toBeNull();
  });

  it("a scoped token can mark keys inside its own scope (marker is metadata)", async () => {
    seedSecret("A", "IN_SCOPE_STALE");
    const r = await post(scopedA); // scope "A"
    expect(r.body.mode_used).toBe("quarantine");
    expect(r.body.quarantined.total).toBe(1);
    expect(db.getSecret("A", "IN_SCOPE_STALE").quarantined_at).not.toBeNull();
  });
});

// ── Auto-restore (un-quarantine on usage; user directive #3) ─────────────────

describe("auto-restore", () => {
  it("un-quarantines a key used WHILE quarantined and never deletes it", async () => {
    db.db.close();
    build({ mode: "delete" });
    seedCoverage();
    // Marked 40 days ago; a consumer read it 10 days ago (after the marker).
    seedQuarantined("A", "REVIVED", 40);
    seedAudit(daysAgoIso(10), "get_secret", { key: "REVIVED", details: "folder=A" });
    const r = await post(admin);
    expect(r.body.mode_used).toBe("delete");
    expect(r.body.un_quarantined.total).toBe(1);
    expect(r.body.un_quarantined.items[0]).toEqual({ folder: "A", key: "REVIVED", reason: "used" });
    expect(r.body.delete_candidates.total).toBe(0);
    expect(r.body.deleted.total).toBe(0);
    const row = db.getSecret("A", "REVIVED");
    expect(row).not.toBeNull();
    expect(row.quarantined_at).toBeNull(); // marker cleared — live again
    const rows = db.listAuditLogs({ action: "sweep_unquarantined", limit: 5 });
    expect(rows[0].details).toBe("folder=A reason=used");
  });

  it("a FAILED read (missing) while quarantined also restores the key", async () => {
    db.db.close();
    build({ mode: "delete" });
    seedCoverage();
    seedQuarantined("A", "STILL_ASKED", 40);
    seedAudit(daysAgoIso(3), "get_secret", {
      key: "STILL_ASKED",
      status: "missing",
      details: "folder=A",
    });
    const r = await post(admin);
    expect(r.body.un_quarantined.total).toBe(1);
    expect(db.getSecret("A", "STILL_ASKED").quarantined_at).toBeNull();
  });

  it("restores in report mode too — the safe direction needs no mode gate", async () => {
    seedQuarantined("A", "REVIVED", 40);
    seedAudit(daysAgoIso(2), "get_secret", { key: "REVIVED", details: "folder=A" });
    const r = await post(admin); // default report mode
    expect(r.body.mode_used).toBe("report");
    expect(r.body.un_quarantined.total).toBe(1);
    expect(db.getSecret("A", "REVIVED").quarantined_at).toBeNull();
  });

  it("restores a marked key that later fell under a protection (safe direction)", async () => {
    db.db.close();
    build({ mode: "delete" });
    seedCoverage();
    seedQuarantined("A", "REEL_DROP_LATE_RULE", 40); // no usage at all
    const r = await post(admin);
    expect(r.body.un_quarantined.total).toBe(1);
    expect(r.body.un_quarantined.items[0].reason).toBe("protected");
    expect(r.body.deleted.total).toBe(0);
    expect(db.getSecret("A", "REEL_DROP_LATE_RULE").quarantined_at).toBeNull();
  });

  it("keeps a key quarantined when its only usage predates the marker", async () => {
    db.db.close();
    build({ mode: "delete" });
    seedCoverage();
    // Marked 40d ago; the last read was 50d ago — BEFORE the marker. (The sweep
    // itself could never produce this fixture — it only marks keys with no
    // in-window usage — but the behavior is the safe one: the in-window read
    // still counts, so the key is RESTORED, not deleted.)
    seedQuarantined("A", "PRE_MARK_USE", 40);
    seedAudit(daysAgoIso(50), "get_secret", { key: "PRE_MARK_USE", details: "folder=A" });
    const r = await post(admin);
    expect(r.body.un_quarantined.total).toBe(1);
    expect(r.body.deleted.total).toBe(0);
  });
});

// ── Delete stage ─────────────────────────────────────────────────────────────

describe("delete mode", () => {
  beforeEach(() => {
    db.db.close();
    build({ mode: "delete" });
    seedCoverage();
    clock.ms = NOW_MS;
  });

  it("deletes an aged, unused quarantine marker behind a REAL fresh snapshot", async () => {
    seedQuarantined("A", "AGED", 40);
    const r = await post(admin);
    expect(r.status).toBe(200);
    expect(r.body.snapshot_fresh).toBe(true);
    expect(r.body.deleted.total).toBe(1);
    expect(db.getSecret("A", "AGED")).toBeNull();
    // The gate wrote a verified snapshot for today's UTC slot.
    const slot = new Date(NOW_MS).toISOString().slice(0, 10).replace(/-/g, "");
    expect(fs.existsSync(path.join(backupDir, `secrets-${slot}.db`))).toBe(true);
    const rows = db.listAuditLogs({ action: "secret_deleted", limit: 5 });
    expect(rows[0].key_name).toBe("AGED");
    expect(rows[0].token_name).toBe("admin");
    expect(rows[0].details).toBe("folder=A"); // rev-1 m2: folder stays forensics-recoverable
  });

  it("dry_run projects the delete set and the cap without touching anything", async () => {
    db.db.close();
    build({ mode: "delete", maxDeletes: 1 });
    seedCoverage();
    seedQuarantined("A", "AGED_ONE", 40);
    seedQuarantined("A", "AGED_TWO", 40);
    const r = await post(admin, { dry_run: true });
    expect(r.status).toBe(200);
    expect(r.body.dry_run).toBe(true);
    expect(r.body.delete_candidates.total).toBe(2);
    expect(r.body.capped).toBe(true); // rev-1 m3: cap projected in dry-run too
    expect(r.body.deleted.total).toBe(0);
    expect(r.body.snapshot_reason).toBe("dry_run");
    expect(db.getSecret("A", "AGED_ONE")).not.toBeNull();
    expect(db.getSecret("A", "AGED_TWO")).not.toBeNull();
  });

  it("never deletes when the daily snapshot is mid-flight (inflight pre-check)", async () => {
    seedQuarantined("A", "AGED", 40);
    fs.writeFileSync(path.join(backupDir, INFLIGHT), "");
    const r = await post(admin);
    expect(r.body.snapshot_busy).toBe(true);
    expect(r.body.snapshot_fresh).toBe(false);
    expect(r.body.snapshot_reason).toBe("snapshot_busy");
    expect(r.body.deleted.total).toBe(0);
    expect(r.body.skipped).toBe(1);
    expect(db.getSecret("A", "AGED")).not.toBeNull();
  });

  it("never deletes when ensureLocalSnapshot throws", async () => {
    db.db.close();
    const thrower = () => {
      throw Object.assign(new Error("integrity_failed"), { code: "integrity_failed" });
    };
    build({ mode: "delete" }, { sweepEnsureLocalSnapshot: thrower });
    seedCoverage();
    seedQuarantined("A", "AGED", 40);
    const r = await post(admin);
    expect(r.body.snapshot_fresh).toBe(false);
    expect(r.body.snapshot_reason).toBe("integrity_failed");
    expect(r.body.deleted.total).toBe(0);
    expect(db.getSecret("A", "AGED")).not.toBeNull();
  });

  it("respects maxDeletes", async () => {
    db.db.close();
    build({ mode: "delete", maxDeletes: 1 });
    seedCoverage();
    seedQuarantined("A", "ONE", 40);
    seedQuarantined("A", "TWO", 40);
    const r = await post(admin);
    expect(r.body.deleted.total).toBe(1);
    expect(r.body.capped).toBe(true);
    expect(r.body.delete_candidates.total).toBe(2);
    expect(markedCount()).toBe(1);
  });

  it("never deletes a young marker (min quarantine age)", async () => {
    seedQuarantined("A", "YOUNG", 5);
    const r = await post(admin);
    expect(r.body.deleted.total).toBe(0);
    expect(r.body.delete_candidates.total).toBe(0);
    expect(r.body.quarantined_current.total).toBe(1);
    expect(db.getSecret("A", "YOUNG")).not.toBeNull();
  });

  it("refuses to delete when backups are disabled (fail-safe)", async () => {
    db.db.close();
    build({ mode: "delete" }, { noBackup: true });
    seedCoverage();
    seedQuarantined("A", "AGED", 40);
    const r = await post(admin);
    expect(r.body.snapshot_fresh).toBe(false);
    expect(r.body.snapshot_reason).toBe("backups_disabled");
    expect(r.body.deleted.total).toBe(0);
    expect(db.getSecret("A", "AGED")).not.toBeNull();
  });
});
