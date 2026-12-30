# AGY Session Sync (OxideTerm Plugin)

[简体中文](README.md) | **English**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![OxideTerm](https://img.shields.io/badge/OxideTerm-%3E%3D2.6.0%2C%20%3C3.0.0-0ea5e9.svg)](https://github.com/AnalyseDeCircuit/oxideterm)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-22c55e.svg)](#requirements)

**AGY Session Sync** (`com.agy.session-sync`) is an independent, MIT-licensed **OxideTerm native process plugin** for bidirectional Google Antigravity session transfer and incremental pull-and-merge with generated documents over SSH.

Rendered natively by OxideTerm's GPUI engine—zero third-party npm dependencies, no bundled Electron or WebView overhead.

---

## Features

- **Automatic SSH host discovery**: Aggregates saved SSH connections (marking `[在线]` active nodes) from OxideTerm and `~/.ssh/config`, with optional manual host override.
- **Three transfer modes (both Send and Pull)**:
  1. **Native Full Conversation (default)**: Safely snapshots the live WAL database `conversations/<id>.db` via SQLite's online backup API (`backup()`), streams it with `brain/<id>/`, `annotations/<id>.pbtxt`, `conversation_summaries.db` metadata, and referenced workspace docs. **After restarting the target Antigravity client, the full native chat bubbles, tool calls, diffs, and timeline dots appear directly in the UI.** Unknown cross-OS `project_id` values are remapped cleanly to `outside-of-project`, with automatic backups saved under `~/.gemini/antigravity/sync_backups/`. If an existing `.db` is locked by a running client, an `apply_native_<id8>.cmd` helper is generated for one-click apply after quitting.
  2. **New Handover + Full Markdown/JSONL**: No restart required; creates a new continuation conversation with untruncated `thinking`, full tool calls/outputs, and `transcript_full.jsonl`.
  3. **New Handover + Summary**: No restart required; lightest weight.
- **Auto-loading Pull & Registry**: Automatically loads remote conversations when opening the Pull tab, switching hosts, probing, or finishing a send. Tracks exact local↔remote ID mappings with logs and one-click folder access.
- **Safe by design**: Never raw-copies active WAL SQLite DBs; backs up existing DBs and index files before writes; keeps remote CSRF tokens strictly on the remote loopback (`127.0.0.1`); stores zero SSH passwords; blocks tar traversal, absolute paths, and links with PAX UTF-8 support.

---

## Requirements

- **OxideTerm**: `>= 2.6.0, < 3.0.0` (verified on `2.6.0` Windows x86-64)
- **Local**: Node.js `>= 22.13` (uses built-in `node:sqlite` for native online backup; handover modes work on Node 18+) and OpenSSH client (`ssh`)
- **Remote**: Linux host with `python3` (built-in `sqlite3`); handover creation also requires an active Antigravity `language_server`
- **Auth**: Key-based SSH authentication (`BatchMode=yes`)

---

## Installation

### From GitHub Release (recommended)
1. Download the ZIP asset for your platform (e.g., `agy-session-sync-1.2.2-x86_64-pc-windows-msvc.zip`).
2. Open **Plugin Manager → Installed → Import local plugin** in OxideTerm and select the ZIP.
3. Enable **AGY 会话互传** and approve the requested minimal permissions.

### Manual local install
- **Windows**: Copy to `%APPDATA%\OxideTerm\plugins\com.agy.session-sync` (`runtime.entry`: `bin/plugin.cmd`)
- **macOS / Linux**: Copy to `~/.config/OxideTerm/plugins/com.agy.session-sync`, change `runtime.entry` to `bin/plugin`, and run `chmod +x bin/plugin`

---

## Local Data Paths

User sync state lives outside the plugin install directory so updates never wipe history:
- Bidirectional mapping registry: `~/.gemini/antigravity/agy_session_sync_registry.json`
- Pulled merge histories and docs: `~/.gemini/antigravity/synced_from_remote/`

---

## Permissions

| Capability | Purpose |
| --- | --- |
| `ui.write` | Registers the tab view, sidebar panel, and toast notifications |
| `connections.read` | Reads saved SSH host projections (no passwords or private keys) |
| `sessions.read` | Highlights online nodes |
| `runtime.process.trusted` | Implicit for OxideTerm process plugins (runs `ssh` and reads local `~/.gemini/antigravity`) |

---

## Development, Testing & Packaging

```bash
npm run check
npm test
npm run package:win
npm run package:unix
```

`package.mjs` emits a POSIX forward-slash ZIP under `dist/` and prints exact byte size and SHA-256 digest for GitHub Releases and `oxideterm-plugins` marketplace submissions.

---

## License

MIT License. Communicates exclusively through OxideTerm's public JSON Lines plugin protocol and contains no [OxideTerm](https://github.com/AnalyseDeCircuit/oxideterm) (GPL-3.0-only) source code.
