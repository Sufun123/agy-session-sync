// SPDX-License-Identifier: MIT
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function getAgyRoot() {
  return path.join(os.homedir(), ".gemini", "antigravity");
}

function getBrainDir(convId) {
  return path.join(getAgyRoot(), "brain", String(convId || ""));
}

function getConversationsDir() {
  return path.join(getAgyRoot(), "conversations");
}

function getAnnotationsDir() {
  return path.join(getAgyRoot(), "annotations");
}

function getSummariesDbPath() {
  return path.join(getAgyRoot(), "conversation_summaries.db");
}

function getSummariesProtoPath() {
  return path.join(getAgyRoot(), "agyhub_summaries_proto.pb");
}

function getBackupsRoot() {
  const dir = path.join(getAgyRoot(), "sync_backups");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getPendingNativeRoot() {
  const dir = path.join(getAgyRoot(), "pending_native_sync");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getSyncedRoot() {
  const dir = path.join(getAgyRoot(), "synced_from_remote");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getRegistryPath() {
  return path.join(getAgyRoot(), "agy_session_sync_registry.json");
}

function formatNow() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatCompactTimestamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function loadRegistry(customPath) {
  const target = customPath || getRegistryPath();
  try {
    const raw = JSON.parse(fs.readFileSync(target, "utf8"));
    if (raw && typeof raw === "object" && raw.mappings && typeof raw.mappings === "object") {
      return { mappings: raw.mappings };
    }
  } catch {
    // ignore missing or corrupt file
  }
  return { mappings: {} };
}

function saveRegistry(reg, customPath) {
  const target = customPath || getRegistryPath();
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify({ mappings: reg.mappings || {} }, null, 2) + "\n", "utf8");
}

function recordMapping({
  winId,
  remoteId,
  title,
  host,
  remoteDir,
  lastSentWinStep = null,
  lastPulledRemoteStep = null,
  registryPath = null,
}) {
  const reg = loadRegistry(registryPath);
  const existing = reg.mappings[winId] || {};
  const next = {
    ...existing,
    win_id: winId,
    remote_id: remoteId,
    title: title || existing.title || "",
    remote_host: host.host || "",
    remote_user: host.user || "",
    remote_port: Number(host.port || 22),
    last_sync_at: formatNow(),
  };
  if (remoteDir) next.remote_dir = remoteDir;
  if (lastSentWinStep !== null && lastSentWinStep !== undefined) {
    next.last_sent_win_step = Number(lastSentWinStep);
  }
  if (lastPulledRemoteStep !== null && lastPulledRemoteStep !== undefined) {
    next.last_pulled_remote_step = Number(lastPulledRemoteStep);
  }
  reg.mappings[winId] = next;
  saveRegistry(reg, registryPath);
  return next;
}

function deleteMapping(winId, registryPath = null) {
  const reg = loadRegistry(registryPath);
  delete reg.mappings[winId];
  saveRegistry(reg, registryPath);
  return reg;
}

/**
 * Parse ~/.ssh/config into deduplicated concrete Host entries.
 */
function parseSshConfigHosts(configPath) {
  const target = configPath || path.join(os.homedir(), ".ssh", "config");
  if (!fs.existsSync(target)) return [];
  const text = fs.readFileSync(target, "utf8");
  const blocks = [];
  let current = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = line.match(/^(\S+)\s+(.+)$/);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const val = match[2].trim();

    if (key === "host") {
      if (current) blocks.push(current);
      const aliases = val.split(/\s+/).filter((a) => !a.includes("*") && !a.includes("?"));
      current = aliases.length
        ? { alias: aliases[0], host: aliases[0], user: "", port: 22, identityFile: "" }
        : null;
      continue;
    }
    if (!current) continue;
    if (key === "hostname") current.host = val;
    else if (key === "user") current.user = val;
    else if (key === "port") {
      const p = parseInt(val, 10);
      if (Number.isFinite(p) && p > 0) current.port = p;
    } else if (key === "identityfile") {
      current.identityFile = val.replace(/^["']|["']$/g, "");
    }
  }
  if (current) blocks.push(current);

  const seen = new Set();
  const out = [];
  for (const b of blocks) {
    if (!b.host) continue;
    const sig = `${b.user}@${b.host}:${b.port}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push({
      id: `sshcfg:${sig}`,
      name: b.alias || b.host,
      host: b.host,
      user: b.user || "",
      port: b.port || 22,
      group: "SSH Config",
      identityFile: b.identityFile || "",
      source: "ssh-config",
      online: false,
    });
  }
  return out;
}

module.exports = {
  getAgyRoot,
  getBrainDir,
  getConversationsDir,
  getAnnotationsDir,
  getSummariesDbPath,
  getSummariesProtoPath,
  getBackupsRoot,
  getPendingNativeRoot,
  getSyncedRoot,
  getRegistryPath,
  formatNow,
  formatCompactTimestamp,
  loadRegistry,
  saveRegistry,
  recordMapping,
  deleteMapping,
  parseSshConfigHosts,
};
