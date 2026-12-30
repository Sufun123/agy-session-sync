// SPDX-License-Identifier: MIT
"use strict";

/**
 * Declarative Native UI builders strictly compatible with OxideTerm v2.6.0+.
 * Uses only core control kinds supported in componentVersion 1:
 * text, checkbox, select, segmentedControl, button, stack, row, card,
 * alert, markdown, codeBlock, statusBadge, table, emptyState, keyValue.
 */

const { formatBytes } = require("./transcript");

function buildHostOptions(hosts) {
  return hosts.map((h) => {
    const tag = h.online
      ? "[在线] "
      : h.source === "oxideterm"
        ? "[已保存] "
        : h.source === "manual"
          ? "[手动] "
          : "[ssh] ";
    const userPart = h.user ? `${h.user}@` : "";
    return {
      label: `${tag}${h.name} (${userPart}${h.host}:${h.port})`,
      value: h.id,
    };
  });
}

function toneForProbe(probeState) {
  if (probeState === "ok") return "success";
  if (probeState === "error") return "error";
  if (probeState === "busy") return "accent";
  return "neutral";
}

function labelForProbe(probeState) {
  if (probeState === "ok") return "远端已连接";
  if (probeState === "error") return "连接失败";
  if (probeState === "busy") return "探测中...";
  return "未探测";
}

function buildSidebarSchema(state) {
  const host = state.getSelectedHost();
  const hostOpts = buildHostOptions(state.hosts);
  const hostLabel = host
    ? `${host.name} (${host.user ? host.user + "@" : ""}${host.host}:${host.port})`
    : "未选择主机";

  return {
    componentVersion: 1,
    kind: "form",
    title: "AGY 会话互传",
    sections: [
      {
        id: "quick-actions",
        title: "快速操作",
        controls: [
          {
            kind: "statusBadge",
            label: labelForProbe(state.probeState),
            tone: toneForProbe(state.probeState),
          },
          {
            kind: "keyValue",
            label: "目标主机",
            value: hostLabel,
          },
          {
            kind: "keyValue",
            label: "本机会话",
            value: String(state.localConvs.length),
          },
          {
            kind: "keyValue",
            label: "远端会话",
            value: state.remoteLoaded ? String(state.remoteConvs.length) : "—",
          },
          ...(hostOpts.length
            ? [
                {
                  kind: "select",
                  id: "panel_host",
                  label: "切换主机",
                  value: state.selectedHostId,
                  options: hostOpts,
                  disabled: state.busy,
                },
              ]
            : []),
          {
            kind: "button",
            id: "panel_open_tab",
            label: "打开主工作台",
            icon: "arrow-left-right",
            variant: "default",
            size: "small",
          },
          {
            kind: "row",
            gap: "compact",
            children: [
              {
                kind: "button",
                id: "panel_probe",
                label: "探测",
                variant: "outline",
                size: "small",
                disabled: state.busy || !host,
              },
              {
                kind: "button",
                id: "panel_refresh",
                label: "刷新",
                variant: "outline",
                size: "small",
                disabled: state.busy,
              },
            ],
          },
        ],
      },
    ],
  };
}

const TRANSFER_MODE_OPTIONS = [
  { label: "原生完整对话（还原全部气泡、工具记录与时间线，需重启客户端）", value: "native" },
  { label: "新建续聊 + 完整 Markdown/JSONL（免重启，单条交接消息）", value: "handover_full" },
  { label: "新建续聊 + 精简摘要（免重启，最轻量）", value: "handover_summary" },
];

function buildProgressControls(state, actionMatch) {
  if (!state.busy) return [];
  const activeHere = !actionMatch || state.busyAction === actionMatch;
  if (!activeHere) return [];
  const pct = Math.max(5, Math.min(100, Number(state.progressValue || 20)));
  return [
    {
      kind: "card",
      variant: "inset",
      gap: "compact",
      children: [
        {
          kind: "progress",
          label: state.progressLabel || "正在处理中...",
          value: pct,
        },
      ],
    },
  ];
}

function buildSendSection(state) {
  const kw = state.localSearch.trim().toLowerCase();
  const filtered = state.localConvs.filter(
    (c) => !kw || `${c.title} ${c.id}`.toLowerCase().includes(kw),
  );
  const rows = filtered.map((c) => ({
    id: c.id,
    title: c.title,
    linked: c.linked_remote_id ? c.linked_remote_id.slice(0, 8) : "—",
    updated: c.update_local || "—",
    size: formatBytes(c.brain_size || 0),
    shortId: c.id.slice(0, 8),
  }));
  const selected = filtered.find((c) => c.id === state.selectedLocalId) || null;
  const host = state.getSelectedHost();
  const mode = state.opts.transferMode || "native";
  const isNative = mode === "native";
  const isSending = state.busy && state.busyAction === "send";
  const isPreviewing = state.busy && state.busyAction === "preview";

  const tableCtrl = {
    kind: "table",
    id: "local_conv_table",
    selectable: true,
    rowKey: "id",
    columnDefs: [
      { key: "title", label: "本机会话标题", style: "primary" },
      { key: "linked", label: "已关联远端", style: "meta" },
      { key: "updated", label: "更新时间", style: "meta" },
      { key: "size", label: "大小", style: "mono" },
      { key: "shortId", label: "ID", style: "mono" },
    ],
    rows,
  };
  if (selected) tableCtrl.value = selected.id;

  return {
    id: "send-pane",
    title: "本机 → 远端迁移",
    description: isNative
      ? "安全在线备份本地会话 SQLite (.db)、brain 与索引并写入远端；重启远端 Antigravity 后即可看到完整历史对话与时间线。"
      : "在远端 Antigravity 中创建同名续聊会话，并打包历史记录、artifacts、附件与生成文档（免重启，仅单条交接消息）。",
    controls: [
      {
        kind: "select",
        id: "opt_transfer_mode_send",
        label: "传输模式",
        value: mode,
        options: TRANSFER_MODE_OPTIONS,
        disabled: state.busy,
      },
      {
        kind: "row",
        gap: "normal",
        children: isNative
          ? [
              { kind: "checkbox", id: "opt_ws_docs", label: "附带工作区修改文档（存入 imported_sessions）", value: state.opts.includeWorkspaceDocs },
              { kind: "checkbox", id: "opt_add_prefix", label: "加迁入前缀", value: state.opts.addPrefix },
              ...(state.opts.addPrefix
                ? [{ kind: "text", id: "opt_prefix_text_send", placeholder: "[迁入]", value: state.opts.prefixText }]
                : []),
              { kind: "checkbox", id: "opt_archived", label: "显示已归档", value: state.opts.includeArchived },
            ]
          : [
              { kind: "checkbox", id: "opt_artifacts", label: "包含 artifacts", value: state.opts.includeArtifacts },
              { kind: "checkbox", id: "opt_uploads", label: "包含上传附件", value: state.opts.includeUploads },
              { kind: "checkbox", id: "opt_ws_docs", label: "包含生成文档", value: state.opts.includeWorkspaceDocs },
              { kind: "checkbox", id: "opt_auto_prompt", label: "立即发送交接确认", value: state.opts.autoPrompt },
              { kind: "checkbox", id: "opt_add_prefix", label: "加迁入前缀", value: state.opts.addPrefix },
              ...(state.opts.addPrefix
                ? [{ kind: "text", id: "opt_prefix_text_send", placeholder: "[迁入]", value: state.opts.prefixText }]
                : []),
              { kind: "checkbox", id: "opt_archived", label: "显示已归档", value: state.opts.includeArchived },
            ],
      },
      {
        kind: "row",
        gap: "compact",
        children: [
          {
            kind: "text",
            id: "local_search",
            placeholder: "筛选本机会话标题或 ID...",
            value: state.localSearch,
          },
          {
            kind: "button",
            id: "btn_refresh_local",
            label: state.busy && state.busyAction === "refresh_local" ? "刷新中" : "刷新本机",
            variant: "outline",
            size: "default",
            disabled: state.busy,
            loading: state.busy && state.busyAction === "refresh_local",
          },
        ],
      },
      ...(rows.length
        ? [tableCtrl]
        : [
            {
              kind: "emptyState",
              icon: "message-square",
              label: "未检测到本机会话",
              description: state.localError || "请确认本地 Antigravity 客户端已打开，然后点击「刷新本机」。",
            },
          ]),
      ...(selected
        ? [
            {
              kind: "keyValue",
              label: "当前选中",
              value: `${selected.title} (${selected.id.slice(0, 8)})${selected.linked_remote_id ? ` · 已关联远端 ${selected.linked_remote_id.slice(0, 8)}` : ""}`,
            },
          ]
        : []),
      {
        kind: "toolbar",
        gap: "normal",
        children: [
          {
            kind: "button",
            id: "btn_preview_local",
            label: isPreviewing ? "预览中" : "打包预览",
            variant: "outline",
            size: "default",
            disabled: state.busy || !selected,
            loading: isPreviewing,
          },
          {
            kind: "button",
            id: "btn_send_conv",
            label: isSending ? "发送中" : "发送会话",
            variant: "default",
            size: "default",
            disabled: state.busy || !selected || !host,
            loading: isSending,
          },
        ],
      },
      ...buildProgressControls(state, isSending ? "send" : isPreviewing ? "preview" : "refresh_local"),
      ...(state.sendSummaryMd
        ? [{ kind: "card", variant: "inset", children: [{ kind: "markdown", text: state.sendSummaryMd }] }]
        : []),
    ],
  };
}

function buildPullSection(state) {
  const kw = state.remoteSearch.trim().toLowerCase();
  const filtered = state.remoteConvs.filter(
    (c) => !kw || `${c.title} ${c.id}`.toLowerCase().includes(kw),
  );
  const rows = filtered.map((c) => ({
    id: c.id,
    title: c.title,
    match: c.matched_win_id ? `${c.match_type} · ${c.matched_win_id.slice(0, 8)}` : "新建",
    updated: c.update_local || "—",
    size: formatBytes(c.brain_size || 0),
    shortId: c.id.slice(0, 8),
  }));
  const selected = filtered.find((c) => c.id === state.selectedRemoteId) || null;
  const host = state.getSelectedHost();
  const mode = state.opts.transferMode || "native";
  const isNative = mode === "native";
  const isPulling = state.busy && state.busyAction === "pull";
  const isDryRun = state.busy && state.busyAction === "dryrun";
  const isRefreshingRemote = state.busy && state.busyAction === "refresh_remote";

  const tableCtrl = {
    kind: "table",
    id: "remote_conv_table",
    selectable: true,
    rowKey: "id",
    columnDefs: [
      { key: "title", label: "远端会话标题", style: "primary" },
      { key: "match", label: "匹配本机", style: "meta" },
      { key: "updated", label: "更新时间", style: "meta" },
      { key: "size", label: "大小", style: "mono" },
      { key: "shortId", label: "ID", style: "mono" },
    ],
    rows,
  };
  if (selected) tableCtrl.value = selected.id;

  return {
    id: "pull-pane",
    title: "远端 → 本机拉回",
    description: isNative
      ? "安全在线备份远端会话 SQLite (.db)、brain 与索引并写入本机（先备份本机原索引）；重启本机 Antigravity 后即可完整还原所有历史气泡与右侧圆点。"
      : "增量拉回远端新对话与生成文档，合并为 merged_history.md、镜像到原会话并可选新建 [已合并] 会话（免重启，仅单条交接消息）。",
    controls: [
      {
        kind: "select",
        id: "opt_transfer_mode_pull",
        label: "传输模式",
        value: mode,
        options: TRANSFER_MODE_OPTIONS,
        disabled: state.busy,
      },
      {
        kind: "row",
        gap: "normal",
        children: isNative
          ? [
              { kind: "checkbox", id: "opt_ws_docs_pull", label: "同时拉回工作区修改文档（存入 synced_from_remote）", value: state.opts.includeWorkspaceDocs },
              { kind: "checkbox", id: "opt_pull_native_prefix", label: "加迁入前缀", value: state.opts.pullAddNativePrefix },
              ...(state.opts.pullAddNativePrefix
                ? [{ kind: "text", id: "opt_prefix_text_pull", placeholder: "[迁入]", value: state.opts.prefixText }]
                : []),
            ]
          : [
              { kind: "checkbox", id: "opt_pull_incr", label: "仅拉增量轮次", value: state.opts.pullIncrementalOnly },
              { kind: "checkbox", id: "opt_pull_create", label: "新建本机合并会话", value: state.opts.pullCreateLocal },
              { kind: "checkbox", id: "opt_pull_prefix", label: "加合并前缀", value: state.opts.pullAddMergedPrefix },
              ...(state.opts.pullAddMergedPrefix
                ? [{ kind: "text", id: "opt_merged_prefix_text", placeholder: "[已合并]", value: state.opts.mergedPrefixText }]
                : []),
              { kind: "checkbox", id: "opt_pull_mirror", label: "镜像文档到原会话 brain", value: state.opts.pullMirrorToOriginBrain },
            ],
      },
      {
        kind: "row",
        gap: "compact",
        children: [
          {
            kind: "text",
            id: "remote_search",
            placeholder: "筛选远端会话标题或 ID...",
            value: state.remoteSearch,
          },
          {
            kind: "button",
            id: "btn_refresh_remote",
            label: isRefreshingRemote ? "刷新中" : "刷新远端",
            variant: "outline",
            size: "default",
            disabled: state.busy || !host,
            loading: isRefreshingRemote,
          },
        ],
      },
      ...(rows.length
        ? [tableCtrl]
        : [
            {
              kind: "emptyState",
              icon: "cloud-download",
              label: state.remoteLoaded ? "远端暂无会话" : isRefreshingRemote ? "正在读取远端会话..." : "尚未读取远端会话",
              description: state.remoteError || "切换至本页或选择主机时会自动读取；也可点击「刷新远端」手动更新。",
            },
          ]),
      ...(selected
        ? [
            {
              kind: "keyValue",
              label: "当前选中",
              value: `${selected.title} (${selected.id.slice(0, 8)})${selected.last_pulled_step >= 0 ? ` · 上次拉取到 step ${selected.last_pulled_step}` : ""}`,
            },
          ]
        : []),
      {
        kind: "toolbar",
        gap: "normal",
        children: [
          {
            kind: "button",
            id: "btn_dry_run_pull",
            label: isDryRun ? "预检中" : isNative ? "预检大小" : "预检增量",
            variant: "outline",
            size: "default",
            disabled: state.busy || !selected || !host,
            loading: isDryRun,
          },
          {
            kind: "button",
            id: "btn_pull_merge",
            label: isPulling ? "拉回中" : "拉回会话",
            variant: "default",
            size: "default",
            disabled: state.busy || !selected || !host,
            loading: isPulling,
          },
          ...(!isNative
            ? [
                {
                  kind: "button",
                  id: "btn_copy_delta",
                  label: "复制增量",
                  variant: "outline",
                  size: "default",
                  disabled: !state.lastDeltaText,
                },
              ]
            : []),
        ],
      },
      ...buildProgressControls(state, isPulling ? "pull" : isDryRun ? "dryrun" : "refresh_remote"),
      ...(state.pullSummaryMd
        ? [{ kind: "card", variant: "inset", children: [{ kind: "markdown", text: state.pullSummaryMd }] }]
        : []),
    ],
  };
}

function buildHistorySection(state) {
  const regEntries = Object.values(state.registry.mappings || {});
  const rows = regEntries.map((m) => ({
    id: m.win_id,
    title: m.title || "(未命名)",
    target: `${m.remote_user ? m.remote_user + "@" : ""}${m.remote_host}:${m.remote_port || 22}`,
    winId: String(m.win_id || "").slice(0, 8),
    remoteId: String(m.remote_id || "").slice(0, 8),
    lastSync: m.last_sync_at || "—",
  }));
  const selected = rows.find((r) => r.id === state.selectedMappingId) || null;
  const tbl = {
    kind: "table",
    id: "mapping_table",
    selectable: true,
    rowKey: "id",
    columnDefs: [
      { key: "title", label: "会话标题", style: "primary" },
      { key: "target", label: "远端主机", style: "mono" },
      { key: "winId", label: "本机 ID", style: "mono" },
      { key: "remoteId", label: "远端 ID", style: "mono" },
      { key: "lastSync", label: "上次同步", style: "meta" },
    ],
    rows,
  };
  if (selected) tbl.value = selected.id;

  return {
    id: "history-pane",
    title: "同步记录与日志",
    controls: [
      {
        kind: "row",
        gap: "compact",
        children: [
          { kind: "button", id: "btn_open_synced", label: "打开同步文档目录", variant: "outline", size: "small" },
          { kind: "button", id: "btn_delete_mapping", label: "移除选中关联", variant: "destructive", size: "small", disabled: !selected },
        ],
      },
      ...(rows.length
        ? [tbl]
        : [{ kind: "emptyState", icon: "link", label: "暂无同步关联记录", description: "成功发送或拉回会话后会自动建立本机与远端的精确映射。" }]),
      {
        kind: "card",
        variant: "inset",
        children: [
          { kind: "markdown", text: "**活动日志**" },
          {
            kind: "codeBlock",
            language: "text",
            text: state.logs.length ? state.logs.slice(-40).join("\n") : "暂无日志。",
          },
        ],
      },
      {
        kind: "markdown",
        text:
          "**说明**：本插件为独立开源 MIT 进程插件，通过 OpenSSH (`BatchMode=yes`) 流式调用远端 Python 脚本；" +
          "原生完整对话模式使用 SQLite 官方在线备份 API (`backup()`) 安全快照活跃 WAL 数据库，并在修改目标索引前自动备份到 `~/.gemini/antigravity/sync_backups/`；" +
          "远端 CSRF token 仅在远端 `127.0.0.1` 内部使用。",
      },
    ],
  };
}

function buildTabSchema(state) {
  const hostOpts = buildHostOptions(state.hosts);
  const host = state.getSelectedHost();

  const sections = [
    {
      id: "target-host",
      title: "目标远端主机",
      controls: [
        {
          kind: "row",
          gap: "compact",
          children: [
            {
              kind: "select",
              id: "host_select",
              label: "SSH 主机（自动汇总 OxideTerm 已保存主机与 ~/.ssh/config）",
              ...(hostOpts.length ? { value: state.selectedHostId } : {}),
              options: hostOpts,
              disabled: state.busy,
            },
            {
              kind: "statusBadge",
              label: labelForProbe(state.probeState),
              tone: toneForProbe(state.probeState),
            },
            {
              kind: "button",
              id: "btn_probe",
              label: "探测远端",
              icon: "activity",
              variant: "outline",
              size: "small",
              disabled: state.busy || !host,
            },
            {
              kind: "button",
              id: "btn_reload_hosts",
              label: "刷新主机",
              icon: "refresh-cw",
              variant: "ghost",
              size: "small",
              disabled: state.busy,
            },
            {
              kind: "button",
              id: "btn_toggle_manual",
              label: state.manualExpanded ? "收起手动输入" : "手动指定主机",
              variant: "ghost",
              size: "small",
            },
          ],
        },
        ...(state.manualExpanded
          ? [
              {
                kind: "card",
                variant: "inset",
                gap: "compact",
                children: [
                  {
                    kind: "row",
                    gap: "compact",
                    children: [
                      { kind: "text", id: "manual_user", label: "用户名", value: state.manualHost.user, placeholder: "ubuntu" },
                      { kind: "text", id: "manual_host", label: "主机 / IP", value: state.manualHost.host, placeholder: "192.168.1.10" },
                      { kind: "text", id: "manual_port", label: "端口", value: String(state.manualHost.port || 22) },
                      { kind: "button", id: "btn_apply_manual", label: "使用该主机", variant: "default", size: "small" },
                    ],
                  },
                ],
              },
            ]
          : []),
        ...(state.notice
          ? [
              {
                kind: "alert",
                tone: state.notice.tone || "info",
                label: state.notice.label,
                ...(state.notice.description ? { description: state.notice.description } : {}),
              },
            ]
          : []),
        {
          kind: "segmentedControl",
          id: "active_view",
          value: state.activeView,
          options: [
            { label: "发送（本机→远端）", value: "send" },
            { label: "拉回合并（远端→本机）", value: "pull" },
            { label: "记录与日志", value: "history" },
          ],
        },
      ],
    },
  ];

  if (state.activeView === "send") sections.push(buildSendSection(state));
  else if (state.activeView === "pull") sections.push(buildPullSection(state));
  else sections.push(buildHistorySection(state));

  return {
    componentVersion: 1,
    kind: "form",
    title: "AGY 会话互传",
    description: "在本地 Antigravity 与远端 SSH 主机间双向迁移、增量拉回合并会话及生成文档。",
    sections,
  };
}

module.exports = {
  buildSidebarSchema,
  buildTabSchema,
};
