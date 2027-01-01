// SPDX-License-Identifier: MIT
"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { sanitizeErrorMessage } = require("./config");

const SAFE_USER_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_ALIAS_RE = /^[A-Za-z0-9._-]+$/;
const SAFE_HOST_RE = /^(?:\[[0-9A-Fa-f:]+\]|[A-Za-z0-9.:-]+)$/;
const ALLOWED_STRICT_MODES = new Set(["yes", "accept-new"]);

function expandHome(p) {
  const s = String(p || "").trim();
  if (s === "~") return os.homedir();
  if (s.startsWith("~/") || s.startsWith("~\\")) return path.join(os.homedir(), s.slice(2));
  return s;
}

function validateSshTarget(host) {
  if (!host || typeof host !== "object") {
    throw new Error("目标主机配置无效。");
  }
  // Prefer SSH Config alias so ProxyJump, ProxyCommand, HostName, and IdentityFile remain intact.
  if (host.source === "ssh-config" && host.alias) {
    const alias = String(host.alias).trim();
    if (!alias || alias.startsWith("-") || !SAFE_ALIAS_RE.test(alias)) {
      throw new Error("SSH Config 别名格式不安全，已拒绝连接。");
    }
    return {
      destination: alias,
      useAlias: true,
      port: host.hasExplicitPort ? null : null,
      identityOverride: "",
    };
  }

  const addr = String(host.host || "").trim();
  if (!addr || addr.startsWith("-") || !SAFE_HOST_RE.test(addr) || addr.includes("..")) {
    throw new Error("目标主机地址格式不合法（不允许以 - 开头或包含空白/特殊字符）。");
  }
  const user = String(host.user || "").trim();
  if (user && (user.startsWith("-") || !SAFE_USER_RE.test(user))) {
    throw new Error("SSH 用户名格式不合法。");
  }
  const portNum = Number(host.port ?? 22);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error("SSH 端口必须是 1–65535 的整数。");
  }
  return {
    destination: user ? `${user}@${addr}` : addr,
    useAlias: false,
    port: portNum,
    identityOverride: "",
  };
}

function buildSshArgs(host, opts = {}) {
  const timeoutSec = Math.max(1, Math.min(60, Math.floor(Number(opts.connectTimeout || 8))));
  const rawStrict = String(opts.strictHostKey ?? "yes").trim().toLowerCase();
  if (!ALLOWED_STRICT_MODES.has(rawStrict)) {
    throw new Error("StrictHostKeyChecking 仅允许 yes（严格，推荐）或 accept-new（首次信任），已禁止 no。");
  }
  const validated = validateSshTarget(host);
  const identity = String(opts.identityFile || "").trim();
  if (identity) {
    if (identity.startsWith("-") || /[\r\n\0]/.test(identity)) {
      throw new Error("SSH 私钥路径格式不合法。");
    }
  }

  const args = [
    "-o", "BatchMode=yes",
    "-o", `ConnectTimeout=${timeoutSec}`,
    "-o", `StrictHostKeyChecking=${rawStrict}`,
  ];
  if (!validated.useAlias && validated.port !== null) {
    args.push("-p", String(validated.port));
  }
  if (identity) {
    args.push("-i", expandHome(identity));
  }
  // End of OpenSSH options marker prevents any target string from being parsed as an option.
  args.push("--", validated.destination);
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
    strictHostKey = "yes",
    signal = null,
    onChild = null,
  } = opts;

  if (signal && signal.aborted) {
    return Promise.reject(new Error("操作已取消。"));
  }

  const cmd = buildRemotePythonCommand(script, params);
  const sshArgs = [...buildSshArgs(host, { identityFile, strictHostKey }), cmd];

  return new Promise((resolve, reject) => {
    const child = spawn("ssh", sshArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    if (typeof onChild === "function") onChild(child);

    const outChunks = [];
    const errChunks = [];
    let outStream = null;
    let outBytes = 0;
    let errBytes = 0;
    const MAX_ERR_BYTES = 8192;
    let settled = false;

    const cleanupSignal = () => {
      if (signal && onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const killChild = () => {
      try {
        child.kill();
      } catch {
        // ignore
      }
    };

    const finishError = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupSignal();
      if (outStream) {
        try {
          outStream.destroy();
        } catch {
          // ignore
        }
      }
      if (stdoutFile && fs.existsSync(stdoutFile)) {
        try {
          fs.unlinkSync(stdoutFile);
        } catch {
          // ignore
        }
      }
      reject(err);
    };

    const onAbort = () => {
      killChild();
      finishError(new Error("操作已取消。"));
    };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      killChild();
      finishError(new Error(`SSH 执行超时（${Math.round(timeoutMs / 1000)}s）。`));
    }, timeoutMs);

    if (stdoutFile) {
      fs.mkdirSync(path.dirname(stdoutFile), { recursive: true });
      outStream = fs.createWriteStream(stdoutFile);
      outStream.on("error", (err) => {
        killChild();
        finishError(new Error(`写入临时输出文件失败：${sanitizeErrorMessage(err.message)}`));
      });
      child.stdout.on("data", (chunk) => {
        outBytes += chunk.length;
      });
      child.stdout.pipe(outStream);
    } else {
      child.stdout.on("data", (chunk) => outChunks.push(chunk));
    }
    child.stderr.on("data", (chunk) => {
      if (errBytes < MAX_ERR_BYTES) {
        const take = chunk.subarray(0, MAX_ERR_BYTES - errBytes);
        errChunks.push(take);
        errBytes += take.length;
      }
    });
    child.on("error", (err) => finishError(new Error(`无法启动 ssh 命令：${sanitizeErrorMessage(err.message)}`)));
    child.on("close", (code) => {
      if (settled) return;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupSignal();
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
      // Ignore EPIPE when remote ssh exits early.
    });
    if (stdinFile) {
      const rs = fs.createReadStream(stdinFile);
      rs.on("error", (err) => {
        killChild();
        finishError(new Error(`读取临时上传文件失败：${sanitizeErrorMessage(err.message)}`));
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
  validateSshTarget,
  buildSshArgs,
  buildRemotePythonCommand,
  runRemotePython,
  copyToClipboard,
  openLocalFolder,
};