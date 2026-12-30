// SPDX-License-Identifier: MIT
"use strict";

/**
 * Local native Antigravity conversation database helpers:
 * - Safe SQLite online backup (reads live WAL databases without corruption).
 * - Lossless minimal protobuf wire-format helpers for remapping cross-OS
 *   project_id / workspace_uris to "outside-of-project" when needed.
 * - Dynamic column-intersection upsert into conversation_summaries.db.
 * - Merging entries into agyhub_summaries_proto.pb with automatic backups.
 */

const fs = require("node:fs");
const path = require("node:path");
const {
  getAgyRoot,
  getAnnotationsDir,
  getBackupsRoot,
  getBrainDir,
  getConversationsDir,
  getPendingNativeRoot,
  getSummariesDbPath,
  getSummariesProtoPath,
  formatCompactTimestamp,
} = require("./config");

function loadSqlite() {
  try {
    return require("node:sqlite");
  } catch (err) {
    throw new Error(
      `当前 Node.js (${process.version}) 不支持内置 node:sqlite，无法执行原生 .db 迁移（请升级 Node.js >= 22.13 或改用交接新建模式）：${err.message}`,
    );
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

function applyTitlePrefix(title, prefix) {
  const cleanPrefix = String(prefix || "").trim();
  const rawTitle = String(title || "").trim();
  if (!cleanPrefix) return rawTitle;
  let base = rawTitle;
  const escaped = cleanPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const dupRe = new RegExp(`^(?:${escaped}\\s*)+`);
  base = base.replace(dupRe, "").trim();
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
    if (cur.length > 0) {
      existing = parsePbFields(cur);
    }
  }
  const cidBuf = Buffer.from(String(convId), "utf8");
  const filtered = existing.filter((f) => {
    if (f.fn !== 1 || f.wt !== 2) return true;
    try {
      const sub = parsePbFields(f.value);
      const idField = sub.find((sf) => sf.fn === 1 && sf.wt === 2);
      if (idField && idField.value.toString("utf8") === convId) return false;
    } catch {
      // keep unrecognized entries untouched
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

// ---------- SQLite backup & index helpers ----------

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

function readLocalSummaryExport(convId, customSumDbPath = null) {
  const sumDbPath = customSumDbPath || getSummariesDbPath();
  if (!fs.existsSync(sumDbPath)) return { row: null, rawSummaryB64: "" };
  const { DatabaseSync } = loadSqlite();
  const db = new DatabaseSync(sumDbPath, { readOnly: true, timeout: 5000 });
  try {
    const raw = db.prepare("SELECT * FROM conversation_summaries WHERE conversation_id = ?").get(convId);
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

function copyTreeMerge(srcDir, dstDir) {
  if (!fs.existsSync(srcDir)) return 0;
  fs.mkdirSync(dstDir, { recursive: true });
  let count = 0;
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const s = path.join(srcDir, entry.name);
    const d = path.join(dstDir, entry.name);
    if (entry.isDirectory()) count += copyTreeMerge(s, d);
    else if (entry.isFile()) {
      fs.copyFileSync(s, d);
      count += 1;
    }
  }
  return count;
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
    if (!rowData.last_modified_time) rowData.last_modified_time = new Date().toISOString().replace("T", " ").replace("Z", "+00:00");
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

function writeOfflineReapplyScript(stageDir, convId, opts = {}) {
  const idShort = convId.slice(0, 8);
  const pyPath = path.join(stageDir, `apply_native_${idShort}.py`);
  const cmdPath = path.join(stageDir, `apply_native_${idShort}.cmd`);
  const pyCode = String.raw`import base64, json, os, shutil, sqlite3, sys
stage = os.path.dirname(os.path.abspath(__file__))
mf = json.load(open(os.path.join(stage, "native_manifest.json"), encoding="utf-8"))
cid = mf["conversation_id"]
root = os.path.expanduser("~/.gemini/antigravity")
conv_dst = os.path.join(root, "conversations", f"{cid}.db")
db_src = os.path.join(stage, "conversation_patched.db")
if not os.path.isfile(db_src):
    db_src = os.path.join(stage, "conversation.db")
os.makedirs(os.path.dirname(conv_dst), exist_ok=True)
for ext in ("-wal", "-shm"):
    p = conv_dst + ext
    if os.path.isfile(p):
        try:
            os.remove(p)
        except OSError:
            print("请先完全退出 Antigravity 客户端（系统托盘也退出）后重试。")
            sys.exit(2)
shutil.copy2(db_src, conv_dst)
ann_src = os.path.join(stage, "annotation.pbtxt")
if os.path.isfile(ann_src):
    os.makedirs(os.path.join(root, "annotations"), exist_ok=True)
    shutil.copy2(ann_src, os.path.join(root, "annotations", f"{cid}.pbtxt"))
sum_db = os.path.join(root, "conversation_summaries.db")
sum_json = os.path.join(stage, "summary_effective.json")
if os.path.isfile(sum_db) and os.path.isfile(sum_json):
    sd = json.load(open(sum_json, encoding="utf-8"))
    row = dict(sd.get("row") or {})
    raw_b64 = sd.get("raw_summary_b64") or ""
    if raw_b64:
        row["raw_summary"] = base64.b64decode(raw_b64)
    con = sqlite3.connect(sum_db, timeout=5)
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
    con.close()
proto_src = os.path.join(stage, "summary_effective.pb")
proto_dst = os.path.join(root, "agyhub_summaries_proto.pb")
if os.path.isfile(proto_src):
    def rv(buf, i):
        s=0; v=0
        while True:
            b=buf[i]; i+=1; v|=(b&0x7f)<<s
            if not (b&0x80): return v, i
            s+=7
    def ev(v):
        o=bytearray()
        while True:
            b=v&0x7f; v>>=7
            if v: o.append(b|0x80)
            else: o.append(b); return bytes(o)
    def pf(buf):
        i=0; n=len(buf); out=[]
        while i<n:
            st=i; t,i=rv(buf,i); fn,wt=t>>3,t&7
            if wt==0: _,i=rv(buf,i)
            elif wt==1: i+=8
            elif wt==2: ln,i=rv(buf,i); v=buf[i:i+ln]; i+=ln; out.append((fn,wt,v,buf[st:i])); continue
            elif wt==5: i+=4
            out.append((fn,wt,b"",buf[st:i]))
        return out
    new_rs = open(proto_src, "rb").read()
    cur = pf(open(proto_dst, "rb").read()) if os.path.isfile(proto_dst) else []
    kept = []
    for fn, wt, v, raw in cur:
        if fn == 1 and wt == 2:
            sub = pf(v)
            idf = [x[2] for x in sub if x[0]==1 and x[1]==2]
            if idf and idf[0].decode("utf-8", "replace") == cid:
                continue
        kept.append(raw)
    cidb = cid.encode("utf-8")
    ent = ev((1<<3)|2)+ev(len(cidb))+cidb + ev((2<<3)|2)+ev(len(new_rs))+new_rs
    kept.append(ev((1<<3)|2)+ev(len(ent))+ent)
    tmp = proto_dst + ".tmp"
    open(tmp, "wb").write(b"".join(kept))
    os.replace(tmp, proto_dst)
print(f"OK: 已应用原生会话 {cid}。现在可以重新打开 Antigravity。")
`;
  fs.writeFileSync(pyPath, pyCode, "utf8");
  fs.writeFileSync(
    cmdPath,
    `@echo off\r\nchcp 65001 >nul\r\necho 正在应用原生会话 ${idShort}（请确认已完全退出 Antigravity）...\r\npython "%~dp0${path.basename(pyPath)}"\r\npause\r\n`,
    "utf8",
  );
  return { pyPath, cmdPath };
}

/**
 * Import an extracted native conversation package into the local Antigravity directory.
 * Always creates backups before modifying existing conversation DB, summaries DB, or proto cache.
 */
async function importNativeConversationPackage(extractDir, opts = {}) {
  const mfPath = path.join(extractDir, "native_manifest.json");
  if (!fs.existsSync(mfPath)) throw new Error("原生数据包缺少 native_manifest.json");
  const manifest = JSON.parse(fs.readFileSync(mfPath, "utf8"));
  const convId = String(manifest.conversation_id || "").trim();
  if (!/^[0-9a-f-]{8,64}$/i.test(convId)) {
    throw new Error(`非法的会话 ID：${convId}`);
  }
  const idShort = convId.slice(0, 8);
  const srcDbPath = path.join(extractDir, "conversation.db");
  if (!fs.existsSync(srcDbPath)) throw new Error("原生数据包缺少 conversation.db");

  const agyRoot = opts.agyRoot || getAgyRoot();
  const convDir = path.join(agyRoot, "conversations");
  const annDir = path.join(agyRoot, "annotations");
  const brainDst = path.join(agyRoot, "brain", convId);
  const sumDbPath = path.join(agyRoot, "conversation_summaries.db");
  const protoPath = path.join(agyRoot, "agyhub_summaries_proto.pb");
  const backupDir = path.join(opts.backupsRoot || getBackupsRoot(), `${idShort}_${formatCompactTimestamp()}`);
  const stageDir = path.join(opts.pendingRoot || getPendingNativeRoot(), idShort);
  fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(stageDir, { recursive: true });
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(annDir, { recursive: true });

  // Copy raw package metadata to stageDir for safe offline re-apply if client overwrites proto cache on exit
  fs.copyFileSync(mfPath, path.join(stageDir, "native_manifest.json"));
  fs.copyFileSync(srcDbPath, path.join(stageDir, "conversation.db"));
  const annSrc = path.join(extractDir, "annotation.pbtxt");
  if (fs.existsSync(annSrc)) fs.copyFileSync(annSrc, path.join(stageDir, "annotation.pbtxt"));

  const rawSummarySrc = path.join(extractDir, "summary_raw.bin");
  const rawSummaryBuf = fs.existsSync(rawSummarySrc) ? fs.readFileSync(rawSummarySrc) : null;
  const summaryRowPath = path.join(extractDir, "summary_row.json");
  const summaryRow = fs.existsSync(summaryRowPath) ? JSON.parse(fs.readFileSync(summaryRowPath, "utf8")) : {};

  const titlePrefix = String(opts.titlePrefix !== undefined ? opts.titlePrefix : manifest.title_prefix || "").trim();
  const baseTitle = String(manifest.title || summaryRow?.title || convId);
  const effectiveTitle = titlePrefix ? applyTitlePrefix(baseTitle, titlePrefix) : baseTitle;
  const annSrcPatched = path.join(stageDir, "annotation.pbtxt");
  if (titlePrefix) {
    const origAnn = fs.existsSync(annSrc) ? fs.readFileSync(annSrc, "utf8") : "";
    fs.writeFileSync(annSrcPatched, patchAnnotationTitle(origAnn, effectiveTitle), "utf8");
  }

  // Check if project needs remapping to "outside-of-project"
  let remappedProject = false;
  let effectiveRawSummary = rawSummaryBuf;
  const effectiveRow = { ...summaryRow, conversation_id: convId };
  if (titlePrefix) {
    const oldTitle = String(effectiveRow.title || "");
    effectiveRow.title = effectiveTitle;
    if (!effectiveRow.preview || effectiveRow.preview === oldTitle) effectiveRow.preview = effectiveTitle;
    if (effectiveRawSummary) effectiveRawSummary = patchRawSummaryTitle(effectiveRawSummary, effectiveTitle);
  }
  const stagedPatchedDb = path.join(stageDir, "conversation_patched.db");
  fs.copyFileSync(srcDbPath, stagedPatchedDb);

  if (fs.existsSync(sumDbPath)) {
    await backupSqliteFile(sumDbPath, path.join(backupDir, "conversation_summaries.db"));
    const up = upsertSummaryRow(sumDbPath, convId, summaryRow, rawSummaryBuf, {
      remapUnknownProject: opts.remapUnknownProject !== false,
      overrideTitle: titlePrefix ? effectiveTitle : "",
    });
    remappedProject = Boolean(up.remappedProject);
    if (up.rawSummary) effectiveRawSummary = up.rawSummary;
    if (remappedProject) {
      effectiveRow.project_id = "outside-of-project";
      effectiveRow.workspace_uris = "";
      patchConversationDbProject(stagedPatchedDb, "outside-of-project");
    }
  } else if (opts.remapUnknownProject !== false && summaryRow?.project_id && summaryRow.project_id !== "outside-of-project") {
    remappedProject = true;
    effectiveRow.project_id = "outside-of-project";
    effectiveRow.workspace_uris = "";
    if (effectiveRawSummary) effectiveRawSummary = remapRawSummaryBlob(effectiveRawSummary, "outside-of-project", true);
    patchConversationDbProject(stagedPatchedDb, "outside-of-project");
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

  // Backup and update agyhub_summaries_proto.pb
  let protoUpdated = false;
  if (fs.existsSync(protoPath)) {
    fs.copyFileSync(protoPath, path.join(backupDir, "agyhub_summaries_proto.pb"));
  }
  if (effectiveRawSummary) {
    try {
      protoUpdated = mergeAgyhubSummariesProto(protoPath, convId, effectiveRawSummary);
    } catch {
      protoUpdated = false;
    }
  }

  // Backup & replace conversations/<id>.db (detect lock cleanly if client holds it open)
  const dstDbPath = path.join(convDir, `${convId}.db`);
  let dbDeferred = false;
  if (fs.existsSync(dstDbPath)) {
    try {
      await backupSqliteFile(dstDbPath, path.join(backupDir, `${convId}.db`));
    } catch {
      fs.copyFileSync(dstDbPath, path.join(backupDir, `${convId}.db.raw`));
    }
    for (const ext of ["-wal", "-shm"]) {
      const side = dstDbPath + ext;
      if (fs.existsSync(side)) {
        try {
          fs.copyFileSync(side, path.join(backupDir, `${convId}.db${ext}`));
        } catch {
          // ignore
        }
      }
    }
  }

  const tmpDbDst = `${dstDbPath}.agy_tmp_${process.pid}`;
  fs.copyFileSync(stagedPatchedDb, tmpDbDst);
  try {
    for (const ext of ["-wal", "-shm"]) {
      const side = dstDbPath + ext;
      if (fs.existsSync(side)) fs.unlinkSync(side);
    }
    fs.renameSync(tmpDbDst, dstDbPath);
  } catch {
    // Existing DB is likely locked by running Antigravity language_server
    dbDeferred = true;
    try {
      if (fs.existsSync(tmpDbDst)) fs.unlinkSync(tmpDbDst);
    } catch {
      // ignore
    }
  }

  // Annotations & brain files
  if (titlePrefix || fs.existsSync(annSrc)) {
    const annDst = path.join(annDir, `${convId}.pbtxt`);
    if (fs.existsSync(annDst)) fs.copyFileSync(annDst, path.join(backupDir, `${convId}.pbtxt`));
    fs.copyFileSync(titlePrefix ? annSrcPatched : annSrc, annDst);
  }
  const brainSrc = path.join(extractDir, "brain");
  const brainFilesCopied = copyTreeMerge(brainSrc, brainDst);

  // Write offline re-apply helper (always handy if running client overwrites proto cache on quit)
  const helper = writeOfflineReapplyScript(stageDir, convId);

  return {
    conversation_id: convId,
    title: effectiveTitle,
    title_prefix: titlePrefix,
    step_count: Number(manifest.step_count || effectiveRow.step_count || getLocalDbStepCount(stagedPatchedDb)),
    remapped_project: remappedProject,
    db_deferred: dbDeferred,
    proto_updated: protoUpdated,
    brain_files_copied: brainFilesCopied,
    backup_dir: backupDir,
    stage_dir: stageDir,
    reapply_cmd: helper.cmdPath,
    reapply_py: helper.pyPath,
  };
}

module.exports = {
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
  readLocalSummaryExport,
  getLocalDbStepCount,
  upsertSummaryRow,
  patchConversationDbProject,
  importNativeConversationPackage,
};