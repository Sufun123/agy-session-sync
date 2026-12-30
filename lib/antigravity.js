// SPDX-License-Identifier: MIT
"use strict";

const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { getAgyRoot, getBrainDir, loadRegistry } = require("./config");
const { dirSizeQuick, formatIsoLocal } = require("./transcript");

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

function callConversationService(addr, csrfToken, method, payload, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const [host, portStr] = String(addr).split(":");
    const body = Buffer.from(JSON.stringify(payload || {}), "utf8");
    const req = http.request(
      {
        hostname: host || "127.0.0.1",
        port: Number(portStr || 80),
        path: `/product.v1.ConversationService/${method}`,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": body.length,
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": csrfToken,
        },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`ConversationService HTTP ${res.statusCode}: ${text.slice(0, 240)}`));
          }
          try {
            resolve(text.trim() ? JSON.parse(text) : {});
          } catch (e) {
            reject(new Error(`Invalid JSON from ConversationService: ${e.message}`));
          }
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error(`ConversationService timeout after ${timeoutMs}ms`));
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

async function discoverLocalServer() {
  const envAddr = String(process.env.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const envTok = String(process.env.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  if (envAddr && envTok) {
    try {
      await callConversationService(envAddr, envTok, "ListConversations", { pageSize: 1 }, 2500);
      return { addr: envAddr, token: envTok, source: "env", version: "" };
    } catch {
      // fall through to daemon files
    }
  }

  const daemonDir = path.join(getAgyRoot(), "daemon");
  if (!fs.existsSync(daemonDir)) {
    throw new Error(`未找到本地 Antigravity daemon 目录：${daemonDir}。请先打开本地 Antigravity 客户端。`);
  }

  const candidates = fs
    .readdirSync(daemonDir)
    .filter((name) => /^(hub|ls)_.*\.json$/.test(name))
    .map((name) => {
      const full = path.join(daemonDir, name);
      let mtime = 0;
      try {
        mtime = fs.statSync(full).mtimeMs;
      } catch {
        // ignore
      }
      return { name, full, mtime };
    })
    .sort((a, b) => b.mtime - a.mtime);

  const errors = [];
  for (const cand of candidates) {
    let info;
    try {
      info = JSON.parse(fs.readFileSync(cand.full, "utf8"));
    } catch {
      continue;
    }
    const pid = Number(info.pid || 0);
    const port = Number(info.httpPort || 0);
    const tok = String(info.csrfToken || "");
    if (!port || !tok) continue;
    if (pid && !isPidAlive(pid)) continue;
    const addr = `127.0.0.1:${port}`;
    try {
      await callConversationService(addr, tok, "ListConversations", { pageSize: 1 }, 1500);
      return {
        addr,
        token: tok,
        source: cand.name,
        version: String(info.lsVersion || ""),
        pid,
      };
    } catch (err) {
      errors.push(`${cand.name}: ${err.message}`);
    }
  }

  const hint = errors.length ? errors.slice(0, 3).join("; ") : "无活跃语言服务进程";
  throw new Error(`未检测到正在运行的本地 Antigravity 服务（${hint}）。请确认 Antigravity 客户端已打开。`);
}

async function listLocalConversations(opts = {}) {
  const includeArchived = Boolean(opts.includeArchived);
  const pageSize = Number(opts.pageSize || 100);
  const server = await discoverLocalServer();
  const reg = loadRegistry().mappings;
  const res = await callConversationService(
    server.addr,
    server.token,
    "ListConversations",
    { pageSize, includeArchived },
    10000,
  );

  const items = (res.conversations || []).map((c) => {
    const cid = String(c.id || "");
    const ann = c.annotations || {};
    const st = c.state || {};
    const meta = c.metadata || {};
    const title = String(ann.title || st.summary || "(未命名会话)").trim();
    const brain = getBrainDir(cid);
    const tp = path.join(brain, ".system_generated", "logs", "transcript.jsonl");
    const mapping = reg[cid] || null;
    return {
      id: cid,
      title,
      run_state: st.runState || "",
      update_time: st.updateTime || "",
      update_local: formatIsoLocal(st.updateTime || ""),
      has_transcript: fs.existsSync(tp),
      brain_size: fs.existsSync(brain) ? dirSizeQuick(brain) : 0,
      archived: Boolean(ann.archived),
      summary: String(st.summary || "").trim(),
      tags: [...(meta.tags || []), ...(ann.tags || [])],
      linked_remote_id: mapping ? mapping.remote_id || "" : "",
      last_sync_at: mapping ? mapping.last_sync_at || "" : "",
    };
  });

  return { server, conversations: items };
}

module.exports = {
  isPidAlive,
  callConversationService,
  discoverLocalServer,
  listLocalConversations,
};
