// SPDX-License-Identifier: MIT
"use strict";

const assert = require("node:assert/strict");
const { execFileSync, spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const test = require("node:test");

const { parseSshConfigHosts, recordMapping, loadRegistry, deleteMapping } = require("../lib/config");
const { TarBuilder, safeExtractTar, writeTarGzFile, safeExtractTarGzFile } = require("../lib/tar");
const {
  applyTitlePrefix,
  backupSqliteFile,
  encodeVarint,
  importNativeConversationPackage,
  mergeAgyhubSummariesProto,
  parsePbFields,
  patchAnnotationTitle,
  patchRawSummaryTitle,
  remapRawSummaryBlob,
  remapTrajectoryMetaBlob,
} = require("../lib/native_db");
const { unquoteJsonStr, extractUserText, parseTranscriptMarkdown, buildInlineTail } = require("../lib/transcript");
const remoteScripts = require("../lib/remote_scripts");
const { buildSidebarSchema, buildTabSchema } = require("../lib/ui");

test("tar roundtrip handles CJK paths, long paths, binary data, and blocks traversal", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy_tar_test_"));
  try {
    const tb = new TarBuilder();
    const bin = Buffer.from([0, 1, 2, 255, 128, 64, 13, 10]);
    const longName = `docs/${"长目录".repeat(12)}/报告_中文.txt`;
    tb.addBuffer(longName, Buffer.from("你好 OxideTerm 插件！", "utf8"));
    tb.addBuffer("bin/data.bin", bin);
    tb.addBuffer("../escape.txt", Buffer.from("bad", "utf8"));
    tb.addBuffer("/abs/escape.txt", Buffer.from("bad", "utf8"));

    const gz = tb.toGzipBuffer();
    const dest = path.join(tmp, "out");
    const res = safeExtractTar(gz, dest, { gzip: true, overwrite: true });
    assert.equal(res.saved.length, 2);
    assert.equal(fs.readFileSync(path.join(dest, longName), "utf8"), "你好 OxideTerm 插件！");
    assert.deepEqual(fs.readFileSync(path.join(dest, "bin/data.bin")), bin);
    assert.equal(fs.existsSync(path.join(tmp, "escape.txt")), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("transcript parser unquotes JSON Path, skips handover turn 0, collects docs", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy_tr_test_"));
  try {
    assert.equal(unquoteJsonStr('"/tmp/中文.md"'), "/tmp/中文.md");
    assert.equal(extractUserText("<USER_REQUEST>\n你好\n</USER_REQUEST>"), "你好");

    const tp = path.join(tmp, "transcript.jsonl");
    const rows = [
      { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>这是一个从本地 Antigravity 无缝迁入的续聊会话。</USER_REQUEST>", created_at: "2026-12-01T00:00:00Z" },
      { step_index: 1, source: "MODEL", type: "PLANNER_RESPONSE", content: "收到上下文", created_at: "2026-12-01T00:00:05Z" },
      { step_index: 2, source: "USER_EXPLICIT", type: "USER_INPUT", content: "<USER_REQUEST>写个报告</USER_REQUEST>", created_at: "2026-12-01T00:01:00Z" },
      { step_index: 3, source: "MODEL", type: "PLANNER_RESPONSE", thinking: "深度思考内容", content: "已写入", tool_calls: [{ name: "write_file", args: { Path: JSON.stringify("/home/user/report.md"), Content: "hello" } }], created_at: "2026-12-01T00:01:10Z" },
      { step_index: 4, source: "MODEL", type: "GENERIC", exit_code: 0, content: "COMPLETE_TOOL_OUTPUT_MARKER", created_at: "2026-12-01T00:01:11Z" },
      { step_index: 5, source: "SYSTEM", type: "SYSTEM_MESSAGE", content: "SYS_MSG_MARKER", created_at: "2026-12-01T00:01:12Z" },
    ];
    fs.writeFileSync(tp, rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

    const parsed = parseTranscriptMarkdown(tp, { skipHandoverTurn0: true });
    assert.equal(parsed.turnCount, 1);
    assert.equal(parsed.maxStep, 5);
    assert.deepEqual(parsed.touchedPaths, ["/home/user/report.md"]);
    assert.ok(!parsed.mdBody.includes("收到上下文"));
    assert.ok(parsed.mdBody.includes("写个报告"));
    assert.ok(!parsed.mdBody.includes("COMPLETE_TOOL_OUTPUT_MARKER"));
    assert.ok(!parsed.mdBody.includes("深度思考内容"));

    const full = parseTranscriptMarkdown(tp, { skipHandoverTurn0: true, fullMode: true });
    assert.ok(full.mdBody.includes("深度思考内容"));
    assert.ok(full.mdBody.includes("COMPLETE_TOOL_OUTPUT_MARKER"));
    assert.ok(full.mdBody.includes("SYS_MSG_MARKER"));
    assert.ok(full.mdBody.includes('"Content": "hello"'));

    const tail = buildInlineTail("a\n## 用户 (1)\nhello", 100);
    assert.equal(tail.truncated, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("ssh config parser deduplicates entries and ignores wildcards", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy_sshcfg_"));
  try {
    const cfg = path.join(tmp, "config");
    fs.writeFileSync(cfg, [
      "Host *",
      "  ServerAliveInterval 60",
      "Host dev",
      "  HostName 10.0.0.5",
      "  User alice",
      "  Port 2222",
      "Host dev-dup",
      "  HostName 10.0.0.5",
      "  User alice",
      "  Port 2222",
    ].join("\n"), "utf8");
    const list = parseSshConfigHosts(cfg);
    assert.equal(list.length, 1);
    assert.equal(list[0].host, "10.0.0.5");
    assert.equal(list[0].user, "alice");
    assert.equal(list[0].port, 2222);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("registry record/load/delete roundtrip", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy_reg_"));
  try {
    const rp = path.join(tmp, "reg.json");
    recordMapping({ winId: "w1", remoteId: "r1", title: "测试", host: { host: "1.2.3.4", user: "u", port: 22 }, lastSentWinStep: 12, registryPath: rp });
    const reg = loadRegistry(rp);
    assert.equal(reg.mappings.w1.remote_id, "r1");
    assert.equal(reg.mappings.w1.last_sent_win_step, 12);
    deleteMapping("w1", rp);
    assert.equal(Object.keys(loadRegistry(rp).mappings).length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("streaming tar.gz handles CJK/long paths, binary files, and blocks traversal", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy_star_test_"));
  try {
    const srcFile = path.join(tmp, "payload.bin");
    const bin = Buffer.alloc(150000);
    for (let i = 0; i < bin.length; i += 1) bin[i] = i % 251;
    fs.writeFileSync(srcFile, bin);
    const gz = path.join(tmp, "out.tar.gz");
    const longName = `brain/${"中文目录".repeat(12)}/日志.bin`;
    await writeTarGzFile(gz, [
      { arcname: longName, filePath: srcFile },
      { arcname: "meta.json", buffer: Buffer.from('{"ok":true}', "utf8") },
      { arcname: "empty.txt", buffer: Buffer.alloc(0) },
      { arcname: "../evil.txt", buffer: Buffer.from("nope") },
      { arcname: "C:/evil.txt", buffer: Buffer.from("nope") },
    ]);
    const dest = path.join(tmp, "ext");
    const res = await safeExtractTarGzFile(gz, dest, { overwrite: true });
    assert.equal(res.saved.length, 3);
    assert.deepEqual(fs.readFileSync(path.join(dest, longName)), bin);
    assert.equal(fs.readFileSync(path.join(dest, "meta.json"), "utf8"), '{"ok":true}');
    assert.equal(fs.readFileSync(path.join(dest, "empty.txt")).length, 0);
    assert.equal(fs.existsSync(path.join(tmp, "evil.txt")), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("native DB backup, protobuf project remap, summary upsert, and proto merge roundtrip", async () => {
  const { DatabaseSync } = require("node:sqlite");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy_nat_test_"));
  try {
    const cid = "11111111-2222-3333-4444-555555555555";
    const mkBytes = (fn, val) => {
      const b = Buffer.isBuffer(val) ? val : Buffer.from(val, "utf8");
      return Buffer.concat([encodeVarint((fn << 3) | 2), encodeVarint(b.length), b]);
    };
    const trajMeta = Buffer.concat([
      mkBytes(1, "file:///home/remote/proj"),
      mkBytes(6, cid),
      mkBytes(7, "file:///home/remote/proj"),
      mkBytes(18, "remote-proj-uuid"),
    ]);
    const rawSummary = Buffer.concat([
      mkBytes(1, "Remote Native Title"),
      mkBytes(9, mkBytes(1, "file:///home/remote/proj")),
      mkBytes(15, mkBytes(1, "Remote Native Title")),
      mkBytes(17, trajMeta),
    ]);
    assert.equal(applyTitlePrefix("[迁入] [迁入] Hello", "[迁入]"), "[迁入] Hello");
    assert.equal(applyTitlePrefix("Hello", "[远端]"), "[远端] Hello");
    assert.ok(patchAnnotationTitle('title:"Old"  last_user_view_time:{seconds:1}', '[迁入] "New"').includes('title:"[迁入] \\"New\\""'));
    const retitledSum = patchRawSummaryTitle(rawSummary, "[迁入] Remote Native Title");
    const retitledF1 = parsePbFields(retitledSum).find((f) => f.fn === 1).value.toString("utf8");
    const retitledF15F1 = parsePbFields(parsePbFields(retitledSum).find((f) => f.fn === 15).value).find((f) => f.fn === 1).value.toString("utf8");
    assert.equal(retitledF1, "[迁入] Remote Native Title");
    assert.equal(retitledF15F1, "[迁入] Remote Native Title");
    assert.equal(remapTrajectoryMetaBlob(trajMeta, "outside-of-project", true).includes("remote-proj-uuid"), false);
    const remappedSum = remapRawSummaryBlob(rawSummary, "outside-of-project", true);
    const topFns = parsePbFields(remappedSum).map((f) => f.fn);
    assert.ok(!topFns.includes(9));
    assert.ok(remappedSum.includes(Buffer.from("outside-of-project")));

    // Build live source WAL DB + extracted package dir
    const pkgDir = path.join(tmp, "pkg");
    const brainSrc = path.join(pkgDir, "brain");
    fs.mkdirSync(brainSrc, { recursive: true });
    fs.writeFileSync(path.join(brainSrc, "note.md"), "# hi", "utf8");
    const liveSrcDb = path.join(tmp, "live_src.db");
    const w = new DatabaseSync(liveSrcDb);
    w.exec("PRAGMA journal_mode=WAL; CREATE TABLE steps(idx INTEGER PRIMARY KEY, val TEXT); CREATE TABLE trajectory_metadata_blob(id TEXT PRIMARY KEY, data BLOB); INSERT INTO steps VALUES (0, 'hello');");
    w.prepare("INSERT INTO trajectory_metadata_blob VALUES ('main', ?)").run(trajMeta);
    await backupSqliteFile(liveSrcDb, path.join(pkgDir, "conversation.db"));
    w.close();

    fs.writeFileSync(path.join(pkgDir, "native_manifest.json"), JSON.stringify({ conversation_id: cid, title: "Remote Native Title", step_count: 1 }), "utf8");
    fs.writeFileSync(path.join(pkgDir, "summary_row.json"), JSON.stringify({ conversation_id: cid, title: "Remote Native Title", step_count: 1, project_id: "remote-proj-uuid", workspace_uris: '["file:///home/remote/proj"]', extra_remote_col: 99 }), "utf8");
    fs.writeFileSync(path.join(pkgDir, "summary_raw.bin"), rawSummary);
    fs.writeFileSync(path.join(pkgDir, "annotation.pbtxt"), 'title:"Remote Native Title"\n', "utf8");

    // Build target fake agyRoot with slightly older schema (no extra_remote_col)
    const agyRoot = path.join(tmp, "agy");
    fs.mkdirSync(agyRoot, { recursive: true });
    const sumDb = new DatabaseSync(path.join(agyRoot, "conversation_summaries.db"));
    sumDb.exec("CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, title TEXT, step_count INTEGER, project_id TEXT, workspace_uris TEXT, app_data_dir TEXT, last_modified_time TEXT, last_user_input_time TEXT, raw_summary BLOB);");
    sumDb.close();
    const protoPath = path.join(agyRoot, "agyhub_summaries_proto.pb");
    mergeAgyhubSummariesProto(protoPath, "other-id", mkBytes(1, "Other"));

    const res = await importNativeConversationPackage(pkgDir, {
      agyRoot,
      backupsRoot: path.join(tmp, "backups"),
      pendingRoot: path.join(tmp, "pending"),
      titlePrefix: "[迁入]",
    });
    assert.equal(res.remapped_project, true);
    assert.equal(res.db_deferred, false);
    assert.equal(res.proto_updated, true);
    assert.equal(res.brain_files_copied, 1);
    assert.equal(res.title, "[迁入] Remote Native Title");
    assert.ok(fs.existsSync(res.reapply_cmd));
    assert.ok(fs.existsSync(path.join(agyRoot, "conversations", `${cid}.db`)));
    assert.ok(fs.existsSync(path.join(agyRoot, "brain", cid, "note.md")));
    assert.ok(fs.readFileSync(path.join(agyRoot, "annotations", `${cid}.pbtxt`), "utf8").includes('title:"[迁入] Remote Native Title"'));

    const chk = new DatabaseSync(path.join(agyRoot, "conversation_summaries.db"), { readOnly: true });
    const row = chk.prepare("SELECT title, project_id, workspace_uris, step_count FROM conversation_summaries WHERE conversation_id = ?").get(cid);
    chk.close();
    assert.equal(row.title, "[迁入] Remote Native Title");
    assert.equal(row.project_id, "outside-of-project");
    assert.equal(row.workspace_uris, "");
    assert.equal(row.step_count, 1);
    const protoIds = parsePbFields(fs.readFileSync(protoPath)).map((f) => parsePbFields(f.value).find((sf) => sf.fn === 1).value.toString("utf8"));
    assert.ok(protoIds.includes("other-id"));
    assert.ok(protoIds.includes(cid));

    const convChk = new DatabaseSync(path.join(agyRoot, "conversations", `${cid}.db`), { readOnly: true });
    const tmb = Buffer.from(convChk.prepare("SELECT data FROM trajectory_metadata_blob WHERE id='main'").get().data);
    convChk.close();
    assert.ok(tmb.includes(Buffer.from("outside-of-project")));
    assert.ok(!tmb.includes(Buffer.from("remote-proj-uuid")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("all embedded remote Python scripts compile cleanly", () => {
  const scripts = Object.entries(remoteScripts);
  assert.equal(scripts.length, 6);
  for (const [name, src] of scripts) {
    execFileSync("python", ["-c", "import sys; compile(sys.stdin.read(), sys.argv[1], 'exec')", name], {
      input: src,
      encoding: "utf8",
      windowsHide: true,
    });
  }
});

test("UI schemas pass structural invariants for OxideTerm componentVersion 1", () => {
  const mockState = {
    hosts: [{ id: "h1", name: "Dev", host: "10.0.0.1", user: "u", port: 22, source: "oxideterm", online: true }],
    selectedHostId: "h1",
    manualExpanded: false,
    manualHost: { user: "", host: "", port: 22 },
    probeState: "ok",
    activeView: "send",
    busy: false,
    busyAction: "",
    progressValue: 0,
    progressLabel: "",
    notice: { tone: "success", label: "ok" },
    opts: { transferMode: "native", fullMode: true, includeArtifacts: true, includeUploads: true, includeWorkspaceDocs: true, autoPrompt: true, addPrefix: true, prefixText: "[迁入]", includeArchived: false, pullIncrementalOnly: true, pullCreateLocal: true, pullAddNativePrefix: true, pullAddMergedPrefix: true, mergedPrefixText: "[已合并]", pullMirrorToOriginBrain: true },
    localConvs: [{ id: "c1", title: "Hello", linked_remote_id: "", update_local: "2026-12-30 10:00", brain_size: 2048 }],
    localError: "",
    localSearch: "",
    selectedLocalId: "c1",
    sendSummaryMd: "",
    remoteConvs: [],
    remoteLoaded: false,
    remoteError: "",
    remoteSearch: "",
    selectedRemoteId: "",
    pullSummaryMd: "",
    lastDeltaText: "",
    registry: { mappings: {} },
    selectedMappingId: "",
    logs: [],
    getSelectedHost() { return this.hosts[0]; },
  };
  const allowedKinds = new Set([
    "text", "password", "number", "checkbox", "select", "radioGroup", "slider",
    "segmentedControl", "button", "iconButton", "stack", "row", "columns",
    "actionRow", "card", "toolbar", "alert", "markdown", "code", "codeBlock",
    "statusBadge", "badge", "progress", "table", "list", "emptyState", "divider", "keyValue",
  ]);
  const checkControls = (list) => {
    for (const c of list || []) {
      assert.ok(allowedKinds.has(c.kind), `Unsupported v2.6.0 control kind: ${c.kind}`);
      if (c.columnDefs) {
        for (const col of c.columnDefs) {
          assert.ok(["primary", "meta", "mono", undefined].includes(col.style), `Unsupported columnDef style: ${col.style}`);
          assert.equal(col.width, undefined);
          assert.equal(col.align, undefined);
        }
      }
      if (c.children) checkControls(c.children);
    }
  };
  for (const mode of ["native", "handover_full", "handover_summary"]) {
    mockState.opts.transferMode = mode;
    for (const busy of [false, true]) {
      mockState.busy = busy;
      mockState.busyAction = busy ? "pull" : "";
      mockState.progressValue = busy ? 45 : 0;
      mockState.progressLabel = busy ? "拉回中" : "";
      for (const view of ["send", "pull", "history"]) {
        mockState.activeView = view;
        mockState.manualExpanded = true;
        const tab = buildTabSchema(mockState);
        assert.equal(tab.componentVersion, 1);
        assert.equal(tab.kind, "form");
        for (const sec of tab.sections) {
          assert.notEqual(sec.id, "root");
          checkControls(sec.controls);
        }
      }
    }
  }
  const panel = buildSidebarSchema(mockState);
  assert.equal(panel.componentVersion, 1);
  for (const sec of panel.sections) checkControls(sec.controls);
});

test("process plugin JSONL handshake (activate -> ready -> health -> deactivate)", async () => {
  const child = spawn(process.execPath, [path.resolve(__dirname, "../bin/plugin.js")], {
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const frames = [];
  const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on("line", (line) => frames.push(JSON.parse(line)));

  const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
  const waitFor = async (pred, timeoutMs = 4000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const hit = frames.find(pred);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error(`Timeout waiting for frame. Got ${frames.length} frames.`);
  };

  send({
    protocolVersion: 1,
    requestId: "act-1",
    payload: {
      requestId: "act-1",
      kind: {
        type: "activate",
        manifest: { id: "com.agy.session-sync", name: "AGY", version: "1.0.0" },
        permissions: { capabilities: ["ui.write"], allowedHostApis: [] },
      },
    },
  });

  const actResp = await waitFor((f) => f.requestId === "act-1" && f.payload?.result);
  assert.equal(actResp.payload.result.status, "ok");
  assert.ok(frames.some((f) => f.payload?.type === "runtimeReady"));
  assert.ok(frames.some((f) => f.payload?.type === "registerContribution" && f.payload?.registration?.kind === "tab"));
  assert.ok(frames.some((f) => f.payload?.type === "registerContribution" && f.payload?.registration?.kind === "sidebar-panel"));

  send({ protocolVersion: 1, requestId: "hp-1", payload: { requestId: "hp-1", kind: { type: "health" } } });
  const hpResp = await waitFor((f) => f.requestId === "hp-1" && f.payload?.result);
  assert.equal(hpResp.payload.result.value.ok, true);

  send({ protocolVersion: 1, requestId: "kill-1", payload: { requestId: "kill-1", kind: { type: "deactivate" } } });
  await new Promise((res) => child.once("exit", res));
  rl.close();
});
