# AGY Session Sync (OxideTerm Plugin)

[简体中文](README.md) | **English**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![OxideTerm](https://img.shields.io/badge/OxideTerm-%3E%3D2.6.0%2C%20%3C3.0.0-0ea5e9.svg)](https://github.com/AnalyseDeCircuit/oxideterm)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-22c55e.svg)](#requirements)

**AGY Session Sync** (`com.agy.session-sync`) is an independent, MIT-licensed **OxideTerm native process plugin** for hardened bidirectional **Google Antigravity** session and file synchronization over OpenSSH.

Rendered natively via OxideTerm's GPUI engine with zero third-party npm dependencies.

---

## Connection & Compatibility Notes

- **Independent OpenSSH connection**: Spawns a standalone `ssh` process (`BatchMode=yes`). It does **not** reuse OxideTerm's already-authenticated SSH session and stores no SSH passwords.
- **SSH Config alias preservation**: Concrete aliases in `~/.ssh/config` are passed directly to `ssh` so `ProxyJump`, `ProxyCommand`, `HostName`, and `IdentityFile` policies stay intact.
- **Strict host-key checking**: Defaults to `strictHostKey: "yes"`. `accept-new` is opt-in only for first-time trust; `no` has been removed.
- **OxideTerm `v2.6.0` online status**: `sessions.getActiveNodes` only returns `{ nodeId, sessionId, connectionState }` (no `host`/`user`/`port`). Status is matched strictly via `savedConnectionId` when present; otherwise hosts display **`[状态未知]`** (unknown) without inferring offline status or initiating connections.
- **Node.js `sqlite.backup()` requirement**: `node:sqlite` added `backup()` in **Node.js `22.16.0` / `23.8.0`**. The plugin checks `typeof sqlite.backup === "function"` at runtime and disables native SQLite transfer cleanly when unavailable, keeping handover modes usable.

---

## Key Safeguards & Features

1. **Native Full-History Transfer (staging + exclusive commit + rollback)**
   - Snapshots source DBs safely via SQLite's online backup API (`backup()`).
   - Verifies archive checksums, truncation/EOF integrity, duplicate paths, quotas (`maxFileMb`, `maxTotalMb`, `maxFiles`), `PRAGMA integrity_check`, required tables, and `trajectory_meta.cascade_id === expected_id`.
   - Always extracts into a migration-exclusive staging dir (`~/.gemini/antigravity/pending_native_sync/`).
   - Commits **only** when the target Antigravity client and background `language_server` are confirmed stopped and files allow exclusive access (using `ps` + `fcntl.flock` on Linux); otherwise live DB, `-wal`/`-shm`, summaries, proto cache, annotations, brain, and sync progress remain completely untouched.
   - Backs up all overwritten files with a `journal.json` and rolls back automatically on failure. Generated offline apply scripts perform the exact same checks and support `--rollback`.
   - Requires explicit overwrite confirmation when the target already has the same conversation ID. Supports optional custom title prefix (`[迁入]`).
2. **No-Restart Handover Mode (strict scope + confirmation)**
   - Independent toggles for `includeArtifacts`, `includeUploads`, `includeRawTranscript` (default `false`), and `includeWorkspaceDocs` (default `false`, verified via `realpath` strictly inside `allowedWorkspaceRoots` / `remoteAllowedWorkspaceRoots`).
   - Strict `maxFileMb`, `maxTotalMb`, and `maxFiles` limits enforced bidirectionally (no silent 500 MB overrides).
   - Splits receive from submit: pulled handover content is verified and previewed before submitting to `CreateConversation`, and clipboard writes occur only when clicking the explicit copy button.
3. **Host + Full-UUID Binding & Security**
   - Registry v2 binds mappings and incremental progress to `(target_key, full_uuid)`. Short IDs and matching titles are treated strictly as unconfirmed candidates.
   - Switching/refreshing hosts clears stale lists, previews, and pending handovers. Legacy v1 records stay isolated under `legacy_mappings`.
   - Validates SSH targets/aliases/users/ports and places `--` before destination.
   - Loopback-only HTTP client locally; remote CSRF requests disable environment proxies (`ProxyHandler({})`) and refuse all redirects.
   - Sanitized errors/logs (no raw HTTP bodies, credentials, or chat contents).
   - Active transfers support explicit cancellation and abort/cleanup on plugin deactivation.

---

## Requirements

- **OxideTerm**: `>= 2.6.0, < 3.0.0` (verified on `2.6.0` Windows x86-64)
- **Local**: Node.js **`>= 22.16.0`** (or `>= 23.8.0`) for native SQLite backup mode; OpenSSH client (`ssh`)
- **Remote**: Linux host with `python3` (built-in `sqlite3`)
- **Auth**: SSH key authentication (`BatchMode=yes`)

---

## Installation & Verification

```bash
npm run check
npm test
npm run package:win
npm run package:unix
```

Download platform packages from GitHub Releases Assets (e.g., `agy-session-sync-1.3.0-x86_64-pc-windows-msvc.zip`) and import via **Plugin Manager → Installed → Import local plugin**.

---

## License

MIT License. Communicates exclusively through OxideTerm's public JSON Lines plugin protocol and contains no [OxideTerm](https://github.com/AnalyseDeCircuit/oxideterm) (GPL-3.0-only) source code.
