// Internal maintenance endpoint: POST /api/maintenance/unused-secrets-sweep —
// the weekly unused-secret sweep triggered by pipeline-runner (cron, Mon 04:00
// IST). The vault binds 127.0.0.1 only and nginx denies /api/maintenance/
// publicly, so the only callers are the runner (shared docker network) and
// localhost.
//
// USER DIRECTIVE 2026-12-28 — quarantine is NON-BREAKING (deviation from plan
// §5's folder-move design): a quarantined key is NOT moved. It keeps its
// folder, key name and value; GET /api/secrets/<folder>/<key>, exports,
// folder-scoped tokens and analytics treat it exactly like a normal key.
// Quarantine is a metadata marker (`secrets.quarantined_at`, additive column)
// that only the sweep's own stages read.
//
// Mode ladder (env SECRET_MANAGER_SWEEP_MODE, default `report`):
//   report     — compute + return; the ONLY mutation is the auto-restore below.
//   quarantine — mark each actionable candidate `quarantined_at = now` (capped).
//   delete     — hard-delete only keys whose quarantine marker is at least
//                MIN_QUARANTINE_DAYS old AND which show no usage since the
//                marker (and none in the 90-day window), capped, each delete +
//                its audit row in ONE transaction, only behind a fresh local
//                snapshot (the pre-delete gate below).
//
// Auto-restore (user directive #3, runs in EVERY non-dry-run mode): a
// quarantined key that shows usage since its marker — or any usage inside the
// 90-day window — is UN-QUARANTINED automatically and reported; it stays live
// and is never deleted by the sweep.
//
// The pre-delete snapshot gate fails safe in every interleaving with the daily
// 22:30-UTC backup:
//   1. `<backup-dir>/.inflight.tmp` present ⇒ the daily snapshot is mid-flight;
//      delete nothing, report `snapshot_busy`. (cleanInflight is an unconditional
//      rm of inflight+sidecars, so calling ensureLocalSnapshot blind could kill
//      the daily run — the pre-check is load-bearing.)
//   2. Otherwise force `ensureLocalSnapshot` for the CURRENT UTC-date slot: it
//      reuses only an already-verified same-slot file and otherwise creates a
//      fresh one (backup → verify → rename). On any throw ⇒ delete nothing,
//      report `snapshot_fresh: false`.
// A `snapshot_busy` skip is the EXPECTED steady state on weeks the sweep lands
// while the daily snapshot is still mid-flight (both target Sun 22:30 UTC): it
// is self-healing — next Monday retries — and is not an alert condition.
//
// Coverage gate (quarantine + delete marking): the sweep may only act once the
// audit log spans the full 90-day window (`MIN(timestamp) <= now − unused_days`);
// otherwise it downgrades to report (`coverage_insufficient`). With retention =
// 90 d the oldest surviving row tracks the prune cutoff, so this flips
// sufficient from ~2027-01-02 for the live vault (history starts 2026-10-04).
//
// Blast radius = the calling token's scope: keys outside `req.auth.scope` are
// untouchable even if config changes. Rows written by the sweep's own token
// never count as usage, so the sweep can never self-justify. No secret VALUE is
// ever read, returned or logged here — candidates are names only.
import fs from "node:fs";
import path from "node:path";

import { Router } from "express";

import { SWEEP_DEFAULTS } from "../config.js";
import { scopeAllowsFolder } from "../utils.js";
import { INFLIGHT, ensureLocalSnapshot } from "../backup/snapshot.js";
import { slotName } from "../backup/schedule.js";
import { EDIT_TO_REGEX, RENAME_REGEX } from "./analytics.js";

const DAY_MS = 24 * 60 * 60 * 1000;
// Sanity floor for the usage window (live vault holds ~100 k rows): a window
// this thin means the audit log is empty/pruned/misconfigured and a usage
// verdict would be garbage — fail loudly instead of sweeping on no evidence.
const MIN_AUDIT_ROWS = 1000;
// Response lists at most this many candidate names (the run log is the record;
// the full set is always counted).
const MAX_LISTED = 200;
// get_secret error rows carry this suffix after the folder (routes/secrets.js).
const DECRYPT_FAIL_SUFFIX = " Decrypt failure";
const pairKey = (folder, key) => `${folder}\u0000key:${key}`;

// Modes the ladder accepts; anything else degrades to report (config also
// validates this at parse time — this is the router-side backstop).
const SWEEP_MODES = ["report", "quarantine", "delete"];

/**
 * USER DIRECTIVE 2026-12-28 (reel protection): normalize a name for the
 * case-insensitive, separator-insensitive reel matching — "reel-drop",
 * "reel_drop", "Reel Drop" and "REELDROP" all normalize to "reeldrop".
 */
const normalizeToken = (s) => String(s ?? "").toLowerCase().replace(/[\s_-]+/g, "");

/** "Folder/KEY" → pair key, or null when the entry is malformed. */
function parseProtectedKey(entry) {
  const slash = typeof entry === "string" ? entry.indexOf("/") : -1;
  if (slash <= 0 || slash === entry.length - 1) return null;
  return pairKey(entry.slice(0, slash), entry.slice(slash + 1));
}

/** Legacy migrated rows may hold "YYYY-MM-DD HH:MM:SS" (UTC, no zone). */
function parseTimestampMs(raw) {
  if (typeof raw !== "string" || !raw) return NaN;
  const normalized = raw.replace(" ", "T");
  return Date.parse(/[Zz]|[+-]\d\d:\d\d$/.test(normalized) ? normalized : `${normalized}Z`);
}

const pushEvent = (map, k, ts) => {
  const arr = map.get(k);
  if (arr) arr.push(ts);
  else map.set(k, [ts]);
};
const anySince = (arr, sinceMs) => arr !== undefined && arr.some((ts) => ts >= sinceMs);

/**
 * Time-aware usage evidence over the fetched rows. Matches the plan §3 strict
 * definition — a subset of the analytics hint by design (the hint stays the
 * cross-check): export_env is NOT usage (details carry folder-level
 * attribution only — per-key attribution is NOT derivable, F2; deploy-time
 * consumption is instead covered by the protected-prefix layer, since
 * vps-deploy consumes keys by grepping the service prefix), and neither are
 * list_keys, secret_created/updated/deleted, auth/authz/rate_limit or token_*
 * rows.
 *
 * What counts as usage of (folder F, key K), with the row's OWN timestamp:
 *  - get_secret with ANY status: `ok` is a read; `missing`/`error` are FAILED
 *    read attempts, which still prove a live consumer asking for the key — a
 *    key something keeps trying to read must never be swept (defensive).
 *    Legacy rows with NULL details count by key name alone (any folder),
 *    exactly like the analytics hint; current rows carry
 *    `details = folder=<F>`, optionally with the ` Decrypt failure` suffix on
 *    error rows, which is recovered here so failed reads count too.
 *  - ok secret_edited whose to=(F,K) parses via the ANCHORED EDIT_TO_REGEX
 *    (rename/move/value-replace). The details START with `from=`, so only the
 *    end-anchored parser can match — it captures the exact key with no prefix
 *    over-match.
 *  - ok folder_renamed INTO F: rename continuity — a folder renamed inside the
 *    evidence horizon leaves its pre-rename get_secret rows under the old
 *    folder name, which never match the new one, so every ok rename INTO F
 *    marks ALL keys of F used (same treatment as the analytics hint).
 */
function buildUsageEvidence(rows) {
  const legacy = new Map(); // key name → [ts] (legacy NULL details)
  const pairs = new Map(); // (folder,key) → [ts] (get_secret + edits)
  const renamed = new Map(); // folder → [ts] (ok renames INTO the folder)

  for (const { timestamp, action, status, key_name: keyName, details } of rows) {
    const ts = parseTimestampMs(timestamp);
    if (!Number.isFinite(ts)) continue;
    if (action === "get_secret") {
      if (keyName === null) continue;
      if (details === null) {
        pushEvent(legacy, keyName, ts);
      } else if (details.startsWith("folder=")) {
        let folder = details.slice("folder=".length);
        if (folder.endsWith(DECRYPT_FAIL_SUFFIX)) {
          folder = folder.slice(0, -DECRYPT_FAIL_SUFFIX.length);
        }
        if (folder) pushEvent(pairs, pairKey(folder, keyName), ts);
      }
    } else if (action === "secret_edited" && status === "ok") {
      const m = EDIT_TO_REGEX.exec(details || "");
      if (m) pushEvent(pairs, pairKey(m[1], m[2]), ts);
    } else if (action === "folder_renamed" && status === "ok") {
      const m = RENAME_REGEX.exec(details || "");
      if (m && m[2]) pushEvent(renamed, m[2], ts);
    }
  }

  /**
   * Was (folder, key) used at or after `sinceMs`? `sinceMs` is the window
   * start for candidacy and the later of the quarantine marker / window start
   * for the auto-restore and delete gates.
   */
  return (folder, key, sinceMs) =>
    anySince(legacy.get(key), sinceMs) ||
    anySince(pairs.get(pairKey(folder, key)), sinceMs) ||
    anySince(renamed.get(folder), sinceMs);
}

const listItems = (items, map) => items.slice(0, MAX_LISTED).map(map);

/**
 * Router for POST /api/maintenance/unused-secrets-sweep.
 * `opts.sweep` is the parsed sweep config (config.parseSweepSettings, plus
 * backupDir wired in app.js); `opts.dbPath` the live DB path (the snapshot
 * gate copies it); `opts.now` is an injectable clock (tests);
 * `opts.ensureLocalSnapshot` replaces the real snapshot fn (failure tests).
 */
export function createMaintenanceRouter(
  db,
  { requireAuth, requireWriteAccess, writeAudit },
  opts = {},
) {
  const sweepCfg = { ...SWEEP_DEFAULTS, ...(opts.sweep ?? {}) };
  const now = opts.now ?? (() => Date.now());
  const ensureSnapshot = opts.ensureLocalSnapshot ?? ensureLocalSnapshot;
  const router = Router();

  // In-process singleflight on top of the runner's overlap:skip: two
  // concurrent sweeps must never double-act against the same candidates.
  let running = false;

  router.post(
    "/unused-secrets-sweep",
    requireAuth,
    requireWriteAccess,
    async (req, res) => {
      if (running) {
        writeAudit(req, {
          action: "sweep_run",
          status: "error",
          tokenName: req.auth.name,
          details: "already_running",
        });
        return res.status(409).json({ detail: "sweep already running" });
      }
      running = true;
      try {
        await runSweep(req, res);
      } catch (err) {
        // Unexpected failure. Zero mutations is guaranteed only before the
        // action phase; once actions started, the successful ones are audited
        // and reversible — report them honestly and page FAIL (500).
        const reason = err?.code || err?.name || "sweep_failed";
        console.error(`sweep failed: ${reason}`);
        writeAudit(req, {
          action: "sweep_run",
          status: "error",
          tokenName: req.auth.name,
          details: `reason=${reason}`,
        });
        if (!res.headersSent) {
          return res.status(500).json({ detail: "sweep_failed", reason });
        }
      } finally {
        running = false;
      }
    },
  );

  async function runSweep(req, res) {
    const startedMs = now();
    const body =
      req.body && typeof req.body === "object" && !Array.isArray(req.body)
        ? req.body
        : {};
    const dryRun = body.dry_run === true;

    const nowMs = now();
    const untilIso = new Date(nowMs).toISOString();
    const windowStartMs = nowMs - sweepCfg.unusedDays * DAY_MS;
    const windowStartIso = new Date(windowStartMs).toISOString();

    // ── Sanity (read-only; zero mutations on failure) ───────────────────────
    const rowCount = Number(db.countAuditRows(windowStartIso, untilIso));
    if (!Number.isFinite(rowCount) || rowCount < MIN_AUDIT_ROWS) {
      writeAudit(req, {
        action: "sweep_run",
        status: "error",
        tokenName: req.auth.name,
        details: "audit_sanity_low",
      });
      return res
        .status(500)
        .json({ detail: "sweep_failed", reason: "audit_sanity_low" });
    }

    // ── Secrets + evidence ──────────────────────────────────────────────────
    const all = db.sweepSecrets(); // folder, key, created_at, quarantined_at
    // Evidence must reach back to the OLDEST quarantine marker (the
    // auto-restore compares usage against the marker, which can predate the
    // 90-day window after a long report phase).
    let evidenceSinceMs = windowStartMs;
    for (const secret of all) {
      if (secret.quarantined_at == null) continue;
      const markedMs = parseTimestampMs(secret.quarantined_at);
      if (Number.isFinite(markedMs) && markedMs < evidenceSinceMs) {
        evidenceSinceMs = markedMs;
      }
    }
    const wasUsed = buildUsageEvidence(
      db.sweepAuditEvidence(
        new Date(evidenceSinceMs).toISOString(),
        untilIso,
        sweepCfg.selfTokenName,
      ),
    );

    // ── Protection layers ───────────────────────────────────────────────────
    const optOut = sweepCfg.optOutFolders;
    const optOutNormalized = optOut.map(normalizeToken);
    const prefixes = sweepCfg.protectedPrefixes;
    const directivePrefixes = sweepCfg.directivePrefixes;
    const keyTokens = sweepCfg.protectedKeyTokens.map(normalizeToken);
    const protectedPairs = new Set(
      sweepCfg.protectedKeys.map(parseProtectedKey).filter(Boolean),
    );
    // Folder opt-out: exact name, or case/separator-insensitive prefix — the
    // reel protection must match reel-drop / reel_drop / Reel Drop alike
    // (user directive 2026-12-28). Errs safe: it can only ever skip MORE.
    const folderOptedOut = (folder) =>
      optOut.includes(folder) ||
      optOutNormalized.some((t) => t && normalizeToken(folder).startsWith(t));
    // Key protection beyond the case-sensitive prefixes: normalized
    // case/separator-insensitive token prefixes (reeldrop/reelinsights).
    const keyProtected = (key) =>
      prefixes.some((p) => key.startsWith(p)) ||
      keyTokens.some((t) => t && normalizeToken(key).startsWith(t));

    // ── Classification ──────────────────────────────────────────────────────
    const candidates = []; // unmarked, unused, unprotected → quarantine marks these
    const stillQuarantined = []; // marked, still unused, awaiting the age gate
    const restore = []; // marked keys with usage → auto-un-quarantine
    let scanned = 0;
    let protectedInactive = 0; // directive-exempt (NOTION_CACHE_*), aggregate only
    let protectedCount = 0;
    let graceSkipped = 0;

    for (const secret of all) {
      if (!scopeAllowsFolder(req.auth.scope, secret.folder)) continue;
      if (folderOptedOut(secret.folder)) continue;
      scanned += 1;
      const pair = pairKey(secret.folder, secret.key);
      const markedMs =
        secret.quarantined_at == null ? null : parseTimestampMs(secret.quarantined_at);
      const marked = Number.isFinite(markedMs);
      const directiveHit = directivePrefixes.some((p) =>
        secret.key.startsWith(p),
      );
      const usedSince = marked
        ? Math.min(windowStartMs, markedMs)
        : windowStartMs;
      const used = wasUsed(secret.folder, secret.key, usedSince);

      if (directiveHit) {
        // User directive 2026-12-28: NOTION_CACHE_* is never flagged and never
        // named — counted only in aggregate. A stale marker on one (protection
        // added after it was quarantined) is restored.
        if (marked) restore.push({ secret, reason: "protected" });
        else if (!used) protectedInactive += 1;
        continue;
      }
      if (keyProtected(secret.key) || protectedPairs.has(pair)) {
        if (marked) restore.push({ secret, reason: "protected" });
        else if (!used) protectedCount += 1;
        continue;
      }
      if (used) {
        if (marked) restore.push({ secret, reason: "used" });
        continue;
      }
      if (marked) {
        stillQuarantined.push(secret);
        continue;
      }
      const createdMs = parseTimestampMs(secret.created_at);
      if (Number.isFinite(createdMs) && createdMs > nowMs - sweepCfg.graceDays * DAY_MS) {
        graceSkipped += 1;
        continue;
      }
      candidates.push(secret);
    }

    const response = {
      mode_used: "report",
      // The configured mode, reported alongside mode_used so a coverage-gated
      // downgrade is visible in the run log (mode_used shows the EFFECTIVE
      // mode; this shows what the operator asked for).
      mode_configured: sweepCfg.mode,
      dry_run: dryRun,
      window: { start: windowStartIso, end: untilIso, days: sweepCfg.unusedDays },
      coverage: { sufficient: null, oldest_audit: null, audit_rows: rowCount },
      scanned,
      candidates: {
        total: candidates.length,
        items: listItems(candidates, (s) => ({
          folder: s.folder,
          key: s.key,
          created_at: s.created_at,
        })),
      },
      quarantined: { total: 0, items: [] }, // marked THIS run
      quarantined_current: {
        total: stillQuarantined.length,
        items: listItems(stillQuarantined, (s) => ({
          folder: s.folder,
          key: s.key,
          quarantined_at: s.quarantined_at,
        })),
      },
      un_quarantined: { total: 0, items: [] }, // auto-restored (or projected)
      delete_candidates: { total: 0, items: [] },
      deleted: { total: 0, items: [] },
      protected_inactive: protectedInactive,
      protected: protectedCount,
      grace_skipped: graceSkipped,
      skipped: 0,
      capped: false,
      snapshot_fresh: null,
      snapshot_busy: false,
      snapshot_reason: null,
      downgrade_reason: null,
      duration_ms: 0,
    };

    // ── Auto-restore (every non-dry-run mode; the safe direction) ───────────
    const restoreItems = restore.map(({ secret, reason }) => {
      if (!dryRun) {
        const restoreTx = db.db.transaction(() => {
          if (!db.clearSecretQuarantined(secret.folder, secret.key)) {
            throw new Error("sweep_unquarantine_failed");
          }
          writeAudit(req, {
            action: "sweep_unquarantined",
            status: "ok",
            tokenName: req.auth.name,
            keyName: secret.key,
            details: `folder=${secret.folder} reason=${reason}`,
          });
        });
        restoreTx();
      }
      return { folder: secret.folder, key: secret.key, reason };
    });
    response.un_quarantined = {
      total: restoreItems.length,
      items: listItems(restoreItems, (x) => x),
    };

    // ── Coverage gate + effective mode (quarantine/delete marking only) ────
    const oldestIso = db.oldestAuditTimestamp();
    // Normalize BOTH sides through parseTimestampMs: legacy migrated rows may
    // hold "YYYY-MM-DD HH:MM:SS", whose ' ' sorts below the 'T' of the window
    // start and would flip a raw string comparison hours early on the boundary
    // date (rev-1 m1).
    const oldestMs = parseTimestampMs(oldestIso);
    const coverageOk = Number.isFinite(oldestMs) && oldestMs <= windowStartMs;
    response.coverage = {
      sufficient: coverageOk,
      oldest_audit: oldestIso ?? null,
      audit_rows: rowCount,
    };
    let mode = sweepCfg.mode;
    if (!SWEEP_MODES.includes(mode)) mode = "report";
    if (!coverageOk && mode !== "report") {
      mode = "report";
      response.downgrade_reason = "coverage_insufficient";
    }
    response.mode_used = mode;

    // ── Quarantine stage: mark candidates (capped) ──────────────────────────
    if (mode === "quarantine") {
      // Cap projection is mode-independent: a dry-run reports it too (rev-1 m3).
      if (candidates.length > sweepCfg.maxMoves) response.capped = true;
      if (!dryRun) {
        const acting = candidates.slice(0, sweepCfg.maxMoves);
        const markedNow = new Date(nowMs).toISOString();
        for (const secret of acting) {
          const markTx = db.db.transaction(() => {
            if (!db.markSecretQuarantined(secret.folder, secret.key, markedNow)) {
              throw new Error("sweep_quarantine_failed");
            }
            writeAudit(req, {
              action: "sweep_quarantined",
              status: "ok",
              tokenName: req.auth.name,
              keyName: secret.key,
              details: `folder=${secret.folder} quarantined_at=${markedNow}`,
            });
          });
          markTx();
        }
        response.quarantined = {
          total: acting.length,
          items: listItems(acting, (s) => ({
            folder: s.folder,
            key: s.key,
            quarantined_at: markedNow,
          })),
        };
        response.skipped += candidates.length - acting.length;
      }
    }

    // ── Delete stage: aged, unused-since-marker keys only ───────────────────
    if (mode === "delete") {
      const minAgeCutoffMs = nowMs - sweepCfg.minQuarantineDays * DAY_MS;
      const deletable = stillQuarantined.filter((secret) => {
        const markedMs = parseTimestampMs(secret.quarantined_at);
        return Number.isFinite(markedMs) && markedMs <= minAgeCutoffMs;
      });
      response.delete_candidates = {
        total: deletable.length,
        items: listItems(deletable, (s) => ({
          folder: s.folder,
          key: s.key,
          quarantined_at: s.quarantined_at,
        })),
      };
      if (deletable.length > 0) {
        // Cap projection is mode-independent: a dry-run reports it too (rev-1 m3).
        if (deletable.length > sweepCfg.maxDeletes) response.capped = true;
        if (!dryRun) {
          const acted = await runDeleteStage(req, deletable, nowMs, response);
          response.deleted = {
            total: acted.length,
            items: listItems(acted, (s) => ({ folder: s.folder, key: s.key })),
          };
          // Everything deletable but not acted on was skipped (gate refusal or cap).
          response.skipped += deletable.length - acted.length;
        } else {
          response.snapshot_reason = "dry_run";
        }
      }
    }

    response.duration_ms = Math.max(0, now() - startedMs);
    writeAudit(req, {
      action: "sweep_run",
      status: "ok",
      tokenName: req.auth.name,
      details:
        `mode=${response.mode_used} configured=${sweepCfg.mode} dry_run=${dryRun} coverage=${coverageOk ? "ok" : "insufficient"} ` +
        `candidates=${response.candidates.total} quarantined=${response.quarantined.total} ` +
        `unquarantined=${response.un_quarantined.total} deleted=${response.deleted.total} ` +
        `capped=${response.capped} duration_ms=${response.duration_ms}`,
    });
    return res.json(response);
  }

  /**
   * The delete stage behind the pre-delete snapshot gate. Returns the secrets
   * actually deleted; on a gate refusal it deletes nothing and records why in
   * `response.snapshot_*` (the candidates are reported as skipped).
   */
  async function runDeleteStage(req, deletable, nowMs, response) {
    if (!opts.dbPath || !sweepCfg.backupDir) {
      response.snapshot_fresh = false;
      response.snapshot_reason = "backups_disabled";
      return [];
    }
    // Gate 1: the daily snapshot may be mid-flight right now.
    if (fs.existsSync(path.join(sweepCfg.backupDir, INFLIGHT))) {
      response.snapshot_fresh = false;
      response.snapshot_busy = true;
      response.snapshot_reason = "snapshot_busy";
      return [];
    }
    // Gate 2: force a verified snapshot for the current UTC-date slot (reuses a
    // verified same-slot file; creates backup→verify→rename otherwise).
    try {
      await ensureSnapshot(db, {
        dir: sweepCfg.backupDir,
        slot: slotName(new Date(nowMs)),
        dbPath: opts.dbPath,
      });
      response.snapshot_fresh = true;
    } catch (err) {
      response.snapshot_fresh = false;
      response.snapshot_reason = err?.code || "snapshot_failed";
      return [];
    }
    const acting = deletable.slice(0, sweepCfg.maxDeletes);
    const deleted = [];
    for (const secret of acting) {
      const deleteTx = db.db.transaction(() => {
        if (!db.deleteSecret(secret.folder, secret.key)) {
          throw new Error("sweep_delete_failed");
        }
        writeAudit(req, {
          action: "secret_deleted",
          status: "ok",
          tokenName: req.auth.name,
          keyName: secret.key,
          // Folder in the details so post-delete forensics can reconstruct the
          // full address from the audit row alone (rev-1 m2).
          details: `folder=${secret.folder}`,
        });
      });
      deleteTx();
      deleted.push(secret);
    }
    return deleted;
  }

  return router;
}
