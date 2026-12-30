#!/usr/bin/env node
// SPDX-License-Identifier: MIT
"use strict";

/**
 * OxideTerm Native process plugin entrypoint for AGY Session Sync.
 * Protocol: newline-delimited JSON envelopes (protocolVersion: 1) over stdin/stdout.
 * All diagnostics go strictly to stderr; stdout is reserved for protocol frames.
 */

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

const {
  getAgyRoot,
  getSyncedRoot,
  loadRegistry,
  deleteMapping,
  parseSshConfigHosts,
  formatNow,
} = require("../lib/config");
const { listLocalConversations } = require("../lib/antigravity");
const { copyToClipboard, openLocalFolder } = require("../lib/ssh");
const { formatBytes } = require("../lib/transcript");
const {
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
} = require("../lib/transfer");
const { buildSidebarSchema, buildTabSchema } = require("../lib/ui");

const manifest = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, "..", "plugin.json"), "utf8"),
);
const PLUGIN_ID = manifest.id;
const TAB_ID = "agy-sync";
const PANEL_ID = "agy-sync-panel";
const TAB_REG_ID = "agy-sync-tab-view";
const PANEL_REG_ID = "agy-sync-panel-view";

let nextHostRequestId = 1;
const pendingHostCalls = new Map();
let allowedHostApis = new Set();
let stopping = false;

function writeFrame(payload, requestId = null) {
  if (stopping) return;
  process.stdout.write(
    `${JSON.stringify({ protocolVersion: 1, requestId, payload })}\n`,
  );
}

function respondOk(requestId, value) {
  writeFrame({ requestId, result: { status: "ok", value } }, requestId);
}

function respondError(requestId, code, message) {
  writeFrame(
    {
      requestId,
      result: {
        status: "error",
        error: { code, message: String(message || "Unknown error"), recoverable: true },
      },
    },
    requestId,
  );
}

function canCallHost(namespace, method) {
  return allowedHostApis.has(`${namespace}.${method}`) || allowedHostApis.has(`${namespace}.*`);
}

function appendDiagError(tag, err) {
  try {
    const logPath = path.join(getAgyRoot(), "agy_session_sync_error.log");
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const line = `[${formatNow()}] ${tag}: ${String(err?.stack || err || "unknown").slice(0, 800)}\n`;
    fs.appendFileSync(logPath, line, "utf8");
  } catch {
    // ignore logging failures
  }
}

process.on("uncaughtException", (err) => {
  appendDiagError("uncaughtException", err);
  process.stderr.write(`AGY uncaughtException: ${err?.message || err}\n`);
});
process.on("unhandledRejection", (err) => {
  appendDiagError("unhandledRejection", err);
  process.stderr.write(`AGY unhandledRejection: ${err?.message || err}\n`);
});

function callHost(namespace, method, args = {}, timeoutMs = 1500) {
  const requestId = `agy-${nextHostRequestId++}`;
  writeFrame({ type: "callHostApi", requestId, namespace, method, args });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pendingHostCalls.delete(requestId);
      reject(new Error(`Host API timeout: ${namespace}.${method}`));
    }, timeoutMs);
    pendingHostCalls.set(requestId, {
      resolve: (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      reject: (e) => {
        clearTimeout(timer);
        reject(e);
      },
    });
  });
}

function safeNotify(title, description, variant = "info") {
  if (!canCallHost("ui", "showToast")) return;
  callHost("ui", "showToast", { title, description, variant }).catch(() => {});
}

const state = {
  hosts: [],
  selectedHostId: "",
  manualExpanded: false,
  manualHost: { user: "", host: "", port: 22 },
  probeState: "idle",
  activeView: "send",
  busy: false,
  busyAction: "",
  progressValue: 0,
  progressLabel: "",
  notice: null,
  settings: {
    model: "flash",
    maxFileMb: 30,
    maxInlineChars: 12000,
    identityFile: "",
    strictHostKey: "accept-new",
  },
  opts: {
    transferMode: "native",
    fullMode: true,
    includeArtifacts: true,
    includeUploads: true,
    includeWorkspaceDocs: true,
    autoPrompt: true,
    addPrefix: false,
    prefixText: "[迁入]",
    includeArchived: false,
    pullIncrementalOnly: true,
    pullCreateLocal: true,
    pullAddNativePrefix: false,
    pullAddMergedPrefix: true,
    mergedPrefixText: "[已合并]",
    pullMirrorToOriginBrain: true,
  },
  localConvs: [],
  localError: "",
  localSearch: "",
  selectedLocalId: "",
  sendSummaryMd: "",
  remoteConvs: [],
  remoteLoaded: false,
  remoteError: "",
  remoteFetchSeq: 0,
  remoteSearch: "",
  selectedRemoteId: "",
  pullSummaryMd: "",
  lastDeltaText: "",
  registry: loadRegistry(),
  selectedMappingId: "",
  logs: [],
  getSelectedHost() {
    return this.hosts.find((h) => h.id === this.selectedHostId) || this.hosts[0] || null;
  },
};

function addLog(msg) {
  const line = `[${formatNow().slice(11)}] ${msg}`;
  state.logs.push(line);
  if (state.logs.length > 150) state.logs = state.logs.slice(-150);
}

function setNotice(tone, label, description = "") {
  state.notice = { tone, label, description };
}

function publishUI() {
  writeFrame({
    type: "registerContribution",
    registration: {
      registrationId: PANEL_REG_ID,
      pluginId: PLUGIN_ID,
      kind: "sidebar-panel",
      metadata: {
        panelId: PANEL_ID,
        schema: buildSidebarSchema(state),
      },
    },
  });
  writeFrame({
    type: "registerContribution",
    registration: {
      registrationId: TAB_REG_ID,
      pluginId: PLUGIN_ID,
      kind: "tab",
      metadata: {
        tabId: TAB_ID,
        schema: buildTabSchema(state),
      },
    },
  });
}

async function loadPluginSettings() {
  if (!canCallHost("settings", "get")) return;
  const keys = ["model", "maxFileMb", "maxInlineChars", "identityFile", "strictHostKey"];
  await Promise.all(
    keys.map(async (k) => {
      try {
        const v = await callHost("settings", "get", { key: k }, 1000);
        if (v !== null && v !== undefined && v !== "") state.settings[k] = v;
      } catch {
        // keep default
      }
    }),
  );
}

async function discoverHosts() {
  const merged = [];
  const seen = new Set();
  const activeSigs = new Set();

  if (canCallHost("sessions", "getActiveNodes")) {
    try {
      const active = await callHost("sessions", "getActiveNodes", {});
      const list = Array.isArray(active) ? active : active?.nodes || [];
      for (const n of list) {
        const host = String(n.host || n.hostname || "").trim();
        const user = String(n.username || n.user || "").trim();
        const port = Number(n.port || 22);
        if (host) activeSigs.add(`${user}@${host}:${port}`);
      }
    } catch {
      // ignore unavailable sessions API
    }
  }

  if (canCallHost("connections", "getSaved")) {
    try {
      const saved = await callHost("connections", "getSaved", {});
      const list = Array.isArray(saved) ? saved : saved?.connections || [];
      for (const c of list) {
        const host = String(c.host || c.hostname || "").trim();
        if (!host) continue;
        const user = String(c.username || c.user || "").trim();
        const port = Number(c.port || 22);
        const sig = `${user}@${host}:${port}`;
        if (seen.has(sig)) continue;
        seen.add(sig);
        merged.push({
          id: `oxide:${c.id || sig}`,
          name: String(c.name || host),
          host,
          user,
          port,
          group: String(c.group || "OxideTerm"),
          source: "oxideterm",
          online: activeSigs.has(sig),
        });
      }
    } catch (err) {
      addLog(`读取 OxideTerm 已保存连接失败：${err.message}`);
    }
  }

  for (const h of parseSshConfigHosts()) {
    const sig = `${h.user}@${h.host}:${h.port}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    h.online = activeSigs.has(sig);
    merged.push(h);
  }

  if (state.manualHost.host) {
    const sig = `${state.manualHost.user}@${state.manualHost.host}:${state.manualHost.port || 22}`;
    if (!seen.has(sig)) {
      merged.unshift({
        id: `manual:${sig}`,
        name: state.manualHost.host,
        host: state.manualHost.host,
        user: state.manualHost.user,
        port: Number(state.manualHost.port || 22),
        group: "手动",
        source: "manual",
        online: activeSigs.has(sig),
      });
    }
  }

  state.hosts = merged;
  if (!state.hosts.some((h) => h.id === state.selectedHostId)) {
    const preferOnline = state.hosts.find((h) => h.online) || state.hosts[0];
    state.selectedHostId = preferOnline ? preferOnline.id : "";
  }
}

async function refreshLocalConvs() {
  state.registry = loadRegistry();
  try {
    const { server, conversations } = await listLocalConversations({
      includeArchived: state.opts.includeArchived,
    });
    state.localConvs = conversations;
    state.localError = "";
    if (!state.localConvs.some((c) => c.id === state.selectedLocalId)) {
      state.selectedLocalId = state.localConvs[0]?.id || "";
    }
    addLog(`已读取本机 Antigravity 会话 ${conversations.length} 个（${server.source}）`);
  } catch (err) {
    state.localConvs = [];
    state.localError = err.message;
    addLog(`读取本机会话失败：${err.message}`);
  }
}

function updateProgress(pct, label) {
  state.progressValue = Math.max(5, Math.min(100, Number(pct || 10)));
  if (label) {
    state.progressLabel = label;
    setNotice("info", label);
  }
  publishUI();
}

/**
 * Starts a background operation immediately without blocking OxideTerm's 5s sendEvent timeout.
 */
function startBusy(action, label, fn, toastStart = "") {
  if (state.busy) return;
  state.busy = true;
  state.busyAction = action;
  state.progressValue = 15;
  state.progressLabel = label;
  setNotice("info", label);
  publishUI();
  if (toastStart) safeNotify("AGY 会话互传", toastStart, "info");

  Promise.resolve()
    .then(() => fn(updateProgress))
    .catch((err) => {
      appendDiagError(`action:${action}`, err);
      setNotice("error", "操作失败", err.message);
      addLog(`[错误] ${err.message}`);
      safeNotify("AGY 会话互传", err.message, "error");
    })
    .finally(() => {
      state.busy = false;
      state.busyAction = "";
      state.progressValue = 0;
      state.progressLabel = "";
      state.registry = loadRegistry();
      publishUI();
    });
}

async function doProbe() {
  const host = state.getSelectedHost();
  if (!host) throw new Error("请先选择或手动填写一台 SSH 主机。");
  state.probeState = "busy";
  publishUI();
  try {
    const res = await probeRemote(host, state.settings);
    state.probeState = "ok";
    const msg = `${res.tag} · 端口 ${res.port} · 会话 ${res.conv_count} 个${res.version ? ` · v${res.version}` : ""}`;
    setNotice("success", `远端已连接：${host.name}`, msg);
    addLog(`[探测成功] ${host.name}: ${msg}`);
    safeNotify("远端连接正常", `${host.name} (${res.conv_count} 个会话)`, "success");
    if (!state.remoteLoaded) {
      await doRefreshRemote({ silent: true });
    }
  } catch (err) {
    state.probeState = "error";
    throw err;
  }
}

async function doRefreshRemote(opts = {}) {
  const host = state.getSelectedHost();
  if (!host) throw new Error("请先选择一台 SSH 主机。");
  const seq = ++state.remoteFetchSeq;
  const hostId = host.id;
  try {
    const { server, conversations } = await listRemoteConversations(
      host,
      { includeArchived: state.opts.includeArchived },
      state.settings,
    );
    // Discard stale responses if host changed while fetching
    if (seq !== state.remoteFetchSeq || state.selectedHostId !== hostId) return;
    state.remoteConvs = conversations;
    state.remoteLoaded = true;
    state.remoteError = "";
    state.probeState = "ok";
    if (!conversations.some((c) => c.id === state.selectedRemoteId)) {
      state.selectedRemoteId = conversations[0]?.id || "";
    }
    if (!opts.silent) {
      setNotice("success", `已读取远端会话 ${conversations.length} 个`, `${server.tag} · ${host.name}`);
    }
    addLog(`已读取远端会话 ${conversations.length} 个（${host.name}）`);
  } catch (err) {
    if (seq !== state.remoteFetchSeq || state.selectedHostId !== hostId) return;
    state.remoteError = err.message;
    state.probeState = "error";
    if (!opts.silent) throw err;
  }
}

function maybeAutoLoadRemote() {
  if (state.remoteLoaded || state.busy || !state.getSelectedHost()) return;
  startBusy("refresh_remote", "正在自动读取远端会话...", () => doRefreshRemote({ silent: false }));
}

function unwrapSelectValue(val) {
  if (val && typeof val === "object" && "value" in val) return val.value;
  return val;
}

async function handleUiEvent(ev) {
  const p = ev.payload || {};
  const { controlId, type, value } = p;

  if (controlId === "panel_open_tab" && type === "click") {
    if (canCallHost("ui", "openTab")) {
      callHost("ui", "openTab", { tabId: TAB_ID }, 1500).catch(() => {});
    }
    return { handled: true };
  }
  if (controlId === "panel_probe" && type === "click") {
    startBusy("probe", "正在探测远端...", doProbe, "正在探测远端...");
    return { handled: true };
  }
  if (controlId === "panel_refresh" && type === "click") {
    startBusy("refresh_local", "正在刷新主机与本机会话...", async () => {
      await discoverHosts();
      await refreshLocalConvs();
      setNotice("success", "刷新完成", `${state.hosts.length} 台主机 · ${state.localConvs.length} 个本机会话`);
    });
    return { handled: true };
  }
  if ((controlId === "host_select" || controlId === "panel_host") && type === "change") {
    state.selectedHostId = String(unwrapSelectValue(value) || "");
    state.probeState = "idle";
    state.remoteFetchSeq += 1;
    state.remoteConvs = [];
    state.remoteLoaded = false;
    state.remoteError = "";
    publishUI();
    if (state.activeView === "pull" && state.getSelectedHost()) {
      startBusy("refresh_remote", "正在自动读取远端会话...", () => doRefreshRemote());
    }
    return { handled: true };
  }
  if (controlId === "active_view" && type === "change") {
    state.activeView = String(value || "send");
    publishUI();
    if (state.activeView === "pull") {
      maybeAutoLoadRemote();
    }
    return { handled: true };
  }
  if (controlId === "btn_toggle_manual" && type === "click") {
    state.manualExpanded = !state.manualExpanded;
    publishUI();
    return { handled: true };
  }

  // Lag-free text inputs (update memory without re-rendering full form per keystroke)
  if (type === "input") {
    if (controlId === "local_search") {
      state.localSearch = String(value || "");
      return { handled: true };
    }
    if (controlId === "remote_search") {
      state.remoteSearch = String(value || "");
      return { handled: true };
    }
    if (controlId === "manual_user") {
      state.manualHost.user = String(value || "").trim();
      return { handled: true };
    }
    if (controlId === "manual_host") {
      state.manualHost.host = String(value || "").trim();
      return { handled: true };
    }
    if (controlId === "manual_port") {
      state.manualHost.port = Number(value || 22) || 22;
      return { handled: true };
    }
    if (controlId === "opt_prefix_text_send" || controlId === "opt_prefix_text_pull") {
      state.opts.prefixText = String(value || "");
      return { handled: true };
    }
    if (controlId === "opt_merged_prefix_text") {
      state.opts.mergedPrefixText = String(value || "");
      return { handled: true };
    }
  }

  // Selection changes on tables
  if (type === "change") {
    if (controlId === "local_conv_table") {
      state.selectedLocalId = String(value || "");
      publishUI();
      return { handled: true };
    }
    if (controlId === "remote_conv_table") {
      state.selectedRemoteId = String(value || "");
      publishUI();
      return { handled: true };
    }
    if (controlId === "mapping_table") {
      state.selectedMappingId = String(value || "");
      publishUI();
      return { handled: true };
    }

    if (controlId === "opt_transfer_mode_send" || controlId === "opt_transfer_mode_pull") {
      const m = String(unwrapSelectValue(value) || "native");
      state.opts.transferMode = ["native", "handover_full", "handover_summary"].includes(m) ? m : "native";
      state.opts.fullMode = state.opts.transferMode === "handover_full";
      publishUI();
      return { handled: true };
    }

    // Checkboxes
    const boolMap = {
      opt_artifacts: () => (state.opts.includeArtifacts = Boolean(value)),
      opt_uploads: () => (state.opts.includeUploads = Boolean(value)),
      opt_ws_docs: () => (state.opts.includeWorkspaceDocs = Boolean(value)),
      opt_ws_docs_pull: () => (state.opts.includeWorkspaceDocs = Boolean(value)),
      opt_auto_prompt: () => (state.opts.autoPrompt = Boolean(value)),
      opt_add_prefix: () => (state.opts.addPrefix = Boolean(value)),
      opt_pull_native_prefix: () => (state.opts.pullAddNativePrefix = Boolean(value)),
      opt_pull_incr: () => (state.opts.pullIncrementalOnly = Boolean(value)),
      opt_pull_create: () => (state.opts.pullCreateLocal = Boolean(value)),
      opt_pull_prefix: () => (state.opts.pullAddMergedPrefix = Boolean(value)),
      opt_pull_mirror: () => (state.opts.pullMirrorToOriginBrain = Boolean(value)),
    };
    if (boolMap[controlId]) {
      boolMap[controlId]();
      publishUI();
      return { handled: true };
    }
    if (controlId === "opt_archived") {
      state.opts.includeArchived = Boolean(value);
      startBusy("refresh_local", "正在刷新本机会话...", refreshLocalConvs);
      return { handled: true };
    }
  }

  // Buttons (all async work runs via startBusy so sendEvent returns in <20ms)
  if (type === "click") {
    if (controlId === "btn_probe") {
      startBusy("probe", "正在探测远端 Antigravity 服务...", doProbe, "正在探测远端...");
    } else if (controlId === "btn_reload_hosts") {
      startBusy("refresh_local", "正在重新发现 SSH 主机...", async () => {
        await discoverHosts();
        setNotice("success", `已发现 ${state.hosts.length} 台主机`);
      });
    } else if (controlId === "btn_apply_manual") {
      if (!state.manualHost.host) {
        setNotice("warning", "请填写主机地址或 IP");
        publishUI();
      } else {
        startBusy("refresh_local", "正在应用手动主机...", async () => {
          await discoverHosts();
          const sig = `${state.manualHost.user}@${state.manualHost.host}:${state.manualHost.port || 22}`;
          const hit = state.hosts.find((h) => h.id === `manual:${sig}` || `${h.user}@${h.host}:${h.port}` === sig);
          if (hit) state.selectedHostId = hit.id;
          state.probeState = "idle";
          state.remoteFetchSeq += 1;
          state.remoteConvs = [];
          state.remoteLoaded = false;
          state.remoteError = "";
          setNotice("success", `已切换目标主机：${state.manualHost.host}`);
          if (state.activeView === "pull" && state.getSelectedHost()) {
            await doRefreshRemote({ silent: false });
          }
        });
      }
    } else if (controlId === "btn_refresh_local") {
      startBusy("refresh_local", "正在刷新本机会话...", async () => {
        await refreshLocalConvs();
        setNotice("success", `本机共 ${state.localConvs.length} 个会话`);
      });
    } else if (controlId === "btn_preview_local") {
      const conv = state.localConvs.find((c) => c.id === state.selectedLocalId);
      if (!conv) return { handled: true };
      const mode = state.opts.transferMode || "native";
      startBusy("preview", "正在生成打包预览...", async (onProgress) => {
        onProgress(35, `正在备份/统计「${conv.title}」...`);
        if (mode === "native") {
          const pack = await buildNativeBundleFile(conv, {
            ...state.opts,
            maxFileMb: state.settings.maxFileMb,
          });
          try {
            const mf = pack.manifest;
            state.sendSummaryMd =
              `**原生完整对话打包预览（未发送）**\n` +
              `- 标题：${mf.display_title || mf.title}\n` +
              `- 压缩包大小：\`${formatBytes(pack.bundleSize)}\`（SQLite DB \`${formatBytes(mf.db_size)}\`，${mf.step_count} steps）\n` +
              `- brain 文件：${mf.brain_file_count} 个 · 工作区文档：${mf.doc_count} 个\n` +
              `- 含摘要索引：${mf.has_summary ? "是" : "否"} · 含注解标题：${mf.has_annotation ? "是" : "否"}\n` +
              (pack.warnings.length ? `- 提醒：${pack.warnings.join("；")}\n` : "");
            setNotice("info", "原生打包预览完成");
          } finally {
            fs.rmSync(pack.tmpDir, { recursive: true, force: true });
          }
        } else {
          const { gzBuf, manifest, warnings } = buildConversationBundle(conv, {
            ...state.opts,
            fullMode: mode === "handover_full",
            model: state.settings.model,
            maxFileMb: state.settings.maxFileMb,
            maxInlineChars: state.settings.maxInlineChars,
          });
          state.sendSummaryMd =
            `**交接续聊打包预览（${manifest.full_mode ? "完整日志附件" : "精简摘要"}，未发送）**\n` +
            `- 标题：${manifest.remote_title}\n` +
            `- 压缩包大小：\`${formatBytes(gzBuf.length)}\`\n` +
            `- 用户轮次：${manifest.turn_count} · 附件/文档：${manifest.artifact_count}\n` +
            `- 对话字符数：${manifest.history_chars}\n` +
            (manifest.inline_truncated ? "- 提示：首条消息内联末尾最新对话，完整内容见包内 Markdown 与 JSONL\n" : "") +
            (warnings.length ? `- 提醒：${warnings.join("；")}\n` : "");
          setNotice("info", "打包预览完成");
        }
      }, "正在预览打包...");
    } else if (controlId === "btn_send_conv") {
      const conv = state.localConvs.find((c) => c.id === state.selectedLocalId);
      if (!conv) return { handled: true };
      const mode = state.opts.transferMode || "native";
      startBusy(
        "send",
        `发送中：${conv.title}`,
        async (onProgress) => {
          if (mode === "native") {
            const res = await sendNativeConversationRemote(conv, state.getSelectedHost(), state.opts, state.settings, addLog, onProgress);
            state.sendSummaryMd =
              `**原生完整对话发送成功**\n` +
              `- 会话标题：${res.remote_title}（\`${res.remote_conversation_id}\`）\n` +
              `- 原生步骤：${res.step_count} steps · brain ${res.brain_files_copied} 文件 · 文档 ${res.workspace_docs_copied} 个\n` +
              `- 传输大小：\`${formatBytes(res.bundleSize)}\`\n` +
              `- 远端备份目录：\`${res.backup_dir}\`\n` +
              `- 工作区文档目录：\`${res.remote_dir}/workspace_docs\`\n` +
              (res.remapped_project ? "- 跨系统映射：远端不存在原项目 ID，已归入 `outside-of-project` 确保列表可见\n" : "") +
              (res.ls_alive ? "\n> **提示**：远端 Antigravity 服务正在运行，请**完全重启远端 Antigravity / 重连 SSH 窗口**后在左侧列表查看完整对话与时间线。\n" : "") +
              (res.warnings?.length ? `- 提醒：${res.warnings.join("；")}\n` : "");
            onProgress(92, "正在刷新会话列表...");
            await refreshLocalConvs();
            await doRefreshRemote({ silent: true });
            setNotice("success", "发送完成（原生完整对话）", "重启远端 Antigravity 后显示完整历史");
            safeNotify("发送成功", `${res.remote_title} (${res.step_count} steps)`, "success");
          } else {
            const res = await sendConversationRemote(
              conv,
              state.getSelectedHost(),
              { ...state.opts, fullMode: mode === "handover_full" },
              state.settings,
              addLog,
              onProgress,
            );
            state.sendSummaryMd =
              `**发送成功（交接新建模式）**\n` +
              `- 远端会话标题：${res.remote_title}\n` +
              `- 远端会话 ID：\`${res.remote_conversation_id}\`\n` +
              `- 远端文件目录：\`${res.remote_dir}\`\n` +
              `- 传输大小：\`${formatBytes(res.bundleSize)}\`（提取 ${res.extracted_files} 个文件）\n` +
              (res.warnings?.length ? `- 提醒：${res.warnings.join("；")}\n` : "");
            if (res.handover_prompt) {
              const copied = await copyToClipboard(res.handover_prompt);
              state.sendSummaryMd += copied ? "\n已将交接提示词复制到剪贴板。" : "\n请打开远端会话并粘贴交接提示词。";
            }
            onProgress(92, "正在刷新会话列表...");
            await refreshLocalConvs();
            await doRefreshRemote({ silent: true });
            setNotice("success", "发送完成", `ID: ${String(res.remote_conversation_id).slice(0, 8)}`);
            safeNotify("发送成功", `${res.remote_title} 已创建`, "success");
          }
        },
        `正在发送「${conv.title}」...`,
      );
    } else if (controlId === "btn_refresh_remote") {
      startBusy("refresh_remote", "正在读取远端会话列表...", doRefreshRemote, "正在读取远端会话...");
    } else if (controlId === "btn_dry_run_pull") {
      const rc = state.remoteConvs.find((c) => c.id === state.selectedRemoteId);
      if (!rc) return { handled: true };
      const mode = state.opts.transferMode || "native";
      startBusy(
        "dryrun",
        mode === "native" ? `预检中：${rc.title}` : `预检增量：${rc.title}`,
        async () => {
          if (mode === "native") {
            const info = await dryRunPullNativeRemote(rc, state.getSelectedHost(), state.opts, state.settings);
            state.pullSummaryMd =
              `**原生完整对话预检（未修改本机）**\n` +
              `- 标题：${info.title}（\`${info.conversation_id}\`）\n` +
              `- SQLite 数据库：\`${formatBytes(info.db_size)}\`（${info.step_count} steps）\n` +
              `- brain 目录：${info.brain_file_count} 文件（\`${formatBytes(info.brain_size)}\`）\n` +
              `- 工作区修改文档：${info.doc_count} 个\n` +
              `- 含摘要索引：${info.has_summary ? "是" : "否"} · 含注解标题：${info.has_annotation ? "是" : "否"}\n` +
              (info.warnings?.length ? `- 提醒：${info.warnings.join("；")}\n` : "");
            setNotice("info", "原生预检完成", `${info.step_count} steps · DB ${formatBytes(info.db_size)}`);
          } else {
            const info = await dryRunPullRemote(
              rc,
              state.getSelectedHost(),
              { ...state.opts, fullMode: mode === "handover_full" },
              state.settings,
            );
            state.pullSummaryMd =
              `**增量预检结果（${info.full_mode ? "完整日志附件" : "精简摘要"}，未修改本机）**\n` +
              `- 日志源：\`${info.source_log || "transcript.jsonl"}\`\n` +
              `- 新增对话轮次：${info.delta_turns}（总计 ${info.full_turns} 轮，step ≤ ${info.remote_max_step}）\n` +
              `- 新增 Markdown 字符数：${info.delta_chars || 0}（全部 ${info.full_chars || 0}）\n` +
              `- 可拉回附件/生成文档：${info.doc_count} 个\n` +
              (info.warnings?.length ? `- 提醒：${info.warnings.join("；")}\n` : "");
            setNotice("info", "增量预检完成", `新增 ${info.delta_turns} 轮 · 文档 ${info.doc_count} 个`);
          }
        },
        "正在预检远端会话...",
      );
    } else if (controlId === "btn_pull_merge") {
      const rc = state.remoteConvs.find((c) => c.id === state.selectedRemoteId);
      if (!rc) return { handled: true };
      const mode = state.opts.transferMode || "native";
      startBusy(
        "pull",
        `拉回中：${rc.title}`,
        async (onProgress) => {
          if (mode === "native") {
            const res = await pullNativeConversationRemote(rc, state.getSelectedHost(), state.opts, state.settings, addLog, onProgress);
            state.pullSummaryMd =
              `**原生完整对话拉回完成**\n` +
              `- 会话标题：${res.title}（\`${res.conversation_id}\`）\n` +
              `- 原生步骤：${res.step_count} steps · brain ${res.brain_files_copied} 文件 · 文档 ${res.doc_count} 个\n` +
              `- 传输大小：\`${formatBytes(res.bundle_size)}\`\n` +
              `- 本机备份目录：\`${res.backup_dir}\`\n` +
              (res.docs_dir ? `- 工作区文档目录：\`${res.docs_dir}\`\n` : "") +
              (res.remapped_project ? "- 跨系统映射：本机不存在原项目 ID，已归入 `outside-of-project` 确保左侧可见\n" : "") +
              (res.db_deferred
                ? `\n> **注意**：本机原会话 \`.db\` 正在被运行中的 Antigravity 占用。请先**完全退出 Antigravity（含托盘）**，双击运行 \`${res.reapply_cmd}\`，再重新打开 Antigravity。\n`
                : `\n> **最后一步**：请**完全退出并重新打开 Antigravity**（确保后台服务重启），即可在左侧列表打开并看到全部历史对话气泡、工具调用与右侧圆点时间线。\n> 若退出时旧缓存覆盖了索引，可双击运行 \`${res.reapply_cmd}\` 一键恢复。\n`) +
              (res.warnings?.length ? `- 提醒：${res.warnings.join("；")}\n` : "");
            onProgress(95, "正在刷新本机会话列表...");
            await refreshLocalConvs();
            setNotice(
              res.db_deferred ? "warning" : "success",
              res.db_deferred ? "拉回文件已就绪，待退出客户端后应用" : "拉回完成（原生完整对话）",
              res.db_deferred ? `运行 ${path.basename(res.reapply_cmd)}` : "完全重启 Antigravity 后显示完整对话",
            );
            safeNotify("拉回完成", `${res.title} (${res.step_count} steps)`, res.db_deferred ? "info" : "success");
          } else {
            const res = await pullAndMergeRemote(
              rc,
              state.getSelectedHost(),
              { ...state.opts, fullMode: mode === "handover_full" },
              state.settings,
              addLog,
              onProgress,
            );
            state.lastDeltaText = res.clipboard_delta || "";
            const copied = state.lastDeltaText ? await copyToClipboard(state.lastDeltaText) : false;
            state.pullSummaryMd =
              `**拉回合并完成（${res.full_mode ? "完整日志附件" : "精简摘要"}）**\n` +
              `- 新增轮次：${res.delta_turns} · 同步文档：${res.doc_count} 个\n` +
              `- 合并记录：\`${res.merged_history_path}\`\n` +
              `- 远端完整 Markdown：\`${res.remote_full_history_path}\`\n` +
              (res.remote_transcript_full_path ? `- 远端完整原始 JSONL：\`${res.remote_transcript_full_path}\`\n` : "") +
              `- 同步文档目录：\`${res.docs_dir}\`\n` +
              (res.origin_brain_docs_dir ? `- 原会话镜像目录：\`${res.origin_brain_docs_dir}\`\n` : "") +
              (res.new_local_id ? `- 已新建本机合并会话：${res.new_local_title}（\`${res.new_local_id.slice(0, 8)}\`）\n` : "") +
              (copied ? "\n已将增量摘要复制到剪贴板。" : "");
            onProgress(95, "正在刷新本机会话列表...");
            await refreshLocalConvs();
            setNotice("success", "拉回完成", `新增 ${res.delta_turns} 轮 · 文档 ${res.doc_count} 个`);
            safeNotify("拉回完成", `${res.delta_turns} 轮增量 · ${res.doc_count} 个文档`, "success");
          }
        },
        `正在拉回「${rc.title}」...`,
      );
    } else if (controlId === "btn_copy_delta") {
      if (state.lastDeltaText) {
        const ok = await copyToClipboard(state.lastDeltaText);
        setNotice(ok ? "success" : "warning", ok ? "已复制增量内容到剪贴板" : "复制失败，请检查系统剪贴板工具");
        publishUI();
      }
    } else if (controlId === "btn_open_synced") {
      openLocalFolder(getSyncedRoot());
      setNotice("info", "已打开同步文档目录", getSyncedRoot());
      publishUI();
    } else if (controlId === "btn_delete_mapping") {
      if (state.selectedMappingId) {
        state.registry = deleteMapping(state.selectedMappingId);
        state.selectedMappingId = "";
        setNotice("success", "已移除关联记录");
        publishUI();
      }
    }
  }

  return { handled: true };
}

function handleHostResponse(payload) {
  if (!payload || !payload.requestId) return false;
  const pending = pendingHostCalls.get(payload.requestId);
  if (payload.type === "hostCallProgress") return true;
  if (!pending || !payload.result) return false;
  pendingHostCalls.delete(payload.requestId);
  if (payload.result.status === "ok") pending.resolve(payload.result.value);
  else pending.reject(new Error(payload.result.error?.message || "Host API error"));
  return true;
}

async function handleRequest(envelope) {
  const payload = envelope?.payload;
  if (!payload) return;
  if (handleHostResponse(payload)) return;

  const requestId = payload.requestId;
  const reqType = payload.kind?.type;
  switch (reqType) {
    case "activate": {
      const perms = payload.kind?.permissions?.allowedHostApis;
      allowedHostApis = new Set(Array.isArray(perms) ? perms : []);
      await loadPluginSettings();
      await discoverHosts();
      publishUI();
      writeFrame({ type: "runtimeReady" });
      respondOk(requestId, { activated: true });
      // Populate local (and online remote) conversations right after activation so activate stays <100ms.
      refreshLocalConvs()
        .then(async () => {
          publishUI();
          const host = state.getSelectedHost();
          if (host && host.online && !state.remoteLoaded && !state.busy) {
            await doRefreshRemote({ silent: true });
            publishUI();
          }
        })
        .catch(() => {});
      break;
    }
    case "sendEvent": {
      const ev = payload.kind?.event;
      if (ev?.name === "ui.event") {
        const res = await handleUiEvent(ev);
        respondOk(requestId, res);
      } else {
        respondOk(requestId, { ignored: true });
      }
      break;
    }
    case "dispatchCommand":
      respondError(requestId, "unknown_command", `Unsupported command: ${payload.kind?.command || ""}`);
      break;
    case "health":
      respondOk(requestId, { ok: true });
      break;
    case "deactivate":
    case "kill":
      stopping = true;
      process.stdout.write(
        `${JSON.stringify({
          protocolVersion: 1,
          requestId,
          payload: { requestId, result: { status: "ok", value: { stopped: true } } },
        })}\n`,
        () => process.exit(0),
      );
      break;
    default:
      respondError(requestId, "unsupported_request", `Unsupported request ${reqType || "unknown"}`);
  }
}

readline
  .createInterface({ input: process.stdin, crlfDelay: Infinity })
  .on("line", (line) => {
    if (!line.trim()) return;
    let envelope;
    try {
      envelope = JSON.parse(line);
    } catch {
      process.stderr.write("AGY Session Sync received invalid JSON frame.\n");
      return;
    }
    handleRequest(envelope).catch((err) => {
      process.stderr.write(`AGY Session Sync error: ${err.message}\n`);
      const reqId = envelope?.payload?.requestId;
      if (reqId) respondError(reqId, "internal_error", err.message);
    });
  });
