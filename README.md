# AGY 会话互传（OxideTerm 插件）

**简体中文** | [English](README.en.md)

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![OxideTerm](https://img.shields.io/badge/OxideTerm-%3E%3D2.6.0%2C%20%3C3.0.0-0ea5e9.svg)](https://github.com/AnalyseDeCircuit/oxideterm)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-22c55e.svg)](#环境要求)

**AGY 会话互传**（`com.agy.session-sync`）是一个独立开源（MIT）的 **OxideTerm 原生进程插件**，用于在本地 **Google Antigravity** 与远端 **SSH Linux 主机**之间双向迁移、增量拉回并合并会话及生成文档。

界面完全由 OxideTerm **原生 GPUI** 渲染，零第三方 npm 依赖，无额外 Electron / WebView 内存开销。

---

## 核心功能

- **自动发现 SSH 主机**：自动汇总 OxideTerm 已保存连接（标注 `[在线]` 节点）与 `~/.ssh/config`，并支持临时手动指定主机。
- **三种传输模式（发送 & 拉回均可选）**：
  1. **原生完整对话（默认推荐）**：使用 SQLite 官方在线备份 API (`backup()`) 安全快照活跃 WAL 会话库 `conversations/<id>.db`，连同 `brain/<id>/`（含图像、artifacts、logs）、`annotations/<id>.pbtxt`、`conversation_summaries.db` 索引与工作区修改文档整包流式传输。**重启目标端 Antigravity 后，左侧直接显示全部历史对话气泡、工具调用、修改卡片与右侧圆点时间线**。跨系统（Windows ↔ Linux）不存在原 `project_id` 时自动归入 `outside-of-project`，确保侧边栏可见；修改前自动备份到 `~/.gemini/antigravity/sync_backups/`。若本机原 `.db` 被运行中客户端占用，会自动生成一键 `apply_native_<id8>.cmd` 在退出客户端后应用。
  2. **新建续聊 + 完整 Markdown/JSONL**：免重启，调用 `ConversationService/CreateConversation` 新建单条交接会话，附带无截断 `thinking`、完整工具参数与输出及 `transcript_full.jsonl`。
  3. **新建续聊 + 精简摘要**：免重启，最轻量，仅带核心对话与关键文档。
- **拉回自动读取与增量合并**：
  - 切换到「拉回合并」标签、更换主机、探测成功或发送完成后**自动读取远端会话列表**（无需每次手动点刷新）；
  - 原生模式支持 **预检大小（Dry Run）**；交接模式支持 **预检增量** 与仅拉取新增轮次，生成 `merged_history.md`、`remote_full_history.md` 并镜像文档至 `brain/<id>/from_remote/`。
- **同步记录与日志**：维护本机↔远端会话 ID 精确映射，支持一键打开同步文档目录、移除关联与查看活动日志。
- **安全设计**：
  - 原生导出使用 SQLite 在线备份 API（不会直接拷坏活跃 WAL `.db`）；
  - 修改目标索引和旧会话 `.db` 前先做备份，且不静默覆盖用户工作区源码（工作区文档单独存入 `synced_from_remote/` 或 `imported_sessions/`）；
  - 远端 CSRF Token 仅在远端 `127.0.0.1` 内部使用；不落盘保存任何 SSH 密码；tar 解压内置路径穿越、绝对路径与软硬链接拦截；支持中文/长路径（PAX UTF-8 头）。

---

<img width="3106" height="1638" alt="image" src="https://github.com/user-attachments/assets/ba8bb86e-4687-4d8c-8d49-8db4806333d7" />

## 环境要求

- **OxideTerm**：`>= 2.6.0, < 3.0.0`（已实测 `2.6.0` Windows x86-64）
- **本机**：Node.js `>= 22.13`（使用内置 `node:sqlite` 做原生在线备份；交接模式兼容 Node 18+）、OpenSSH 客户端（`ssh`）
- **远端**：Linux 主机，已安装 `python3`（内置 `sqlite3`）；交接新建模式需远端 `language_server` 处于运行状态
- **认证**：建议配置 SSH 公钥免密登录（插件使用 `BatchMode=yes`）

---

## 安装方式

### 方式一：从 GitHub Release 安装（推荐）
1. 在 Release 页面下载对应平台的 ZIP 安装包（如 `agy-session-sync-1.2.2-x86_64-pc-windows-msvc.zip`）。
2. 在 OxideTerm 打开 **插件管理器 → 已安装 → 本地导入插件**，选择该 ZIP。
3. 启用 **AGY 会话互传** 并批准请求的最小权限。

### 方式二：手动复制到插件目录
- **Windows**：复制到 `%APPDATA%\OxideTerm\plugins\com.agy.session-sync`（入口 `bin/plugin.cmd`）
- **macOS / Linux**：复制到 `~/.config/OxideTerm/plugins/com.agy.session-sync`，将 `plugin.json` 中 `runtime.entry` 改为 `bin/plugin` 并执行 `chmod +x bin/plugin`

---

## 使用说明

1. 在 OxideTerm 侧边活动栏点击双向箭头图标 **「AGY 会话」** → **「打开主工作台」**。
2. 在顶部下拉框选择目标 SSH 主机（或点击 **「手动指定主机」**），点击 **「探测远端」** 确认变成绿色 **「远端已连接」**。
3. **发送（本机 → 远端）**：选择一条本机会话 →（可选）**「打包预览」** → **「发送到远端」**。
4. **拉回合并（远端 → 本机）**：切到本页自动加载远端会话 → 选中会话 →（可选）**「预检增量」** → **「拉回并合并」**。
5. **记录与日志**：管理已建立的会话关联、打开同步文档目录或查看运行日志。

### 本地同步数据目录
个人同步数据保存在用户目录，与插件源码分离（更新插件不会丢失记录）：
- 会话映射记录：`~/.gemini/antigravity/agy_session_sync_registry.json`
- 拉回的合并记录与文档：`~/.gemini/antigravity/synced_from_remote/`
- 原生模式自动备份：`~/.gemini/antigravity/sync_backups/`
- 原生模式离线应用脚本：`~/.gemini/antigravity/pending_native_sync/`

---

## 权限声明

| 能力 | 用途 |
| --- | --- |
| `ui.write` | 注册标签页、左侧活动栏面板及 Toast 通知 |
| `connections.read` | 读取 OxideTerm 已保存的 SSH 主机信息（不含密码或私钥） |
| `sessions.read` | 识别并标记当前在线节点 |
| `runtime.process.trusted` | OxideTerm 进程插件的隐式权限（在本地用户权限下调用 `ssh` 与访问本机 `~/.gemini/antigravity`） |

---

## 开发、测试与打包

```bash
# 语法检查
npm run check

# 运行单元测试（tar 安全解压、transcript 解析、SSH 配置去重、映射增删、远端 Python 脚本编译、UI 白名单、JSONL 协议握手）
npm test

# 构建发布安装包（输出至 dist/，并打印字节数与 SHA-256）
npm run package:win
npm run package:unix
```

> 仅在对应平台实测通过后才应在插件市场声明支持该平台。

---

## 目录结构

```text
├── plugin.json             # OxideTerm 插件清单（ID、版本、兼容范围、权限、设置）
├── bin/
│   ├── plugin.cmd          # Windows 启动器
│   ├── plugin              # macOS / Linux 启动器
│   └── plugin.js           # JSONL 协议主入口与状态/事件控制
├── lib/
│   ├── antigravity.js      # 本机 Antigravity language_server 发现与 RPC 客户端
│   ├── config.js           # ~/.ssh/config 解析、路径与同步映射管理
│   ├── native_db.js        # SQLite 在线备份、protobuf 跨系统重映射与索引合并
│   ├── remote_scripts.js   # 6 个远端自包含 Python 脚本（含原生流式打包/导入）
│   ├── ssh.js              # OpenSSH CLI 流式调用、剪贴板与打开目录工具
│   ├── tar.js              # 零依赖 ustar + PAX UTF-8 tar 流式打包与安全解压
│   ├── transcript.js       # transcript.jsonl 转 Markdown 与文档收集
│   ├── transfer.js         # 原生整包迁移与交接新建/合并流程
│   └── ui.js               # OxideTerm v2.6.0+ 声明式原生 UI 构建
├── scripts/
│   └── package.mjs         # 标准 POSIX 路径 ZIP 打包脚本
├── test/
│   └── core.test.js        # 单元测试（含原生 SQLite WAL 备份与 protobuf 往返）
├── LICENSE                 # MIT 许可证
├── README.md               # 中文说明
└── README.en.md            # 英文说明
```

---

## 开源许可与致谢

- 本插件源码采用 [MIT License](LICENSE)。
- 插件仅通过 OxideTerm 公开的 JSON Lines 协议通信，不包含 [OxideTerm](https://github.com/AnalyseDeCircuit/oxideterm)（GPL-3.0-only）本体源码。
