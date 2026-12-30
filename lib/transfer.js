// SPDX-License-Identifier: MIT
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  getAnnotationsDir,
  getBrainDir,
  getConversationsDir,
  getSyncedRoot,
  formatNow,
  formatCompactTimestamp,
  loadRegistry,
  recordMapping,
} = require("./config");
const { callConversationService, discoverLocalServer, listLocalConversations } = require("./antigravity");
const {
  applyTitlePrefix,
  backupSqliteFile,
  getLocalDbStepCount,
  importNativeConversationPackage,
  readLocalSummaryExport,
} = require("./native_db");
const {
  REMOTE_PROBE_PY,
  REMOTE_LIST_PY,
  REMOTE_IMPORT_PY,
  REMOTE_PULL_PY,
  REMOTE_PULL_NATIVE_PY,
  REMOTE_IMPORT_NATIVE_PY,
} = require("./remote_scripts");
const { runRemotePython } = require("./ssh");
const { TarBuilder, safeExtractTar, writeTarGzFile, safeExtractTarGzFile } = require("./tar");
const {
  formatBytes,
  formatIsoLocal,
  getTranscriptPaths,
  buildHistoryMarkdown,
  buildInlineTail,
  collectArtifactsAndDocs,
  parseTranscriptMarkdown,
} = require("./transcript");

function lastJsonLine(buf) {
  const txt = buf.toString("utf8").trim();
  if (!txt) return null;
  const lines = txt.split(/\r?\n/).filter((l) => l.trim());
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      return JSON.parse(lines[i]);
    } catch {
      // keep scanning upward
    }
  }
  return null;
}

function sshOptsFromSettings(settings = {}) {
  return {
    identityFile: String(settings.identityFile || ""),
    strictHostKey: String(settings.strictHostKey || "accept-new"),
  };
}

function buildConversationBundle(conv, opts = {}) {
  const cid = conv.id;
  const fullMode = Boolean(opts.fullMode);
  const folderName = `${cid.slice(0, 8)}_${formatCompactTimestamp()}`;
  const { mdText, turnCount, maxStep, touchedPaths } = buildHistoryMarkdown(conv, { fullMode });
  const maxInlineChars = fullMode ? Math.max(100000, Number(opts.maxInlineChars || 12000)) : Number(opts.maxInlineChars || 12000);
  const { tail, truncated } = buildInlineTail(mdText, maxInlineChars);
  const { files, warnings } = collectArtifactsAndDocs(cid, touchedPaths, {
    fullMode,
    includeArtifacts: opts.includeArtifacts !== false,
    includeUploads: opts.includeUploads !== false,
    includeWorkspaceDocs: opts.includeWorkspaceDocs !== false,
    maxFileMb: Number(opts.maxFileMb || 30),
  });

  const sendPrefix = opts.addPrefix ? String(opts.prefixText || "[迁入]").trim() || "[迁入]" : "";
  const remoteTitle = sendPrefix ? applyTitlePrefix(conv.title, sendPrefix) : conv.title;
  const manifest = {
    source_id: cid,
    source_title: conv.title,
    remote_title: remoteTitle,
    full_mode: fullMode,
    folder_name: folderName,
    exported_at: formatNow(),
    turn_count: turnCount,
    source_max_step: maxStep,
    history_chars: mdText.length,
    inline_truncated: truncated,
    artifact_count: files.length,
    artifacts: files.map((f) => ({ arc: f.arcname, origin: f.label })),
    warnings,
    model: String(opts.model || "flash"),
    auto_prompt: opts.autoPrompt !== false,
    inline_tail: tail,
  };

  const builder = new TarBuilder();
  builder.addBuffer("manifest.json", Buffer.from(JSON.stringify(manifest, null, 2), "utf8"));
  builder.addBuffer("conversation_history.md", Buffer.from(mdText, "utf8"));
  const tps = getTranscriptPaths(cid);
  if (fs.existsSync(tps.compact)) {
    builder.addFile(tps.compact, "transcript.jsonl");
  }
  if (fullMode && fs.existsSync(tps.full)) {
    builder.addFile(tps.full, "transcript_full.jsonl");
  }
  for (const f of files) {
    builder.addFile(f.localPath, f.arcname);
  }

  return { gzBuf: builder.toGzipBuffer(), manifest, warnings };
}

async function probeRemote(host, settings = {}) {
  const { code, stdout, stderr } = await runRemotePython(host, REMOTE_PROBE_PY, {
    ...sshOptsFromSettings(settings),
    timeoutMs: 20000,
  });
  const parsed = lastJsonLine(stdout);
  if (!parsed) {
    const errTxt = stderr.toString("utf8").trim() || stdout.toString("utf8").trim();
    throw new Error(`SSH 连接失败（exit ${code}）：${errTxt || "请检查网络、SSH 密钥或远端地址"}`);
  }
  if (!parsed.ok) {
    throw new Error(parsed.error || "远端未检测到活跃的 Antigravity 服务。");
  }
  return parsed;
}

async function listRemoteConversations(host, opts = {}, settings = {}) {
  const { code, stdout, stderr } = await runRemotePython(host, REMOTE_LIST_PY, {
    ...sshOptsFromSettings(settings),
    params: { include_archived: Boolean(opts.includeArchived) },
    timeoutMs: 25000,
  });
  const res = lastJsonLine(stdout);
  if (!res) {
    throw new Error(`读取远端会话失败（exit ${code}）：${stderr.toString("utf8").trim()}`);
  }
  if (!res.ok) {
    throw new Error(res.error || stderr.toString("utf8").trim() || "远端返回错误");
  }

  let localItems = [];
  try {
    const loc = await listLocalConversations({ includeArchived: true });
    localItems = loc.conversations;
  } catch {
    // local client might be closed when only browsing remote
  }
  const localById = new Map(localItems.map((c) => [c.id, c]));
  const localByShort = new Map(localItems.map((c) => [c.id.slice(0, 8), c]));
  const localByTitle = new Map();
  for (const c of localItems) {
    if (!localByTitle.has(c.title)) localByTitle.set(c.title, c);
  }

  const reg = loadRegistry().mappings;
  const byRemote = new Map();
  for (const m of Object.values(reg)) {
    if (m && m.remote_id) byRemote.set(m.remote_id, m);
  }

  const conversations = (res.conversations || []).map((c) => {
    const rid = c.id;
    let matchedWinId = "";
    let matchedWinTitle = "";
    let matchType = "";
    let lastPulledStep = -1;

    if (byRemote.has(rid)) {
      const m = byRemote.get(rid);
      matchedWinId = m.win_id || "";
      matchedWinTitle = (localById.get(matchedWinId) || {}).title || m.title || "";
      matchType = "精确关联";
      lastPulledStep = Number.isInteger(m.last_pulled_remote_step) ? m.last_pulled_remote_step : -1;
    } else {
      for (const t of c.tags || []) {
        if (typeof t === "string" && t.startsWith("origin:")) {
          const lc = localByShort.get(t.split(":", 2)[1].trim());
          if (lc) {
            matchedWinId = lc.id;
            matchedWinTitle = lc.title;
            matchType = "标签匹配";
            break;
          }
        }
      }
      if (!matchedWinId && localByTitle.has(c.title)) {
        const lc = localByTitle.get(c.title);
        matchedWinId = lc.id;
        matchedWinTitle = lc.title;
        matchType = "标题匹配";
      }
    }

    return {
      id: rid,
      title: c.title,
      run_state: c.run_state || "",
      update_time: c.update_time || "",
      update_local: formatIsoLocal(c.update_time || ""),
      brain_size: Number(c.brain_size || 0),
      archived: Boolean(c.archived),
      tags: c.tags || [],
      summary: c.summary || "",
      matched_win_id: matchedWinId,
      matched_win_title: matchedWinTitle,
      match_type: matchType,
      last_pulled_step: lastPulledStep,
    };
  });

  return { server: res.server, conversations };
}

async function sendConversationRemote(conv, host, opts = {}, settings = {}, log = () => {}, onProgress = () => {}) {
  onProgress(15, `正在打包会话「${conv.title}」...`);
  log(`正在打包会话：${conv.title} (${conv.id.slice(0, 8)}) ...`);
  const { gzBuf, manifest, warnings } = buildConversationBundle(conv, {
    ...opts,
    model: opts.model || settings.model || "flash",
    maxFileMb: settings.maxFileMb || 30,
    maxInlineChars: settings.maxInlineChars || 12000,
  });
  for (const w of warnings) log(`  [注意] ${w}`);
  log(`打包完成：${formatBytes(gzBuf.length)}，${manifest.turn_count} 轮用户消息，${manifest.artifact_count} 个附件/文档`);
  onProgress(55, `正在发送到远端（${formatBytes(gzBuf.length)}）并创建会话...`);
  log(`正在发送到 ${host.user || ""}@${host.host}:${host.port} 并创建远端会话...`);

  const { code, stdout, stderr } = await runRemotePython(host, REMOTE_IMPORT_PY, {
    ...sshOptsFromSettings(settings),
    stdinBuf: gzBuf,
    timeoutMs: 180000,
  });
  const res = lastJsonLine(stdout);
  if (!res) {
    throw new Error(`远端导入无输出（exit ${code}）：${stderr.toString("utf8").trim()}`);
  }
  if (!res.ok) {
    throw new Error(res.error || stderr.toString("utf8").trim() || "未知远端错误");
  }
  recordMapping({
    winId: conv.id,
    remoteId: res.remote_conversation_id,
    title: conv.title,
    host,
    remoteDir: res.remote_dir || "",
    lastSentWinStep: manifest.source_max_step,
  });
  log(`发送成功：${res.remote_title} (远端 ID: ${String(res.remote_conversation_id).slice(0, 8)})`);
  return { ...res, warnings, bundleSize: gzBuf.length };
}

async function dryRunPullRemote(remoteConv, host, opts = {}, settings = {}) {
  const fullMode = Boolean(opts.fullMode);
  const minStep =
    opts.pullIncrementalOnly !== false && Number(remoteConv.last_pulled_step ?? -1) >= 0
      ? Number(remoteConv.last_pulled_step)
      : -1;
  const { code, stdout, stderr } = await runRemotePython(host, REMOTE_PULL_PY, {
    ...sshOptsFromSettings(settings),
    params: {
      remote_id: remoteConv.id,
      min_step_exclusive: minStep,
      full_mode: fullMode,
      include_artifacts: fullMode || opts.includeArtifacts !== false,
      include_uploads: fullMode || opts.includeUploads !== false,
      include_workspace_docs: opts.includeWorkspaceDocs !== false,
      max_file_mb: fullMode ? Math.max(500, Number(settings.maxFileMb || 500)) : Number(settings.maxFileMb || 30),
      dry_run: true,
    },
    timeoutMs: 60000,
  });
  const res = lastJsonLine(stdout);
  if (code !== 0 || !res) {
    throw new Error(`远端检查失败（exit ${code}）：${stderr.toString("utf8").trim() || stdout.toString("utf8").trim()}`);
  }
  return res;
}

function copyTreeRecursive(srcDir, dstDir, collected) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const s = path.join(srcDir, entry.name);
    const d = path.join(dstDir, entry.name);
    if (entry.isDirectory()) copyTreeRecursive(s, d, collected);
    else if (entry.isFile()) {
      fs.copyFileSync(s, d);
      if (collected) collected.push(d);
    }
  }
}

async function pullAndMergeRemote(remoteConv, host, opts = {}, settings = {}, log = () => {}, onProgress = () => {}) {
  const rid = remoteConv.id;
  const winId = remoteConv.matched_win_id || "";
  const fullMode = Boolean(opts.fullMode);
  const incremental = opts.pullIncrementalOnly !== false;
  const prevStep = incremental ? Number(remoteConv.last_pulled_step ?? -1) : -1;

  onProgress(20, `正在从远端拉回「${remoteConv.title}」...`);
  log(`正在从远端拉取（${fullMode ? "完整全部对话与文件" : "精简模式"}）：${remoteConv.title} (${rid.slice(0, 8)}) ...`);
  const { code, stdout, stderr } = await runRemotePython(host, REMOTE_PULL_PY, {
    ...sshOptsFromSettings(settings),
    params: {
      remote_id: rid,
      min_step_exclusive: prevStep,
      full_mode: fullMode,
      include_artifacts: fullMode || opts.includeArtifacts !== false,
      include_uploads: fullMode || opts.includeUploads !== false,
      include_workspace_docs: opts.includeWorkspaceDocs !== false,
      max_file_mb: fullMode ? Math.max(500, Number(settings.maxFileMb || 500)) : Number(settings.maxFileMb || 30),
      dry_run: false,
    },
    timeoutMs: 300000,
  });
  if (code !== 0 || !stdout.length) {
    throw new Error(`远端打包拉取失败（exit ${code}）：${stderr.toString("utf8").trim()}`);
  }

  const nowTag = formatCompactTimestamp();
  const nowStr = formatNow();
  const keyShort = (winId || rid).slice(0, 8);
  const syncDir = path.join(getSyncedRoot(), keyShort);
  const pullDir = path.join(syncDir, `pull_${nowTag}`);
  const { saved } = safeExtractTar(stdout, pullDir, { gzip: true, overwrite: true });

  const manifest = JSON.parse(fs.readFileSync(path.join(pullDir, "manifest.json"), "utf8"));
  for (const w of manifest.warnings || []) log(`  [注意] ${w}`);
  const deltaMd = fs.readFileSync(path.join(pullDir, "remote_delta.md"), "utf8");
  const fullRemoteMdPath = path.join(pullDir, "remote_full_history.md");
  const fullRemoteTranscriptPath = path.join(pullDir, "remote_transcript_full.jsonl");
  const compactRemoteTranscriptPath = path.join(pullDir, "remote_transcript.jsonl");

  // Keep latest copies at syncDir root for easy direct access
  if (fs.existsSync(fullRemoteMdPath)) {
    fs.copyFileSync(fullRemoteMdPath, path.join(syncDir, "remote_full_history.md"));
  }
  if (fs.existsSync(fullRemoteTranscriptPath)) {
    fs.copyFileSync(fullRemoteTranscriptPath, path.join(syncDir, "remote_transcript_full.jsonl"));
  }
  if (fs.existsSync(compactRemoteTranscriptPath)) {
    fs.copyFileSync(compactRemoteTranscriptPath, path.join(syncDir, "remote_transcript.jsonl"));
  }

  const latestDocsDir = path.join(syncDir, "generated_docs");
  const pulledDocsDir = path.join(pullDir, "generated_docs");
  const localDocPaths = [];
  let originBrainDocsDir = "";

  if (fs.existsSync(pulledDocsDir)) {
    copyTreeRecursive(pulledDocsDir, latestDocsDir, localDocPaths);
    if (winId && opts.pullMirrorToOriginBrain !== false && fs.existsSync(getBrainDir(winId))) {
      originBrainDocsDir = path.join(getBrainDir(winId), "from_remote");
      copyTreeRecursive(pulledDocsDir, originBrainDocsDir, null);
    }
  }

  const winConvTitle = remoteConv.matched_win_title || remoteConv.title;
  let winHistoryMd = "";
  if (winId) {
    const tps = getTranscriptPaths(winId);
    const winTp = fullMode && fs.existsSync(tps.full) ? tps.full : tps.compact;
    if (fs.existsSync(winTp)) {
      winHistoryMd = parseTranscriptMarkdown(winTp, { fullMode }).mdBody;
    }
  }

  const docLines = ["## 从远端同步回来的文档/附件", ""];
  if (localDocPaths.length) {
    for (const d of manifest.docs || []) {
      const arcRel = String(d.arc || "").replace(/^generated_docs\//, "").replace(/\//g, path.sep);
      const lp = path.join(latestDocsDir, arcRel);
      docLines.push(`- \`${lp}\`（原路径：\`${d.origin}\`，${formatBytes(Number(d.size || 0))}）`);
    }
  } else {
    docLines.push("- （本次未检测到新生成文档）");
  }
  const docSection = `${docLines.join("\n")}\n`;

  const mergedParts = [
    `# 合并会话（${fullMode ? "完整原始版" : "精简摘要版"}）：${winConvTitle}`,
    "",
    `- 合并时间：\`${nowStr}\``,
    `- 本机原会话 ID：\`${winId || "（无，新建）"}\``,
    `- 远端会话 ID：\`${rid}\``,
    `- 远端日志源：\`${manifest.source_log || "transcript.jsonl"}\``,
    `- 远端完整 Markdown：\`${path.join(syncDir, "remote_full_history.md")}\``,
    ...(fs.existsSync(fullRemoteTranscriptPath)
      ? [`- 远端完整原始 JSONL：\`${path.join(syncDir, "remote_transcript_full.jsonl")}\``]
      : []),
    `- 同步文档目录：\`${latestDocsDir}\``,
  ];
  if (originBrainDocsDir) mergedParts.push(`- 原会话镜像目录：\`${originBrainDocsDir}\``);
  mergedParts.push("", "---", "");
  if (winHistoryMd) mergedParts.push("# 第一部分：本机历史对话", "", winHistoryMd, "", "---", "");
  const remoteLabel = prevStep >= 0 ? "增量新对话" : "完整远端对话";
  mergedParts.push(
    `# 第二部分：远端${remoteLabel}`,
    "",
    deltaMd.trim() || "（本次没有检测到新的对话轮次）",
    "",
    "---",
    "",
    docSection,
  );
  const mergedMd = mergedParts.join("\n");
  const mergedPath = path.join(syncDir, "merged_history.md");
  fs.writeFileSync(mergedPath, mergedMd, "utf8");

  const clipboardDelta =
    `【从远端同步回来的最新进展 (${nowStr})】\n` +
    `- 模式：${fullMode ? "完整全部对话与文件" : "精简模式"}\n` +
    `- 远端会话 ID：\`${rid}\`\n` +
    `- 完整合并记录：\`${mergedPath}\`\n` +
    `- 同步文档目录：\`${latestDocsDir}\`\n\n` +
    `${docSection}\n` +
    `### 远端新增对话内容\n\n` +
    `${deltaMd.trim() || "（无新增对话）"}\n\n` +
    `请记住以上从远端同步回来的进展和本地文档路径，我继续在这边往下聊。`;

  let newLocalId = "";
  let newLocalTitle = "";
  if (opts.pullCreateLocal !== false) {
    const srv = await discoverLocalServer();
    const baseTitle = winConvTitle.replace("[迁入] ", "").replace("[已合并] ", "").trim();
    const mergePrefix = opts.pullAddMergedPrefix !== false ? String(opts.mergedPrefixText || "[已合并]").trim() || "[已合并]" : "";
    newLocalTitle = mergePrefix ? applyTitlePrefix(baseTitle, mergePrefix) : baseTitle;
    const inlineCap = fullMode ? Math.max(100000, Number(settings.maxInlineChars || 12000)) : Number(settings.maxInlineChars || 12000);
    const { tail, truncated } = buildInlineTail(mergedMd, inlineCap);
    const truncNote = truncated
      ? `（已内联末尾最新对话，完整无截断记录见上方 \`${path.basename(mergedPath)}\`${fs.existsSync(fullRemoteTranscriptPath) ? " 及 `remote_transcript_full.jsonl`" : ""}）`
      : "（已完整内联）";
    const promptText =
      `这是从远端 SSH 同步并合并回本机的续聊会话。\n\n` +
      `- 合并标题：${baseTitle}\n` +
      `- 传输模式：${fullMode ? "完整全部对话与文件（含 thinking/工具调用与输出/transcript_full.jsonl）" : "精简摘要"}\n` +
      `- 本机原会话 ID：\`${winId || "（无）"}\`\n` +
      `- 远端会话 ID：\`${rid}\`\n` +
      `- 双端完整合并记录：\`${mergedPath}\`\n` +
      `- 远端完整 Markdown：\`${path.join(syncDir, "remote_full_history.md")}\`\n` +
      (fs.existsSync(fullRemoteTranscriptPath)
        ? `- 远端完整原始 JSONL：\`${path.join(syncDir, "remote_transcript_full.jsonl")}\`\n`
        : "") +
      `- 同步回来的文档目录：\`${latestDocsDir}\`\n` +
      (originBrainDocsDir ? `- 原会话镜像目录：\`${originBrainDocsDir}\`\n` : "") +
      `\n${docSection}\n---\n\n### 合并上下文 ${truncNote}\n\n${tail}\n\n---\n\n` +
      `请简短确认你已接手合并后的上下文，并列出收到的文档清单与最新进展，等待我继续指令（不要重复执行已完成操作）。`;
    const created = await callConversationService(
      srv.addr,
      srv.token,
      "CreateConversation",
      {
        title: newLocalTitle,
        model: String(opts.model || settings.model || "flash"),
        tags: ["merged-from-remote"],
        prompt: [{ text: promptText }],
      },
      20000,
    );
    newLocalId = (created.conversation || {}).id || "";
  }

  const maxStep = Number(manifest.remote_max_step ?? -1);
  recordMapping({
    winId: winId || newLocalId || `remote_${rid.slice(0, 8)}`,
    remoteId: rid,
    title: winConvTitle,
    host,
    lastPulledRemoteStep: maxStep >= 0 ? maxStep : null,
  });

  log(
    `[拉回完成] ${formatBytes(stdout.length)}，提取 ${saved.length} 个文件，新增 ${manifest.delta_turns} 轮对话，文档 ${localDocPaths.length} 个（${manifest.source_log || "transcript.jsonl"}）`,
  );
  if (newLocalId) log(`  已在本机创建合并会话：${newLocalTitle} (${newLocalId.slice(0, 8)})`);

  return {
    ok: true,
    full_mode: fullMode,
    source_log: manifest.source_log || "transcript.jsonl",
    remote_id: rid,
    win_id: winId,
    new_local_id: newLocalId,
    new_local_title: newLocalTitle,
    delta_turns: manifest.delta_turns,
    doc_count: localDocPaths.length,
    docs_dir: latestDocsDir,
    origin_brain_docs_dir: originBrainDocsDir,
    merged_history_path: mergedPath,
    remote_full_history_path: path.join(syncDir, "remote_full_history.md"),
    remote_transcript_full_path: fs.existsSync(fullRemoteTranscriptPath) ? path.join(syncDir, "remote_transcript_full.jsonl") : "",
    clipboard_delta: clipboardDelta,
    warnings: manifest.warnings || [],
  };
}

function walkBrainEntries(brainDir, arcPrefix = "brain") {
  const out = [];
  if (!fs.existsSync(brainDir)) return out;
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isSymbolicLink()) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) {
        const rel = path.relative(brainDir, full).replace(/\\/g, "/");
        out.push({ arcname: `${arcPrefix}/${rel}`, filePath: full });
      }
    }
  };
  walk(brainDir);
  return out;
}

async function buildNativeBundleFile(conv, opts = {}) {
  const cid = conv.id;
  const dbSrc = path.join(getConversationsDir(), `${cid}.db`);
  if (!fs.existsSync(dbSrc)) {
    throw new Error(`未找到本机会话数据库：${dbSrc}`);
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy_nat_send_"));
  try {
    const dbSnap = path.join(tmpDir, "conversation.db");
    await backupSqliteFile(dbSrc, dbSnap);
    const { row, rawSummaryB64 } = readLocalSummaryExport(cid);
    const rawBuf = rawSummaryB64 ? Buffer.from(rawSummaryB64, "base64") : Buffer.alloc(0);
    const annPath = path.join(getAnnotationsDir(), `${cid}.pbtxt`);
    const brainDir = getBrainDir(cid);
    const brainEntries = walkBrainEntries(brainDir, "brain");

    const tps = getTranscriptPaths(cid);
    const winTp = fs.existsSync(tps.full) ? tps.full : tps.compact;
    const touchedPaths = fs.existsSync(winTp) ? parseTranscriptMarkdown(winTp, { fullMode: true }).touchedPaths : [];
    const maxFileMb = Math.max(500, Number(opts.maxFileMb || 500));
    const wsCollected =
      opts.includeWorkspaceDocs !== false
        ? collectArtifactsAndDocs(cid, touchedPaths, {
            fullMode: true,
            includeArtifacts: false,
            includeUploads: false,
            includeWorkspaceDocs: true,
            maxFileMb,
          })
        : { files: [], warnings: [] };

    const wsEntries = wsCollected.files.map((f) => ({
      arcname: f.arcname.replace(/^artifacts\/workspace_docs\//, "workspace_docs/"),
      filePath: f.localPath,
      label: f.label,
      size: f.size,
    }));

    const stepCount = Number(row?.step_count || getLocalDbStepCount(dbSnap));
    const titlePrefix = opts.addPrefix ? String(opts.prefixText || "[迁入]").trim() || "[迁入]" : "";
    const baseTitle = String(row?.title || conv.title || cid);
    const manifest = {
      ok: true,
      mode: "native",
      conversation_id: cid,
      title: baseTitle,
      title_prefix: titlePrefix,
      display_title: titlePrefix ? applyTitlePrefix(baseTitle, titlePrefix) : baseTitle,
      step_count: stepCount >= 0 ? stepCount : 0,
      db_size: fs.statSync(dbSnap).size,
      brain_file_count: brainEntries.length,
      doc_count: wsEntries.length,
      docs: wsEntries.map((w) => ({ arc: w.arcname, origin: w.label, size: w.size })),
      has_summary: row !== null,
      has_raw_summary: rawBuf.length > 0,
      has_annotation: fs.existsSync(annPath),
      warnings: wsCollected.warnings,
    };

    const entries = [
      { arcname: "native_manifest.json", buffer: Buffer.from(JSON.stringify(manifest, null, 2), "utf8") },
      { arcname: "conversation.db", filePath: dbSnap },
      { arcname: "summary_row.json", buffer: Buffer.from(JSON.stringify(row || {}, null, 2), "utf8") },
    ];
    if (rawBuf.length > 0) entries.push({ arcname: "summary_raw.bin", buffer: rawBuf });
    if (fs.existsSync(annPath)) entries.push({ arcname: "annotation.pbtxt", filePath: annPath });
    for (const be of brainEntries) entries.push(be);
    for (const we of wsEntries) entries.push({ arcname: we.arcname, filePath: we.filePath });

    const gzPath = path.join(tmpDir, "native_bundle.tar.gz");
    const bundleSize = await writeTarGzFile(gzPath, entries);
    return { tmpDir, gzPath, bundleSize, manifest, warnings: wsCollected.warnings };
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

async function sendNativeConversationRemote(conv, host, opts = {}, settings = {}, log = () => {}, onProgress = () => {}) {
  onProgress(15, `正在安全备份本地会话库「${conv.title}」...`);
  log(`正在做原生 SQLite 在线备份并打包：${conv.title} (${conv.id.slice(0, 8)}) ...`);
  const pack = await buildNativeBundleFile(conv, {
    ...opts,
    maxFileMb: settings.maxFileMb || 500,
  });
  try {
    for (const w of pack.warnings) log(`  [注意] ${w}`);
    log(
      `原生打包完成：${formatBytes(pack.bundleSize)}（DB ${formatBytes(pack.manifest.db_size)}，${pack.manifest.step_count} steps，brain ${pack.manifest.brain_file_count} 文件，文档 ${pack.manifest.doc_count} 个）`,
    );
    onProgress(55, `正在流式发送到远端（${formatBytes(pack.bundleSize)}）...`);
    log(`正在流式发送到 ${host.user || ""}@${host.host}:${host.port} ...`);
    const { code, stdout, stderr } = await runRemotePython(host, REMOTE_IMPORT_NATIVE_PY, {
      ...sshOptsFromSettings(settings),
      stdinFile: pack.gzPath,
      timeoutMs: 300000,
    });
    const res = lastJsonLine(stdout);
    if (!res) {
      throw new Error(`远端原生导入无输出（exit ${code}）：${stderr.toString("utf8").trim()}`);
    }
    if (!res.ok) {
      throw new Error(res.error || stderr.toString("utf8").trim() || "未知远端错误");
    }
    recordMapping({
      winId: conv.id,
      remoteId: res.remote_conversation_id,
      title: conv.title,
      host,
      remoteDir: res.remote_dir || "",
    });
    log(`原生发送成功：${res.remote_title} (${String(res.remote_conversation_id).slice(0, 8)}, ${res.step_count} steps)`);
    return { ...res, warnings: pack.warnings, bundleSize: pack.bundleSize };
  } finally {
    fs.rmSync(pack.tmpDir, { recursive: true, force: true });
  }
}

async function dryRunPullNativeRemote(remoteConv, host, opts = {}, settings = {}) {
  const { code, stdout, stderr } = await runRemotePython(host, REMOTE_PULL_NATIVE_PY, {
    ...sshOptsFromSettings(settings),
    params: {
      remote_id: remoteConv.id,
      include_workspace_docs: opts.includeWorkspaceDocs !== false,
      max_file_mb: Math.max(500, Number(settings.maxFileMb || 500)),
      dry_run: true,
    },
    timeoutMs: 60000,
  });
  const res = lastJsonLine(stdout);
  if (code !== 0 || !res || !res.ok) {
    throw new Error(`远端原生预检失败（exit ${code}）：${res?.error || stderr.toString("utf8").trim() || stdout.toString("utf8").trim()}`);
  }
  return res;
}

async function pullNativeConversationRemote(remoteConv, host, opts = {}, settings = {}, log = () => {}, onProgress = () => {}) {
  const rid = remoteConv.id;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy_nat_pull_"));
  try {
    const gzPath = path.join(tmpDir, "bundle.tar.gz");
    const extDir = path.join(tmpDir, "ext");
    onProgress(20, `正在拉回中：远端备份并流式下载「${remoteConv.title}」...`);
    log(`正在从远端在线备份并拉取原生完整会话：${remoteConv.title} (${rid.slice(0, 8)}) ...`);
    const { code, stdoutBytes, stderr } = await runRemotePython(host, REMOTE_PULL_NATIVE_PY, {
      ...sshOptsFromSettings(settings),
      params: {
        remote_id: rid,
        include_workspace_docs: opts.includeWorkspaceDocs !== false,
        max_file_mb: Math.max(500, Number(settings.maxFileMb || 500)),
        dry_run: false,
      },
      stdoutFile: gzPath,
      timeoutMs: 600000,
    });
    if (code !== 0 || !stdoutBytes) {
      throw new Error(`远端原生打包拉取失败（exit ${code}）：${stderr.toString("utf8").trim()}`);
    }
    onProgress(65, `下载完成（${formatBytes(stdoutBytes)}），正在解包并校验...`);
    log(`下载完成：${formatBytes(stdoutBytes)}，正在流式解包并写入本机 Antigravity ...`);
    await safeExtractTarGzFile(gzPath, extDir, { overwrite: true });

    const mf = JSON.parse(fs.readFileSync(path.join(extDir, "native_manifest.json"), "utf8"));
    for (const w of mf.warnings || []) log(`  [注意] ${w}`);

    onProgress(85, "正在备份原索引并写入本机会话库...");
    const pullPrefix = opts.pullAddNativePrefix ? String(opts.prefixText || "[迁入]").trim() || "[迁入]" : "";
    const res = await importNativeConversationPackage(extDir, {
      remapUnknownProject: true,
      titlePrefix: pullPrefix,
    });

    const syncDocsDir = path.join(getSyncedRoot(), rid.slice(0, 8), "generated_docs");
    const pulledWsDir = path.join(extDir, "workspace_docs");
    const wsCopied = [];
    if (fs.existsSync(pulledWsDir)) {
      copyTreeRecursive(pulledWsDir, syncDocsDir, wsCopied);
    }

    recordMapping({
      winId: res.conversation_id,
      remoteId: rid,
      title: res.title,
      host,
    });

    log(
      `[原生拉回完成] ${res.title} (${res.conversation_id.slice(0, 8)}) · ${res.step_count} steps · brain ${res.brain_files_copied} 文件 · 文档 ${wsCopied.length} 个`,
    );
    return {
      ok: true,
      mode: "native",
      ...res,
      bundle_size: stdoutBytes,
      doc_count: wsCopied.length,
      docs_dir: wsCopied.length ? syncDocsDir : "",
      warnings: mf.warnings || [],
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

module.exports = {
  buildConversationBundle,
  buildNativeBundleFile,
  probeRemote,
  listRemoteConversations,
  sendConversationRemote,
  sendNativeConversationRemote,
  dryRunPullRemote,
  dryRunPullNativeRemote,
  pullAndMergeRemote,
  pullNativeConversationRemote,
};
