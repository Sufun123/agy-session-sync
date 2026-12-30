// SPDX-License-Identifier: MIT
"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function expandHome(p) {
  const s = String(p || "").trim();
  if (s === "~") return os.homedir();
  if (s.startsWith("~/") || s.startsWith("~\\")) return path.join(os.homedir(), s.slice(2));
  return s;
}

function buildSshArgs(host, opts = {}) {
  const timeoutSec = Number(opts.connectTimeout || 8);
  const strict = String(opts.strictHostKey || host.strictHostKey || "accept-new").trim().toLowerCase();
  const port = Number(host.port || 22);
  const identity = String(opts.identityFile || host.identityFile || "").trim();
  const user = String(host.user || "").trim();
  const addr = String(host.host || "").trim();
  if (!addr) throw new Error("目标主机地址不能为空。");

  const args = [
    "-o", "BatchMode=yes",
    "-o", `ConnectTimeout=${timeoutSec}`,
  ];
  if (["accept-new", "yes", "no"].includes(strict)) {
    args.push("-o", `StrictHostKeyChecking=${strict}`);
  }
  args.push("-p", String(port));
  if (identity) {
    args.push("-i", expandHome(identity));
  }
  args.push(user ? `${user}@${addr}` : addr);
  return args;
}

function buildRemotePythonCommand(script, params = null) {
  const scriptB64 = Buffer.from(script, "utf8").toString("base64");
  if (params !== null && params !== undefined) {
    const paramB64 = Buffer.from(JSON.stringify(params), "utf8").toString("base64");
    return `python3 -c "import base64, sys; sys.argv=['remote', '${paramB64}']; exec(base64.b64decode('${scriptB64}').decode('utf-8'))"`;
  }
  return `python3 -c "import base64; exec(base64.b64decode('${scriptB64}').decode('utf-8'))"`;
}

function runRemotePython(host, script, opts = {}) {
  const {
    params = null,
    stdinBuf = null,
    stdinFile = "",
    stdoutFile = "",
    timeoutMs = 120000,
    identityFile = "",
    strictHostKey = "accept-new",
  } = opts;
  const cmd = buildRemotePythonCommand(script, params);
  const sshArgs = [...buildSshArgs(host, { identityFile, strictHostKey }), cmd];

  return new Promise((resolve, reject) => {
    const child = spawn("ssh", sshArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const outChunks = [];
    const errChunks = [];
    let outStream = null;
    let outBytes = 0;
    let settled = false;

    const finishError = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (outStream) {
        try {
          outStream.destroy();
        } catch {
          // ignore
        }
      }
      reject(err);
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      finishError(new Error(`SSH 执行超时（${Math.round(timeoutMs / 1000)}s）。`));
    }, timeoutMs);

    if (stdoutFile) {
      fs.mkdirSync(path.dirname(stdoutFile), { recursive: true });
      outStream = fs.createWriteStream(stdoutFile);
      outStream.on("error", (err) => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        finishError(new Error(`写入临时输出文件失败：${err.message}`));
      });
      child.stdout.on("data", (chunk) => {
        outBytes += chunk.length;
      });
      child.stdout.pipe(outStream);
    } else {
      child.stdout.on("data", (chunk) => outChunks.push(chunk));
    }
    child.stderr.on("data", (chunk) => errChunks.push(chunk));
    child.on("error", (err) => finishError(new Error(`无法启动 ssh 命令：${err.message}`)));
    child.on("close", (code) => {
      if (settled) return;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          code: Number(code ?? 1),
          stdout: stdoutFile ? Buffer.alloc(0) : Buffer.concat(outChunks),
          stdoutBytes: outBytes,
          stderr: Buffer.concat(errChunks),
        });
      };
      if (outStream) {
        if (outStream.writableEnded || outStream.closed) done();
        else outStream.once("finish", done);
      } else {
        done();
      }
    });

    child.stdin.on("error", () => {
      // Ignore EPIPE when remote ssh exits early; stderr reports the real cause.
    });
    if (stdinFile) {
      const rs = fs.createReadStream(stdinFile);
      rs.on("error", (err) => {
        try {
          child.kill();
        } catch {
          // ignore
        }
        finishError(new Error(`读取临时上传文件失败：${err.message}`));
      });
      rs.pipe(child.stdin);
    } else if (stdinBuf && stdinBuf.length > 0) {
      child.stdin.end(stdinBuf);
    } else {
      child.stdin.end();
    }
  });
}

function copyToClipboard(text) {
  return new Promise((resolve) => {
    if (!text) return resolve(false);
    let cmd;
    let args;
    let payload;
    if (process.platform === "win32") {
      cmd = "clip.exe";
      args = [];
      // Windows clip.exe expects UTF-16LE with BOM for reliable CJK support
      payload = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(String(text), "utf16le")]);
    } else if (process.platform === "darwin") {
      cmd = "pbcopy";
      args = [];
      payload = Buffer.from(String(text), "utf8");
    } else {
      cmd = "xclip";
      args = ["-selection", "clipboard"];
      payload = Buffer.from(String(text), "utf8");
    }
    try {
      const child = spawn(cmd, args, { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
      child.on("error", () => resolve(false));
      child.on("close", (code) => resolve(code === 0));
      child.stdin.on("error", () => resolve(false));
      child.stdin.end(payload);
    } catch {
      resolve(false);
    }
  });
}

function openLocalFolder(dirPath) {
  try {
    const target = String(dirPath || "");
    if (!target) return false;
    const cmd = process.platform === "win32" ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open";
    const child = spawn(cmd, [target], { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  buildSshArgs,
  buildRemotePythonCommand,
  runRemotePython,
  copyToClipboard,
  openLocalFolder,
};
