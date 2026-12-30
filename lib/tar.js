// SPDX-License-Identifier: MIT
"use strict";

/**
 * Zero-dependency POSIX ustar + PAX UTF-8 tar builder and safe extractor.
 * Supports long/Unicode (CJK) paths identically on Windows, macOS, and Linux.
 */

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const BLOCK_SIZE = 512;

function writeOctal(buf, offset, length, value) {
  const oct = Math.max(0, Math.floor(value)).toString(8);
  const str = oct.padStart(length - 1, "0").slice(-(length - 1)) + "\0";
  buf.write(str, offset, length, "ascii");
}

function writeHeader(nameBytes, size, mode, mtimeSec, typeflag) {
  const hdr = Buffer.alloc(BLOCK_SIZE, 0);
  const nameLen = Math.min(nameBytes.length, 100);
  nameBytes.copy(hdr, 0, 0, nameLen);
  writeOctal(hdr, 100, 8, mode);
  writeOctal(hdr, 108, 8, 0);
  writeOctal(hdr, 116, 8, 0);
  writeOctal(hdr, 124, 12, size);
  writeOctal(hdr, 136, 12, mtimeSec);
  hdr.fill(0x20, 148, 156); // checksum placeholder spaces
  hdr.write(typeflag, 156, 1, "ascii");
  hdr.write("ustar\0", 257, 6, "ascii");
  hdr.write("00", 263, 2, "ascii");

  let sum = 0;
  for (let i = 0; i < BLOCK_SIZE; i += 1) sum += hdr[i];
  const chk = sum.toString(8).padStart(6, "0") + "\0 ";
  hdr.write(chk, 148, 8, "ascii");
  return hdr;
}

function buildPaxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let total = Buffer.byteLength(body, "utf8") + 1;
  while (true) {
    const line = `${total}${body}`;
    const byteLen = Buffer.byteLength(line, "utf8");
    if (byteLen === total) return Buffer.from(line, "utf8");
    total = byteLen;
  }
}

function padBlock(size) {
  const rem = size % BLOCK_SIZE;
  return rem === 0 ? Buffer.alloc(0) : Buffer.alloc(BLOCK_SIZE - rem, 0);
}

function isPureAscii(str) {
  for (let i = 0; i < str.length; i += 1) {
    if (str.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

function encodeEntry(arcname, data, opts = {}) {
  const norm = String(arcname).replace(/\\/g, "/");
  const isDir = Boolean(opts.isDir);
  const mode = opts.mode ?? (isDir ? 0o755 : 0o644);
  const mtime = opts.mtimeSec ?? Math.floor(Date.now() / 1000);
  const payload = isDir ? Buffer.alloc(0) : Buffer.from(data);
  const chunks = [];

  const pathBuf = Buffer.from(norm, "utf8");
  const needsPax = !isPureAscii(norm) || pathBuf.length > 99;
  if (needsPax) {
    const paxData = buildPaxRecord("path", norm);
    const paxName = Buffer.from("PaxHeader/entry", "ascii");
    chunks.push(writeHeader(paxName, paxData.length, 0o644, mtime, "x"));
    chunks.push(paxData, padBlock(paxData.length));
  }

  const fallbackName = needsPax
    ? Buffer.from(
        `entry_${Buffer.from(norm).toString("hex").slice(0, 16)}`,
        "ascii",
      )
    : pathBuf;
  chunks.push(
    writeHeader(fallbackName, payload.length, mode, mtime, isDir ? "5" : "0"),
  );
  if (payload.length > 0) {
    chunks.push(payload, padBlock(payload.length));
  }
  return chunks;
}

class TarBuilder {
  constructor() {
    this.chunks = [];
  }

  addBuffer(arcname, buf, opts = {}) {
    this.chunks.push(...encodeEntry(arcname, buf, opts));
  }

  addFile(localPath, arcname) {
    const st = fs.statSync(localPath);
    const data = fs.readFileSync(localPath);
    this.addBuffer(arcname, data, {
      mode: st.mode & 0o777,
      mtimeSec: Math.floor(st.mtimeMs / 1000),
    });
  }

  addDirectory(arcname) {
    this.addBuffer(arcname.endsWith("/") ? arcname : `${arcname}/`, Buffer.alloc(0), {
      isDir: true,
    });
  }

  addPathRecursive(localPath, arcRoot) {
    const st = fs.lstatSync(localPath);
    if (st.isSymbolicLink()) return;
    if (st.isFile()) {
      this.addFile(localPath, arcRoot);
      return;
    }
    if (st.isDirectory()) {
      this.addDirectory(arcRoot);
      const entries = fs.readdirSync(localPath).sort();
      for (const name of entries) {
        const childPath = path.join(localPath, name);
        const childArc = `${arcRoot}/${name}`;
        this.addPathRecursive(childPath, childArc);
      }
    }
  }

  toTarBuffer() {
    return Buffer.concat([...this.chunks, Buffer.alloc(BLOCK_SIZE * 2, 0)]);
  }

  toGzipBuffer() {
    return zlib.gzipSync(this.toTarBuffer());
  }
}

function readCString(buf, start, length) {
  let end = start;
  const max = start + length;
  while (end < max && buf[end] !== 0) end += 1;
  return buf.slice(start, end).toString("utf8");
}

function parseOctal(buf, start, length) {
  const txt = readCString(buf, start, length).trim();
  if (!txt) return 0;
  const v = parseInt(txt, 8);
  return Number.isFinite(v) ? v : 0;
}

function parsePax(buf) {
  const out = {};
  let pos = 0;
  while (pos < buf.length) {
    const sp = buf.indexOf(0x20, pos);
    if (sp < 0) break;
    const len = parseInt(buf.slice(pos, sp).toString("ascii"), 10);
    if (!Number.isFinite(len) || len <= 0 || pos + len > buf.length) break;
    const rec = buf.slice(sp + 1, pos + len - 1).toString("utf8");
    const eq = rec.indexOf("=");
    if (eq > 0) out[rec.slice(0, eq)] = rec.slice(eq + 1);
    pos += len;
  }
  return out;
}

/**
 * Iterate over tar entries without writing to disk.
 * Skips symlinks and hardlinks for security.
 */
function parseTarEntries(tarBuf) {
  const entries = [];
  let offset = 0;
  let pax = {};
  let gnuLongName = null;

  while (offset + BLOCK_SIZE <= tarBuf.length) {
    const hdr = tarBuf.slice(offset, offset + BLOCK_SIZE);
    offset += BLOCK_SIZE;

    let allZero = true;
    for (let i = 0; i < BLOCK_SIZE; i += 1) {
      if (hdr[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = readCString(hdr, 0, 100);
    const prefix = readCString(hdr, 345, 155);
    const size = parseOctal(hdr, 124, 12);
    const typeflag = String.fromCharCode(hdr[156] || 0x30);
    const data = tarBuf.slice(offset, offset + size);
    offset += size + (size % BLOCK_SIZE === 0 ? 0 : BLOCK_SIZE - (size % BLOCK_SIZE));

    if (typeflag === "x") {
      Object.assign(pax, parsePax(data));
      continue;
    }
    if (typeflag === "L") {
      gnuLongName = data.toString("utf8").replace(/\0+$/, "");
      continue;
    }
    if (typeflag === "g") {
      continue;
    }

    const name =
      pax.path ||
      gnuLongName ||
      (prefix ? `${prefix}/${rawName}` : rawName);
    pax = {};
    gnuLongName = null;

    if (typeflag === "1" || typeflag === "2") continue; // block links
    entries.push({
      name,
      isDir: typeflag === "5",
      isFile: typeflag === "0" || typeflag === "\0",
      size,
      data,
    });
  }
  return entries;
}

/**
 * Safely extract a tar buffer (or gzipped tar buffer) into destDir.
 * Blocks path traversal, absolute escapes, symlinks, and hardlinks.
 */
function safeExtractTar(buf, destDir, opts = {}) {
  const isGz = Boolean(opts.gzip);
  const overwrite = opts.overwrite !== false;
  const tarBuf = isGz ? zlib.gunzipSync(buf) : buf;
  const destAbs = path.resolve(destDir);
  fs.mkdirSync(destAbs, { recursive: true });

  const saved = [];
  const skipped = [];
  let totalBytes = 0;

  for (const entry of parseTarEntries(tarBuf)) {
    const rawSlash = String(entry.name || "").replace(/\\/g, "/");
    if (rawSlash.startsWith("/") || /^[A-Za-z]:/.test(rawSlash)) {
      continue;
    }
    const cleaned = path.posix.normalize(rawSlash).replace(/^\/+/, "");
    if (!cleaned || cleaned === "." || cleaned.startsWith("../") || cleaned.includes("/../")) {
      continue;
    }
    const target = path.resolve(destAbs, ...cleaned.split("/"));
    if (target !== destAbs && !target.startsWith(destAbs + path.sep)) {
      continue;
    }
    if (entry.isDir) {
      fs.mkdirSync(target, { recursive: true });
      continue;
    }
    if (!entry.isFile) continue;

    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (fs.existsSync(target) && !overwrite) {
      skipped.push(cleaned);
      continue;
    }
    fs.writeFileSync(target, entry.data);
    totalBytes += entry.data.length;
    saved.push(cleaned);
  }
  return { saved, skipped, totalBytes };
}

function writeStreamChunk(stream, buf) {
  return new Promise((resolve, reject) => {
    if (!buf || !buf.length) return resolve();
    const ok = stream.write(buf);
    if (ok) return resolve();
    const onDrain = () => {
      stream.removeListener("error", onErr);
      resolve();
    };
    const onErr = (err) => {
      stream.removeListener("drain", onDrain);
      reject(err);
    };
    stream.once("drain", onDrain);
    stream.once("error", onErr);
  });
}

/**
 * Stream entries ({ arcname, buffer } or { arcname, filePath }) into a .tar.gz file
 * with minimal memory usage for large SQLite conversation bundles.
 */
async function writeTarGzFile(outPath, entries) {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const gzip = zlib.createGzip({ level: 6 });
  const out = fs.createWriteStream(outPath);
  const done = new Promise((resolve, reject) => {
    out.once("finish", resolve);
    out.once("error", reject);
    gzip.once("error", reject);
  });
  gzip.pipe(out);

  for (const item of entries) {
    const norm = String(item.arcname).replace(/\\/g, "/");
    const isFile = Boolean(item.filePath);
    const st = isFile ? fs.statSync(item.filePath) : null;
    const size = isFile ? st.size : Buffer.byteLength(item.buffer || Buffer.alloc(0));
    const mode = item.mode ?? (isFile ? st.mode & 0o777 : 0o644);
    const mtime = item.mtimeSec ?? (isFile ? Math.floor(st.mtimeMs / 1000) : Math.floor(Date.now() / 1000));
    const pathBuf = Buffer.from(norm, "utf8");
    const needsPax = !isPureAscii(norm) || pathBuf.length > 99;
    if (needsPax) {
      const paxData = buildPaxRecord("path", norm);
      await writeStreamChunk(gzip, writeHeader(Buffer.from("PaxHeader/entry", "ascii"), paxData.length, 0o644, mtime, "x"));
      await writeStreamChunk(gzip, paxData);
      await writeStreamChunk(gzip, padBlock(paxData.length));
    }
    const fallbackName = needsPax
      ? Buffer.from(`entry_${Buffer.from(norm).toString("hex").slice(0, 16)}`, "ascii")
      : pathBuf;
    await writeStreamChunk(gzip, writeHeader(fallbackName, size, mode, mtime, "0"));
    if (isFile) {
      if (size > 0) {
        const rs = fs.createReadStream(item.filePath, { highWaterMark: 65536 });
        for await (const chunk of rs) {
          await writeStreamChunk(gzip, chunk);
        }
      }
    } else if (size > 0) {
      await writeStreamChunk(gzip, Buffer.from(item.buffer));
    }
    await writeStreamChunk(gzip, padBlock(size));
  }
  await writeStreamChunk(gzip, Buffer.alloc(BLOCK_SIZE * 2, 0));
  gzip.end();
  await done;
  return fs.statSync(outPath).size;
}

/**
 * Stream-extract a .tar.gz file safely into destDir.
 * Blocks path traversal, absolute/drive paths, symlinks, and hardlinks.
 */
async function safeExtractTarGzFile(gzPath, destDir, opts = {}) {
  const overwrite = opts.overwrite !== false;
  const destAbs = path.resolve(destDir);
  fs.mkdirSync(destAbs, { recursive: true });

  const saved = [];
  const skipped = [];
  let totalBytes = 0;

  let leftover = Buffer.alloc(0);
  let state = "header";
  let pax = {};
  let gnuLongName = null;
  let curType = "0";
  let curSize = 0;
  let curRemaining = 0;
  let curPad = 0;
  let metaChunks = [];
  let curOut = null;
  let curName = "";
  let stop = false;

  const sanitizeTarget = (rawName) => {
    const rawSlash = String(rawName || "").replace(/\\/g, "/");
    if (rawSlash.startsWith("/") || /^[A-Za-z]:/.test(rawSlash)) return null;
    const cleaned = path.posix.normalize(rawSlash).replace(/^\/+/, "");
    if (!cleaned || cleaned === "." || cleaned.startsWith("../") || cleaned.includes("/../")) return null;
    const target = path.resolve(destAbs, ...cleaned.split("/"));
    if (target !== destAbs && !target.startsWith(destAbs + path.sep)) return null;
    return { cleaned, target };
  };

  const closeCurrentFile = () => {
    if (!curOut) return Promise.resolve();
    const s = curOut;
    curOut = null;
    return new Promise((resolve, reject) => {
      s.once("finish", resolve);
      s.once("error", reject);
      s.end();
    });
  };

  const gunzip = fs.createReadStream(gzPath, { highWaterMark: 65536 }).pipe(zlib.createGunzip());
  for await (const chunk of gunzip) {
    if (stop) break;
    leftover = leftover.length ? Buffer.concat([leftover, chunk]) : chunk;

    while (!stop) {
      if (state === "header") {
        if (leftover.length < BLOCK_SIZE) break;
        const hdr = leftover.subarray(0, BLOCK_SIZE);
        leftover = leftover.subarray(BLOCK_SIZE);
        let allZero = true;
        for (let i = 0; i < BLOCK_SIZE; i += 1) {
          if (hdr[i] !== 0) {
            allZero = false;
            break;
          }
        }
        if (allZero) {
          stop = true;
          break;
        }
        const rawName = readCString(hdr, 0, 100);
        const prefix = readCString(hdr, 345, 155);
        curSize = parseOctal(hdr, 124, 12);
        curType = String.fromCharCode(hdr[156] || 0x30);
        curRemaining = curSize;
        curPad = curSize % BLOCK_SIZE === 0 ? 0 : BLOCK_SIZE - (curSize % BLOCK_SIZE);

        if (curType === "x" || curType === "L" || curType === "g") {
          metaChunks = [];
          state = curRemaining > 0 ? "data" : "pad";
          continue;
        }
        const resolvedName = pax.path || gnuLongName || (prefix ? `${prefix}/${rawName}` : rawName);
        pax = {};
        gnuLongName = null;

        if (curType === "5") {
          const san = sanitizeTarget(resolvedName);
          if (san) fs.mkdirSync(san.target, { recursive: true });
          state = curRemaining > 0 ? "data" : "pad";
          continue;
        }
        if (curType === "1" || curType === "2" || (curType !== "0" && curType !== "\0")) {
          state = curRemaining > 0 ? "data" : "pad";
          continue;
        }
        const san = sanitizeTarget(resolvedName);
        if (!san) {
          state = curRemaining > 0 ? "data" : "pad";
          continue;
        }
        fs.mkdirSync(path.dirname(san.target), { recursive: true });
        if (fs.existsSync(san.target) && !overwrite) {
          skipped.push(san.cleaned);
          state = curRemaining > 0 ? "data" : "pad";
          continue;
        }
        curName = san.cleaned;
        curOut = fs.createWriteStream(san.target);
        saved.push(curName);
        if (curRemaining === 0) {
          await closeCurrentFile();
          state = "header";
        } else {
          state = "data";
        }
      } else if (state === "data") {
        if (leftover.length === 0) break;
        const take = Math.min(curRemaining, leftover.length);
        const slice = leftover.subarray(0, take);
        leftover = leftover.subarray(take);
        curRemaining -= take;
        if (curType === "x" || curType === "L" || curType === "g") {
          metaChunks.push(slice);
        } else if (curOut) {
          await writeStreamChunk(curOut, slice);
          totalBytes += slice.length;
        }
        if (curRemaining === 0) {
          if (curType === "x") {
            Object.assign(pax, parsePax(Buffer.concat(metaChunks)));
          } else if (curType === "L") {
            gnuLongName = Buffer.concat(metaChunks).toString("utf8").replace(/\0+$/, "");
          } else if (curOut) {
            await closeCurrentFile();
          }
          metaChunks = [];
          state = curPad > 0 ? "pad" : "header";
        }
      } else if (state === "pad") {
        if (leftover.length < curPad) break;
        leftover = leftover.subarray(curPad);
        curPad = 0;
        state = "header";
      }
    }
  }
  await closeCurrentFile();
  return { saved, skipped, totalBytes };
}

module.exports = {
  TarBuilder,
  parseTarEntries,
  safeExtractTar,
  writeTarGzFile,
  safeExtractTarGzFile,
};
