// SPDX-License-Identifier: MIT
"use strict";

/**
 * Hardened local native Antigravity conversation database helpers:
 * - Runtime check for `node:sqlite` `backup()` (introduced in Node 22.16.0 / 23.8.0).
 * - Strict SQLite integrity, schema, and cascade_id identity checks.
 * - Migration-exclusive staging first; never touches live DB, WAL/SHM, summaries,
 *   proto cache, annotations, or brain while Antigravity or language_server is running.
 * - Full pre-write backup journal + automatic rollback on any failure.
 * - Hardened offline apply/rollback script with identical safety checks.
 */

const { execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const {
  assertSafeConvId,
  getAgyRoot,
  getBackupsRoot,
  getPendingNativeRoot,
  getSummariesDbPath,
  formatCompactTimestamp,
  sanitizeErrorMessage,
} = require("./config");

const REQUIRED_TABLES = [
  "trajectory_meta",
  "steps",
  "gen_metadata",
  "executor_metadata",
  "trajectory_metadata_blob",
];

function checkNativeSqliteSupport() {
  try {
    const sqlite = require("node:sqlite");
    if (sqlite && typeof sqlite.DatabaseSync === "function" && typeof sqlite.backup === "function") {
      return { supported: true, nodeVersion: process.version, reason: "" };
    }
    return {
      supported: false,
      nodeVersion: process.version,
      reason: `当前 Node.js (${process.version}) 不提供 sqlite.backup()（需 Node.js >= 22.16.0 或 >= 23.8.0），已禁用原生完整迁移，仅保留交接新建模式。`,
    };
  } catch {
    return {
      supported: false,
      nodeVersion: process.version,
      reason: `当前 Node.js (${process.version}) 不支持 node:sqlite（需 Node.js >= 22.16.0 或 >= 23.8.0），已禁用原生完整迁移，仅保留交接新建模式。`,
    };
  }
}

function loadSqlite() {
  const cap = checkNativeSqliteSupport();
  if (!cap.supported) throw new Error(cap.reason);
  return require("node:sqlite");
}

function isPidAlive(pid) {
  const n = Number(pid || 0);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

function isLocalAntigravityRunning(agyRoot = null) {
  const root = agyRoot || getAgyRoot();
  const daemonDir = path.join(root, "daemon");
  if (fs.existsSync(daemonDir)) {
    try {
      for (const name of fs.readdirSync(daemonDir)) {
        if (!/^(hub|ls)_.*\.json$/.test(name)) continue;
        try {
          const info = JSON.parse(fs.readFileSync(path.join(daemonDir, name), "utf8"));
          if (info.pid && isPidAlive(info.pid)) {
            return { running: true, reason: `检测到后台语言服务正在运行（${name}）` };
          }
        } catch {
          // ignore unreadable stale daemon file
        }
      }
    } catch {
      return { running: true, reason: "无法确认后台 daemon 状态，为安全起见仅暂存" };
    }
  }

  // Also scan OS process list so client UI holding DB handles is never missed.
  try {
    if (process.platform === "win32") {
      for (const img of ["Antigravity.exe", "language_server.exe"]) {
        const out = execFileSync("tasklist", ["/FI", `IMAGENAME eq ${img}`, "/NH"], {
          encoding: "utf8",
          windowsHide: true,
          timeout: 4000,
        });
        if (out.toLowerCase().includes(img.toLowerCase())) {
          return { running: true, reason: `检测到 ${img} 正在运行` };
        }
      }
    } else {
      const out = execFileSync("ps", ["-eo", "comm="], {
        encoding: "utf8",
        timeout: 4000,
      });
      if (/^(antigravity|language_server|agy-hub)$/im.test(out)) {
        return { running: true, reason: "检测到 Antigravity 或 language_server 正在运行" };
      }
    }
  } catch {
    return { running: true, reason: "无法完成运行进程检查，为安全起见仅暂存" };
  }
  return { running: false, reason: "" };
}

function canOpenExclusive(filePath) {
  if (!fs.existsSync(filePath)) return true;
  let fd;
  try {
    fd = fs.openSync(filePath, "r+");
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

// ---------- Minimal lossless protobuf wire-format helpers ----------

function readVarint(buf, offset) {
  let shift = 0n;
  let val = 0n;
  let i = offset;
  while (i < buf.length) {
    const b = buf[i++];
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { val, next: i };
    shift += 7n;
    if (shift > 70n) throw new Error("Invalid protobuf varint");
  }
  throw new Error("Truncated protobuf varint");
}

function encodeVarint(num) {
  let v = BigInt(num);
  if (v < 0n) throw new Error("Negative varint unsupported");
  const bytes = [];
  while (true) {
    const b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) bytes.push(b | 0x80);
    else {
      bytes.push(b);
      return Buffer.from(bytes);
    }
  }
}

function parsePbFields(buf) {
  const fields = [];
  let i = 0;
  while (i < buf.length) {
    const start = i;
    const tag = readVarint(buf, i);
    i = tag.next;
    const fieldNumber = Number(tag.val >> 3n);
    const wireType = Number(tag.val & 7n);
    if (wireType === 0) {
      const v = readVarint(buf, i);
      i = v.next;
      fields.push({ fn: fieldNumber, wt: wireType, value: v.val, raw: buf.subarray(start, i) });
    } else if (wireType === 1) {
      if (i + 8 > buf.length) throw new Error("Truncated fixed64");
      const v = buf.subarray(i, i + 8);
      i += 8;
      fields.push({ fn: fieldNumber, wt: wireType, value: v, raw: buf.subarray(start, i) });
    } else if (wireType === 2) {
      const len = readVarint(buf, i);
      i = len.next;
      const n = Number(len.val);
      if (i + n > buf.length) throw new Error("Truncated length-delimited field");
      const v = buf.subarray(i, i + n);
      i += n;
      fields.push({ fn: fieldNumber, wt: wireType, value: v, raw: buf.subarray(start, i) });
    } else if (wireType === 5) {
      if (i + 4 > buf.length) throw new Error("Truncated fixed32");
      const v = buf.subarray(i, i + 4);
      i += 4;
      fields.push({ fn: fieldNumber, wt: wireType, value: v, raw: buf.subarray(start, i) });
    } else {
      throw new Error(`Unsupported protobuf wireType ${wireType}`);
    }
  }
  return fields;
}

function encodePbFieldBytes(fieldNumber, data) {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
  return Buffer.concat([encodeVarint((BigInt(fieldNumber) << 3n) | 2n), encodeVarint(payload.length), payload]);
}

function buildPbFields(fields) {
  return Buffer.concat(
    fields.map((f) => {
      if (f.raw) return f.raw;
      if (f.wt === 2) return encodePbFieldBytes(f.fn, f.value);
      if (f.wt === 0) return Buffer.concat([encodeVarint((BigInt(f.fn) << 3n) | 0n), encodeVarint(f.value)]);
      throw new Error(`Cannot encode wireType ${f.wt} without raw bytes`);
    }),
  );
}

function applyTitlePrefix(title, prefix) {
  const cleanPrefix = String(prefix || "").trim();
  const rawTitle = String(title || "").trim();
  if (!cleanPrefix) return rawTitle;
  const escaped = cleanPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const base = rawTitle.replace(new RegExp(`^(?:${escaped}\\s*)+`), "").trim();
  return base ? `${cleanPrefix} ${base}` : cleanPrefix;
}

function patchRawSummaryTitle(blob, newTitle) {
  if (!blob || !blob.length || !newTitle) return blob;
  try {
    const titleBuf = Buffer.from(String(newTitle), "utf8");
    const fields = parsePbFields(blob);
    let hasF1 = false;
    const next = [];
    for (const f of fields) {
      if (f.fn === 1 && f.wt === 2) {
        hasF1 = true;
        next.push({ fn: 1, wt: 2, value: titleBuf, raw: null });
      } else if (f.fn === 15 && f.wt === 2) {
        try {
          const sub = parsePbFields(f.value);
          let hasSubTitle = false;
          const nextSub = sub.map((sf) => {
            if (sf.fn === 1 && sf.wt === 2) {
              hasSubTitle = true;
              return { fn: 1, wt: 2, value: titleBuf, raw: null };
            }
            return sf;
          });
          if (!hasSubTitle) nextSub.unshift({ fn: 1, wt: 2, value: titleBuf, raw: null });
          next.push({ fn: 15, wt: 2, value: buildPbFields(nextSub), raw: null });
        } catch {
          next.push(f);
        }
      } else {
        next.push(f);
      }
    }
    if (!hasF1) next.unshift({ fn: 1, wt: 2, value: titleBuf, raw: null });
    return buildPbFields(next);
  } catch {
    return blob;
  }
}

function patchAnnotationTitle(pbtxtText, newTitle) {
  const escaped = String(newTitle || "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const titleToken = `title:"${escaped}"`;
  const src = String(pbtxtText || "");
  if (/(?:^|\s)title\s*:\s*"(?:\\.|[^"\\])*"/.test(src)) {
    return src.replace(/(^|\s)title\s*:\s*"(?:\\.|[^"\\])*"/, (_, lead) => `${lead}${titleToken}`);
  }
  return src.trim() ? `${titleToken}  ${src.trim()}\n` : `${titleToken}\n`;
}

function remapTrajectoryMetaBlob(blob, newProjectId = "outside-of-project", dropWorkspaces = true) {
  if (!blob || !blob.length) return blob;
  try {
    const fields = parsePbFields(blob);
    let hasProject = false;
    const next = [];
    for (const f of fields) {
      if (dropWorkspaces && (f.fn === 1 || f.fn === 7)) continue;
      if (f.fn === 18 && f.wt === 2) {
        hasProject = true;
        next.push({ fn: 18, wt: 2, value: Buffer.from(newProjectId, "utf8"), raw: null });
      } else {
        next.push(f);
      }
    }
    if (!hasProject) {
      next.push({ fn: 18, wt: 2, value: Buffer.from(newProjectId, "utf8"), raw: null });
    }
    return buildPbFields(next);
  } catch {
    return blob;
  }
}

function remapRawSummaryBlob(blob, newProjectId = "outside-of-project", dropWorkspaces = true) {
  if (!blob || !blob.length) return blob;
  try {
    const fields = parsePbFields(blob);
    const next = [];
    for (const f of fields) {
      if (dropWorkspaces && f.fn === 9) continue;
      if (f.fn === 17 && f.wt === 2) {
        const sub = remapTrajectoryMetaBlob(f.value, newProjectId, dropWorkspaces);
        next.push({ fn: 17, wt: 2, value: sub, raw: null });
      } else {
        next.push(f);
      }
    }
    return buildPbFields(next);
  } catch {
    return blob;
  }
}

function mergeAgyhubSummariesProto(protoPath, convId, rawSummaryBuf) {
  if (!rawSummaryBuf || !rawSummaryBuf.length) return false;
  let existing = [];
  if (fs.existsSync(protoPath)) {
    const cur = fs.readFileSync(protoPath);
    if (cur.length > 0) existing = parsePbFields(cur);
  }
  const cidBuf = Buffer.from(String(convId), "utf8");
  const filtered = existing.filter((f) => {
    if (f.fn !== 1 || f.wt !== 2) return true;
    try {
      const sub = parsePbFields(f.value);
      const idField = sub.find((sf) => sf.fn === 1 && sf.wt === 2);
      if (idField && idField.value.toString("utf8").toLowerCase() === String(convId).toLowerCase()) return false;
    } catch {
      // keep unrecognized entries
    }
    return true;
  });
  const entry = Buffer.concat([encodePbFieldBytes(1, cidBuf), encodePbFieldBytes(2, rawSummaryBuf)]);
  filtered.push({ fn: 1, wt: 2, value: entry, raw: null });
  const merged = buildPbFields(filtered);
  fs.mkdirSync(path.dirname(protoPath), { recursive: true });
  const tmpPath = `${protoPath}.agy_tmp_${process.pid}`;
  fs.writeFileSync(tmpPath, merged);
  fs.renameSync(tmpPath, protoPath);
  return true;
}

// ---------- SQLite backup, integrity & identity verification ----------

async function backupSqliteFile(srcPath, dstPath) {
  const { DatabaseSync, backup } = loadSqlite();
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  if (fs.existsSync(dstPath)) fs.unlinkSync(dstPath);
  const src = new DatabaseSync(srcPath, { readOnly: true, timeout: 5000 });
  try {
    await backup(src, dstPath);
  } finally {
    src.close();
  }
}

function verifyConversationDb(dbPath, expectedConvId) {
  const expected = assertSafeConvId(expectedConvId);
  if (!fs.existsSync(dbPath)) throw new Error("会话数据库文件不存在。");
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
  try {
    const ic = db.prepare("PRAGMA integrity_check").get();
    const icVal = String(ic?.integrity_check ?? Object.values(ic || {})[0] ?? "").toLowerCase();
    if (icVal !== "ok") {
      throw new Error("会话数据库完整性校验失败（PRAGMA integrity_check 未通过）。");
    }
    const tables = new Set(
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name),
    );
    const missing = REQUIRED_TABLES.filter((t) => !tables.has(t));
    if (missing.length) {
      throw new Error(`会话数据库缺少必要表：${missing.join(", ")}`);
    }
    const meta = db.prepare("SELECT cascade_id FROM trajectory_meta LIMIT 1").get();
    const dbCascadeId = String(meta?.cascade_id || "").trim().toLowerCase();
    if (!dbCascadeId || dbCascadeId !== expected) {
      throw new Error("会话数据库内部身份（cascade_id）与目标会话 ID 不一致，已拒绝写入。");
    }
    const stepRow = db.prepare("SELECT COUNT(*) AS cnt FROM steps").get();
    return {
      ok: true,
      cascadeId: dbCascadeId,
      stepCount: Number(stepRow?.cnt ?? 0),
    };
  } finally {
    db.close();
  }
}

function readLocalSummaryExport(convId, customSumDbPath = null) {
  const cid = assertSafeConvId(convId);
  const sumDbPath = customSumDbPath || getSummariesDbPath();
  if (!fs.existsSync(sumDbPath)) return { row: null, rawSummaryB64: "" };
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(sumDbPath, { readOnly: true, timeout: 5000 });
  try {
    const raw = db.prepare("SELECT * FROM conversation_summaries WHERE conversation_id = ?").get(cid);
    if (!raw) return { row: null, rawSummaryB64: "" };
    const row = {};
    let rawSummaryB64 = "";
    for (const [k, v] of Object.entries(raw)) {
      if (k === "raw_summary") {
        if (v && (Buffer.isBuffer(v) || v instanceof Uint8Array)) {
          rawSummaryB64 = Buffer.from(v).toString("base64");
        }
      } else {
        row[k] = typeof v === "bigint" ? Number(v) : v;
      }
    }
    return { row, rawSummaryB64 };
  } finally {
    db.close();
  }
}

function getLocalDbStepCount(dbPath) {
  if (!fs.existsSync(dbPath)) return -1;
  try {
    const { DatabaseSync } = loadSqlite();
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
    try {
      const r = db.prepare("SELECT COUNT(*) AS cnt FROM steps").get();
      return Number(r?.cnt ?? -1);
    } finally {
      db.close();
    }
  } catch {
    return -1;
  }
}

function upsertSummaryRow(sumDbPath, convId, summaryRow, rawSummaryBuf, opts = {}) {
  const { DatabaseSync } = loadSqlite();
  if (!fs.existsSync(sumDbPath)) return { updated: false, remappedProject: false };
  const db = new DatabaseSync(sumDbPath, { timeout: 5000 });
  try {
    const colsInfo = db.prepare("PRAGMA table_info(conversation_summaries)").all();
    const colNames = colsInfo.map((c) => c.name);
    const colSet = new Set(colNames);
    if (!colSet.has("conversation_id")) return { updated: false, remappedProject: false };

    const srcProjectId = String(summaryRow?.project_id || "");
    let shouldRemap = false;
    if (opts.remapUnknownProject !== false && srcProjectId && srcProjectId !== "outside-of-project") {
      const localSameProj = db
        .prepare("SELECT 1 FROM conversation_summaries WHERE project_id = ? AND conversation_id != ? LIMIT 1")
        .get(srcProjectId, convId);
      const localSameConv = db
        .prepare("SELECT project_id FROM conversation_summaries WHERE conversation_id = ? LIMIT 1")
        .get(convId);
      if (!localSameProj && (!localSameConv || localSameConv.project_id !== srcProjectId)) {
        shouldRemap = true;
      }
    }

    const rowData = { ...(summaryRow || {}) };
    rowData.conversation_id = convId;
    if (!rowData.app_data_dir) rowData.app_data_dir = "antigravity";
    if (!rowData.last_modified_time) {
      rowData.last_modified_time = new Date().toISOString().replace("T", " ").replace("Z", "+00:00");
    }
    if (!rowData.last_user_input_time) rowData.last_user_input_time = rowData.last_modified_time;

    let finalRaw = rawSummaryBuf && rawSummaryBuf.length ? rawSummaryBuf : null;
    if (opts.overrideTitle) {
      const oldTitle = String(rowData.title || "");
      rowData.title = String(opts.overrideTitle);
      if (!rowData.preview || rowData.preview === oldTitle) rowData.preview = rowData.title;
      if (finalRaw) finalRaw = patchRawSummaryTitle(finalRaw, rowData.title);
    }
    if (shouldRemap) {
      rowData.project_id = "outside-of-project";
      rowData.workspace_uris = "";
      if (finalRaw) finalRaw = remapRawSummaryBlob(finalRaw, "outside-of-project", true);
    }
    if (finalRaw && colSet.has("raw_summary")) {
      rowData.raw_summary = finalRaw;
    }

    const useCols = colNames.filter((c) => Object.prototype.hasOwnProperty.call(rowData, c) && rowData[c] !== undefined);
    const placeholders = useCols.map(() => "?").join(", ");
    const updates = useCols.filter((c) => c !== "conversation_id").map((c) => `${c} = excluded.${c}`).join(", ");
    const sql = `INSERT INTO conversation_summaries (${useCols.join(", ")}) VALUES (${placeholders}) ON CONFLICT(conversation_id) DO UPDATE SET ${updates}`;
    const values = useCols.map((c) => rowData[c]);
    db.prepare(sql).run(...values);
    return { updated: true, remappedProject: shouldRemap, rawSummary: finalRaw };
  } finally {
    db.close();
  }
}

function patchConversationDbProject(dbPath, newProjectId = "outside-of-project") {
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(dbPath, { timeout: 5000 });
  try {
    const row = db.prepare("SELECT id, data FROM trajectory_metadata_blob WHERE id = 'main'").get();
    if (row && row.data) {
      const orig = Buffer.from(row.data);
      const patched = remapTrajectoryMetaBlob(orig, newProjectId, true);
      db.prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main'").run(patched);
    }
  } finally {
    db.close();
  }
}

function walkRelativeFiles(rootDir) {
  const out = [];
  if (!fs.existsSync(rootDir)) return out;
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) out.push(path.relative(rootDir, full));
    }
  };
  walk(rootDir);
  return out;
}

function restoreFromJournal(journal, journalPath) {
  let ok = true;
  for (let i = journal.entries.length - 1; i >= 0; i -= 1) {
    const e = journal.entries[i];
    if (!e.applied) continue;
    try {
      if (e.existed) {
        if (e.backup && fs.existsSync(e.backup)) {
          fs.mkdirSync(path.dirname(e.dst), { recursive: true });
          fs.copyFileSync(e.backup, e.dst);
        }
      } else if (fs.existsSync(e.dst)) {
        fs.unlinkSync(e.dst);
      }
    } catch {
      ok = false;
    }
  }
  journal.status = ok ? "rolled_back" : "rollback_failed";
  try {
    fs.writeFileSync(journalPath, JSON.stringify(journal, null, 2), "utf8");
  } catch {
    // ignore
  }
  return ok;
}

function writeOfflineApplyScript(stageDir, convId, opts = {}) {
  const idShort = convId.slice(0, 8);
  const pyPath = path.join(stageDir, `apply_native_${idShort}.py`);
  const cmdPath = path.join(stageDir, `apply_native_${idShort}.cmd`);
  const pyCode = String.raw`import base64, datetime as dt, json, os, re, shutil, sqlite3, subprocess, sys, uuid

UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)
REQUIRED_TABLES = {"trajectory_meta", "steps", "gen_metadata", "executor_metadata", "trajectory_metadata_blob"}

def check_stopped(root):
    daemon_dir = os.path.join(root, "daemon")
    if os.path.isdir(daemon_dir):
        for fn in os.listdir(daemon_dir):
            if not re.match(r"^(hub|ls)_.*\.json$", fn):
                continue
            try:
                pid = int(json.load(open(os.path.join(daemon_dir, fn), encoding="utf-8")).get("pid") or 0)
                if pid > 0:
                    os.kill(pid, 0)
                    return False, f"daemon {fn} (pid={pid}) 仍在运行"
            except ProcessLookupError:
                pass
            except PermissionError:
                return False, f"daemon {fn} 仍在运行"
            except Exception:
                pass
    try:
        if os.name == "nt":
            for img in ("Antigravity.exe", "language_server.exe"):
                out = subprocess.check_output(["tasklist", "/FI", f"IMAGENAME eq {img}", "/NH"], text=True, stderr=subprocess.DEVNULL)
                if img.lower() in out.lower():
                    return False, f"{img} 仍在运行"
        else:
            out = subprocess.check_output(["ps", "-eo", "comm="], text=True, stderr=subprocess.DEVNULL)
            if re.search(r"^(antigravity|language_server|agy-hub)$", out, re.I | re.M):
                return False, "Antigravity 或 language_server 仍在运行"
    except Exception:
        return False, "无法确认目标客户端已完全退出"
    return True, ""

def verify_db(db_path, expected_cid):
    if not os.path.isfile(db_path):
        raise RuntimeError("缺少待导入的 conversation.db")
    con = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=5)
    try:
        ic = con.execute("PRAGMA integrity_check").fetchone()
        if not ic or str(ic[0]).lower() != "ok":
            raise RuntimeError("PRAGMA integrity_check 未通过")
        tables = {r[0] for r in con.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()}
        missing = sorted(REQUIRED_TABLES - tables)
        if missing:
            raise RuntimeError("缺少必要表：" + ", ".join(missing))
        row = con.execute("SELECT cascade_id FROM trajectory_meta LIMIT 1").fetchone()
        if not row or str(row[0]).strip().lower() != expected_cid:
            raise RuntimeError("数据库 cascade_id 与预期会话 ID 不一致")
    finally:
        con.close()

def rollback(journal_path):
    j = json.load(open(journal_path, encoding="utf-8"))
    ok = True
    for e in reversed(j.get("entries", [])):
        if not e.get("applied"):
            continue
        dst = e["dst"]
        try:
            if e.get("existed"):
                bak = e.get("backup", "")
                if bak and os.path.isfile(bak):
                    os.makedirs(os.path.dirname(dst), exist_ok=True)
                    shutil.copy2(bak, dst)
            elif os.path.isfile(dst):
                os.remove(dst)
        except Exception:
            ok = False
    j["status"] = "rolled_back" if ok else "rollback_failed"
    with open(journal_path, "w", encoding="utf-8") as f:
        json.dump(j, f, ensure_ascii=False, indent=2)
    return ok

def main():
    stage = os.path.dirname(os.path.abspath(__file__))
    if len(sys.argv) >= 3 and sys.argv[1] == "--rollback":
        ok = rollback(sys.argv[2])
        print("回滚成功" if ok else "部分文件回滚失败，请对照备份目录手动恢复")
        sys.exit(0 if ok else 1)

    mf = json.load(open(os.path.join(stage, "native_manifest.json"), encoding="utf-8"))
    cid = str(mf.get("conversation_id") or "").strip().lower()
    if not UUID_RE.match(cid):
        raise RuntimeError("非法会话 ID")

    root = os.path.expanduser("~/.gemini/antigravity")
    stopped, reason = check_stopped(root)
    if not stopped:
        print(f"拒绝执行：{reason}。请先完全退出 Antigravity（含系统托盘）后再运行。")
        sys.exit(2)

    db_src = os.path.join(stage, "conversation_patched.db")
    if not os.path.isfile(db_src):
        db_src = os.path.join(stage, "conversation.db")
    verify_db(db_src, cid)

    conv_dst = os.path.join(root, "conversations", f"{cid}.db")
    sum_db = os.path.join(root, "conversation_summaries.db")
    proto_dst = os.path.join(root, "agyhub_summaries_proto.pb")
    ann_dst = os.path.join(root, "annotations", f"{cid}.pbtxt")
    brain_dst = os.path.join(root, "brain", cid)
    for p in (conv_dst, sum_db):
        if os.path.isfile(p):
            try:
                with open(p, "r+b"):
                    pass
            except OSError:
                print(f"拒绝执行：目标文件仍被占用：{p}")
                sys.exit(2)

    ts = dt.datetime.now().strftime("%Y%m%d_%H%M%S")
    backup_dir = os.path.join(root, "sync_backups", f"{cid[:8]}_{ts}_{uuid.uuid4().hex[:6]}")
    os.makedirs(backup_dir, exist_ok=True)
    journal_path = os.path.join(backup_dir, "journal.json")
    journal = {"status": "in_progress", "conversation_id": cid, "entries": []}

    def record_and_backup(dst, bak_rel):
        existed = os.path.isfile(dst)
        bak_path = ""
        if existed:
            bak_path = os.path.join(backup_dir, bak_rel)
            os.makedirs(os.path.dirname(bak_path), exist_ok=True)
            shutil.copy2(dst, bak_path)
        entry = {"dst": dst, "backup": bak_path, "existed": existed, "applied": False}
        journal["entries"].append(entry)
        return entry

    e_db = record_and_backup(conv_dst, f"{cid}.db")
    e_wal = record_and_backup(conv_dst + "-wal", f"{cid}.db-wal")
    e_shm = record_and_backup(conv_dst + "-shm", f"{cid}.db-shm")
    ann_src = os.path.join(stage, "annotation.pbtxt")
    e_ann = record_and_backup(ann_dst, f"{cid}.pbtxt") if os.path.isfile(ann_src) else None
    brain_src = os.path.join(stage, "brain")
    brain_items = []
    if os.path.isdir(brain_src):
        for r, _, fns in os.walk(brain_src):
            for fn in sorted(fns):
                sp = os.path.join(r, fn)
                rel = os.path.relpath(sp, brain_src)
                dp = os.path.join(brain_dst, rel)
                brain_items.append((sp, dp, record_and_backup(dp, os.path.join("brain", rel))))
    sum_json = os.path.join(stage, "summary_effective.json")
    e_sum = record_and_backup(sum_db, "conversation_summaries.db") if os.path.isfile(sum_db) and os.path.isfile(sum_json) else None
    proto_src = os.path.join(stage, "summary_effective.pb")
    e_proto = record_and_backup(proto_dst, "agyhub_summaries_proto.pb") if os.path.isfile(proto_src) else None

    with open(journal_path, "w", encoding="utf-8") as f:
        json.dump(journal, f, ensure_ascii=False, indent=2)

    try:
        os.makedirs(os.path.dirname(conv_dst), exist_ok=True)
        tmp_db = conv_dst + f".agy_tmp_{os.getpid()}"
        shutil.copy2(db_src, tmp_db)
        e_db["applied"] = True
        os.replace(tmp_db, conv_dst)
        for side_entry in (e_wal, e_shm):
            if side_entry["existed"] and os.path.isfile(side_entry["dst"]):
                side_entry["applied"] = True
                os.remove(side_entry["dst"])

        if e_ann is not None:
            os.makedirs(os.path.dirname(ann_dst), exist_ok=True)
            e_ann["applied"] = True
            shutil.copy2(ann_src, ann_dst)

        for sp, dp, entry in brain_items:
            os.makedirs(os.path.dirname(dp), exist_ok=True)
            entry["applied"] = True
            shutil.copy2(sp, dp)

        if e_sum is not None:
            sd = json.load(open(sum_json, encoding="utf-8"))
            row = dict(sd.get("row") or {})
            raw_b64 = sd.get("raw_summary_b64") or ""
            if raw_b64:
                row["raw_summary"] = base64.b64decode(raw_b64)
            e_sum["applied"] = True
            con = sqlite3.connect(sum_db, timeout=5)
            try:
                cols = [r[1] for r in con.execute("PRAGMA table_info(conversation_summaries)").fetchall()]
                use_cols = [c for c in cols if c in row]
                ph = ",".join("?" for _ in use_cols)
                upd = ",".join(f"{c}=excluded.{c}" for c in use_cols if c != "conversation_id")
                con.execute(
                    f"INSERT INTO conversation_summaries ({','.join(use_cols)}) VALUES ({ph}) "
                    f"ON CONFLICT(conversation_id) DO UPDATE SET {upd}",
                    [row[c] for c in use_cols],
                )
                con.commit()
            finally:
                con.close()

        if e_proto is not None:
            def rv(buf, i):
                s = 0; v = 0
                while True:
                    b = buf[i]; i += 1; v |= (b & 0x7f) << s
                    if not (b & 0x80): return v, i
                    s += 7
            def ev(v):
                o = bytearray()
                while True:
                    b = v & 0x7f; v >>= 7
                    if v: o.append(b | 0x80)
                    else: o.append(b); return bytes(o)
            def pf(buf):
                i = 0; n = len(buf); out = []
                while i < n:
                    st = i; t, i = rv(buf, i); fn, wt = t >> 3, t & 7
                    if wt == 0: _, i = rv(buf, i)
                    elif wt == 1: i += 8
                    elif wt == 2: ln, i = rv(buf, i); v = buf[i:i+ln]; i += ln; out.append((fn, wt, v, buf[st:i])); continue
                    elif wt == 5: i += 4
                    out.append((fn, wt, b"", buf[st:i]))
                return out
            new_rs = open(proto_src, "rb").read()
            cur = pf(open(proto_dst, "rb").read()) if os.path.isfile(proto_dst) else []
            kept = []
            for fn, wt, v, raw in cur:
                if fn == 1 and wt == 2:
                    sub = pf(v)
                    idf = [x[2] for x in sub if x[0] == 1 and x[1] == 2]
                    if idf and idf[0].decode("utf-8", "replace").lower() == cid:
                        continue
                kept.append(raw)
            cidb = cid.encode("utf-8")
            ent = ev((1 << 3) | 2) + ev(len(cidb)) + cidb + ev((2 << 3) | 2) + ev(len(new_rs)) + new_rs
            kept.append(ev((1 << 3) | 2) + ev(len(ent)) + ent)
            e_proto["applied"] = True
            tmp = proto_dst + f".agy_tmp_{os.getpid()}"
            open(tmp, "wb").write(b"".join(kept))
            os.replace(tmp, proto_dst)

        journal["status"] = "committed"
        with open(journal_path, "w", encoding="utf-8") as f:
            json.dump(journal, f, ensure_ascii=False, indent=2)
        print(f"OK: 已安全应用原生会话 {cid}（备份目录：{backup_dir}）。现在可以重新打开 Antigravity。")
    except Exception as exc:
        ok = rollback(journal_path)
        print(f"应用失败并已{'完整回滚' if ok else '尝试回滚（请检查备份目录）'}：{exc}")
        sys.exit(1)

if __name__ == "__main__":
    main()
`;
  fs.writeFileSync(pyPath, pyCode, "utf8");
  fs.writeFileSync(
    cmdPath,
    `@echo off\r\nchcp 65001 >nul\r\necho 正在安全应用原生会话 ${idShort}（会检查客户端已退出、数据库完整性、ID 一致性并自动备份/回滚）...\r\npython "%~dp0${path.basename(pyPath)}"\r\npause\r\n`,
    "utf8",
  );
  return { pyPath, cmdPath };
}

/**
 * Validate, stage into a migration-exclusive directory, and only commit if target
 * Antigravity + language_server are confirmed stopped with exclusive file access.
 */
async function importNativeConversationPackage(extractDir, opts = {}) {
  const mfPath = path.join(extractDir, "native_manifest.json");
  if (!fs.existsSync(mfPath)) throw new Error("原生数据包缺少 native_manifest.json");
  const manifest = JSON.parse(fs.readFileSync(mfPath, "utf8"));
  const convId = assertSafeConvId(manifest.conversation_id, "包内会话 ID");

  if (opts.expectedConvId) {
    const expected = assertSafeConvId(opts.expectedConvId, "目标会话 ID");
    if (convId !== expected) {
      throw new Error("包内会话 ID 与用户选中的远端会话 ID 不一致，已拒绝导入。");
    }
  }

  const srcDbPath = path.join(extractDir, "conversation.db");
  const verified = verifyConversationDb(srcDbPath, convId);

  const agyRoot = opts.agyRoot || getAgyRoot();
  const convDir = path.join(agyRoot, "conversations");
  const annDir = path.join(agyRoot, "annotations");
  const brainDst = path.join(agyRoot, "brain", convId);
  const sumDbPath = path.join(agyRoot, "conversation_summaries.db");
  const protoPath = path.join(agyRoot, "agyhub_summaries_proto.pb");
  const dstDbPath = path.join(convDir, `${convId}.db`);

  const targetExists = fs.existsSync(dstDbPath);
  if (targetExists && opts.allowOverwrite !== true) {
    throw new Error(`本机已存在相同会话 ID（${convId.slice(0, 8)}），请先勾选「确认覆盖同 ID 会话」后再试。`);
  }

  const idShort = convId.slice(0, 8);
  const nonce = crypto.randomBytes(3).toString("hex");
  const ts = formatCompactTimestamp();
  const targetHash = crypto
    .createHash("sha256")
    .update(String(opts.targetKey || "local"))
    .digest("hex")
    .slice(0, 8);
  const stageDir = path.join(
    opts.pendingRoot || getPendingNativeRoot(agyRoot),
    `${targetHash}_${idShort}_${ts}_${nonce}`,
  );
  fs.mkdirSync(stageDir, { recursive: true });

  // Copy verified package into migration-exclusive staging directory first.
  fs.copyFileSync(mfPath, path.join(stageDir, "native_manifest.json"));
  fs.copyFileSync(srcDbPath, path.join(stageDir, "conversation.db"));
  const annSrc = path.join(extractDir, "annotation.pbtxt");
  const summaryRowPath = path.join(extractDir, "summary_row.json");
  const summaryRow = fs.existsSync(summaryRowPath) ? JSON.parse(fs.readFileSync(summaryRowPath, "utf8")) : {};
  const rawSummarySrc = path.join(extractDir, "summary_raw.bin");
  const rawSummaryBuf = fs.existsSync(rawSummarySrc) ? fs.readFileSync(rawSummarySrc) : null;

  const titlePrefix = String(opts.titlePrefix !== undefined ? opts.titlePrefix : manifest.title_prefix || "").trim();
  const baseTitle = String(manifest.title || summaryRow?.title || convId);
  const effectiveTitle = titlePrefix ? applyTitlePrefix(baseTitle, titlePrefix) : baseTitle;
  const stagedAnnPath = path.join(stageDir, "annotation.pbtxt");
  const hasAnn = titlePrefix || fs.existsSync(annSrc);
  if (titlePrefix) {
    const origAnn = fs.existsSync(annSrc) ? fs.readFileSync(annSrc, "utf8") : "";
    fs.writeFileSync(stagedAnnPath, patchAnnotationTitle(origAnn, effectiveTitle), "utf8");
  } else if (fs.existsSync(annSrc)) {
    fs.copyFileSync(annSrc, stagedAnnPath);
  }

  // Copy brain files into stageDir (never touching target brain yet).
  const srcBrainDir = path.join(extractDir, "brain");
  const stagedBrainDir = path.join(stageDir, "brain");
  const brainRelFiles = walkRelativeFiles(srcBrainDir);
  for (const rel of brainRelFiles) {
    const d = path.join(stagedBrainDir, rel);
    fs.mkdirSync(path.dirname(d), { recursive: true });
    fs.copyFileSync(path.join(srcBrainDir, rel), d);
  }

  // Determine whether project_id should remap to outside-of-project (read-only check on target summaries).
  let remappedProject = false;
  let effectiveRawSummary = rawSummaryBuf;
  const effectiveRow = { ...summaryRow, conversation_id: convId };
  if (titlePrefix) {
    const oldTitle = String(effectiveRow.title || "");
    effectiveRow.title = effectiveTitle;
    if (!effectiveRow.preview || effectiveRow.preview === oldTitle) effectiveRow.preview = effectiveTitle;
    if (effectiveRawSummary) effectiveRawSummary = patchRawSummaryTitle(effectiveRawSummary, effectiveTitle);
  }
  const srcProjectId = String(summaryRow?.project_id || "");
  if (opts.remapUnknownProject !== false && srcProjectId && srcProjectId !== "outside-of-project") {
    let knownLocally = false;
    if (fs.existsSync(sumDbPath)) {
      const { DatabaseSync } = loadSqlite();
      const ro = new DatabaseSync(sumDbPath, { readOnly: true, timeout: 5000 });
      try {
        const sameProj = ro
          .prepare("SELECT 1 FROM conversation_summaries WHERE project_id = ? AND conversation_id != ? LIMIT 1")
          .get(srcProjectId, convId);
        const sameConv = ro
          .prepare("SELECT project_id FROM conversation_summaries WHERE conversation_id = ? LIMIT 1")
          .get(convId);
        knownLocally = Boolean(sameProj || (sameConv && sameConv.project_id === srcProjectId));
      } finally {
        ro.close();
      }
    }
    if (!knownLocally) remappedProject = true;
  }

  const stagedPatchedDb = path.join(stageDir, "conversation_patched.db");
  fs.copyFileSync(srcDbPath, stagedPatchedDb);
  if (remappedProject) {
    effectiveRow.project_id = "outside-of-project";
    effectiveRow.workspace_uris = "";
    if (effectiveRawSummary) effectiveRawSummary = remapRawSummaryBlob(effectiveRawSummary, "outside-of-project", true);
    patchConversationDbProject(stagedPatchedDb, "outside-of-project");
    verifyConversationDb(stagedPatchedDb, convId);
  }

  fs.writeFileSync(
    path.join(stageDir, "summary_effective.json"),
    JSON.stringify(
      {
        row: effectiveRow,
        raw_summary_b64: effectiveRawSummary ? effectiveRawSummary.toString("base64") : "",
      },
      null,
      2,
    ),
    "utf8",
  );
  if (effectiveRawSummary) {
    fs.writeFileSync(path.join(stageDir, "summary_effective.pb"), effectiveRawSummary);
  }

  const helper = writeOfflineApplyScript(stageDir, convId);

  // Determine if target is guaranteed stopped and exclusively accessible.
  const runCheck = typeof opts.checkRunningFn === "function"
    ? opts.checkRunningFn()
    : isLocalAntigravityRunning(agyRoot);

  const canCommitNow =
    !opts.stageOnly &&
    !runCheck.running &&
    canOpenExclusive(dstDbPath) &&
    canOpenExclusive(sumDbPath);

  if (!canCommitNow) {
    return {
      conversation_id: convId,
      title: effectiveTitle,
      title_prefix: titlePrefix,
      step_count: verified.stepCount,
      remapped_project: remappedProject,
      staged_only: true,
      committed: false,
      target_existed: targetExists,
      stage_reason: opts.stageOnly ? "按要求仅暂存，未修改正式数据" : runCheck.reason || "目标文件仍被占用，已仅暂存",
      brain_files_staged: brainRelFiles.length,
      brain_files_copied: 0,
      stage_dir: stageDir,
      backup_dir: "",
      reapply_cmd: helper.cmdPath,
      reapply_py: helper.pyPath,
    };
  }

  // Safe exclusive commit with full backup journal & rollback on any error.
  const backupDir = path.join(opts.backupsRoot || getBackupsRoot(agyRoot), `${idShort}_${ts}_${nonce}`);
  fs.mkdirSync(backupDir, { recursive: true });
  const journalPath = path.join(backupDir, "journal.json");
  const journal = { status: "in_progress", conversation_id: convId, entries: [] };

  const backupFileEntry = async (dst, bakRel, isSqlite = false) => {
    const existed = fs.existsSync(dst);
    let backupPath = "";
    if (existed) {
      backupPath = path.join(backupDir, bakRel);
      fs.mkdirSync(path.dirname(backupPath), { recursive: true });
      if (isSqlite) await backupSqliteFile(dst, backupPath);
      else fs.copyFileSync(dst, backupPath);
    }
    const entry = { dst, backup: backupPath, existed, applied: false };
    journal.entries.push(entry);
    return entry;
  };

  const eDb = await backupFileEntry(dstDbPath, `${convId}.db`, true);
  const eWal = await backupFileEntry(`${dstDbPath}-wal`, `${convId}.db-wal`, false);
  const eShm = await backupFileEntry(`${dstDbPath}-shm`, `${convId}.db-shm`, false);
  const annDst = path.join(annDir, `${convId}.pbtxt`);
  const eAnn = hasAnn ? await backupFileEntry(annDst, `${convId}.pbtxt`, false) : null;
  const brainEntries = [];
  for (const rel of brainRelFiles) {
    const dp = path.join(brainDst, rel);
    brainEntries.push({
      src: path.join(stagedBrainDir, rel),
      dst: dp,
      entry: await backupFileEntry(dp, path.join("brain", rel), false),
    });
  }
  const eSum = fs.existsSync(sumDbPath)
    ? await backupFileEntry(sumDbPath, "conversation_summaries.db", true)
    : null;
  const eProto = effectiveRawSummary
    ? await backupFileEntry(protoPath, "agyhub_summaries_proto.pb", false)
    : null;

  fs.writeFileSync(journalPath, JSON.stringify(journal, null, 2), "utf8");

  const failAt = String(opts.failAtStep || "");
  try {
    // 1. Replace conversation DB first (only after target is confirmed stopped & backed up).
    fs.mkdirSync(convDir, { recursive: true });
    const tmpDbDst = `${dstDbPath}.agy_tmp_${process.pid}`;
    fs.copyFileSync(stagedPatchedDb, tmpDbDst);
    eDb.applied = true;
    fs.renameSync(tmpDbDst, dstDbPath);
    if (failAt === "after_db") throw new Error("Simulated failure after_db");
    for (const se of [eWal, eShm]) {
      if (se.existed && fs.existsSync(se.dst)) {
        se.applied = true;
        fs.unlinkSync(se.dst);
      }
    }

    // 2. Annotation file.
    if (eAnn) {
      fs.mkdirSync(annDir, { recursive: true });
      eAnn.applied = true;
      fs.copyFileSync(stagedAnnPath, annDst);
    }

    // 3. Brain files.
    for (const b of brainEntries) {
      fs.mkdirSync(path.dirname(b.dst), { recursive: true });
      b.entry.applied = true;
      fs.copyFileSync(b.src, b.dst);
    }
    if (failAt === "after_brain") throw new Error("Simulated failure after_brain");

    // 4. Summary DB upsert.
    if (eSum) {
      eSum.applied = true;
      upsertSummaryRow(sumDbPath, convId, summaryRow, rawSummaryBuf, {
        remapUnknownProject: opts.remapUnknownProject !== false,
        overrideTitle: titlePrefix ? effectiveTitle : "",
      });
    }
    if (failAt === "after_summary") throw new Error("Simulated failure after_summary");

    // 5. Proto cache merge.
    let protoUpdated = false;
    if (eProto) {
      eProto.applied = true;
      protoUpdated = mergeAgyhubSummariesProto(protoPath, convId, effectiveRawSummary);
    }

    journal.status = "committed";
    fs.writeFileSync(journalPath, JSON.stringify(journal, null, 2), "utf8");

    return {
      conversation_id: convId,
      title: effectiveTitle,
      title_prefix: titlePrefix,
      step_count: verified.stepCount,
      remapped_project: remappedProject,
      staged_only: false,
      committed: true,
      target_existed: targetExists,
      proto_updated: protoUpdated,
      brain_files_staged: brainRelFiles.length,
      brain_files_copied: brainRelFiles.length,
      backup_dir: backupDir,
      journal_path: journalPath,
      stage_dir: stageDir,
      reapply_cmd: helper.cmdPath,
      reapply_py: helper.pyPath,
    };
  } catch (err) {
    const rolledBack = restoreFromJournal(journal, journalPath);
    throw new Error(
      `原生会话写入失败，已${rolledBack ? "自动完整回滚" : "尝试回滚（请用离线脚本恢复）"}：${sanitizeErrorMessage(err.message)}`,
    );
  }
}

module.exports = {
  REQUIRED_TABLES,
  checkNativeSqliteSupport,
  isLocalAntigravityRunning,
  applyTitlePrefix,
  readVarint,
  encodeVarint,
  parsePbFields,
  buildPbFields,
  patchRawSummaryTitle,
  patchAnnotationTitle,
  remapTrajectoryMetaBlob,
  remapRawSummaryBlob,
  mergeAgyhubSummariesProto,
  backupSqliteFile,
  verifyConversationDb,
  readLocalSummaryExport,
  getLocalDbStepCount,
  upsertSummaryRow,
  patchConversationDbProject,
  importNativeConversationPackage,
};