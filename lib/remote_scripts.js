// SPDX-License-Identifier: MIT
"use strict";

/**
 * Self-contained Python scripts executed on the remote Linux host over SSH.
 * Remote CSRF tokens are read and consumed strictly on the remote loopback interface.
 */

const REMOTE_DISCOVER_FUNC = String.raw`
def find_target_server():
    daemon_dir = os.path.expanduser("~/.gemini/antigravity/daemon")
    paths = glob.glob(os.path.join(daemon_dir, "ls_*.json")) + glob.glob(os.path.join(daemon_dir, "hub_*.json"))
    paths.sort(key=lambda p: os.path.getmtime(p), reverse=True)
    ranked = []
    for p in paths:
        try:
            d = json.load(open(p, encoding="utf-8"))
        except Exception:
            continue
        pid = int(d.get("pid") or 0)
        port = int(d.get("httpPort") or 0)
        tok = str(d.get("csrfToken") or "")
        if not port or not tok or not os.path.exists(f"/proc/{pid}"):
            continue
        cmd = ""
        try:
            cmd = open(f"/proc/{pid}/cmdline", "rb").read().replace(b"\x00", b" ").decode(errors="ignore")
        except Exception:
            pass
        if "agy-hub-ssh" in cmd:
            prio, tag = 0, "SSH-HUB (agy-hub-ssh)"
        elif "host_bridge" in cmd:
            prio, tag = 1, "REMOTE-DESKTOP"
        else:
            prio, tag = 2, "OTHER-HUB"
        ranked.append((prio, -os.path.getmtime(p), p, pid, port, tok, tag, str(d.get("lsVersion") or "")))
    ranked.sort()
    for _, _, p, pid, port, tok, tag, ver in ranked:
        url = f"http://127.0.0.1:{port}/product.v1.ConversationService/ListConversations"
        req = urllib.request.Request(
            url, data=b'{"pageSize": 1}',
            headers={"Content-Type": "application/json", "Connect-Protocol-Version": "1", "x-antigravity-csrf-token": tok},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=3):
                return {"port": port, "pid": pid, "token": tok, "tag": tag, "version": ver, "file": os.path.basename(p), "ranked": ranked}
        except Exception:
            continue
    raise RuntimeError("远端未找到正在运行的 Antigravity language_server，请先通过 SSH 连接一次远端主机。")
`;

const REMOTE_PROBE_PY =
  "import glob, json, os, urllib.request\n" +
  REMOTE_DISCOVER_FUNC +
  String.raw`
try:
    srv = find_target_server()
    url = f"http://127.0.0.1:{srv['port']}/product.v1.ConversationService/ListConversations"
    req = urllib.request.Request(
        url, data=b'{"pageSize": 50}',
        headers={"Content-Type": "application/json", "Connect-Protocol-Version": "1", "x-antigravity-csrf-token": srv["token"]},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=4) as r:
        res = json.loads(r.read().decode("utf-8", errors="replace"))
    print(json.dumps({
        "ok": True,
        "port": srv["port"],
        "pid": srv["pid"],
        "version": srv["version"],
        "tag": srv["tag"],
        "file": srv["file"],
        "conv_count": len(res.get("conversations", [])),
        "all_alive": [{"tag": x[6], "port": x[4], "pid": x[3], "ver": x[7]} for x in srv["ranked"]],
    }, ensure_ascii=False))
except Exception as e:
    print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
`;

const REMOTE_LIST_PY =
  "import base64, glob, json, os, sys, urllib.request\n" +
  REMOTE_DISCOVER_FUNC +
  String.raw`
try:
    params = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8")) if len(sys.argv) > 1 else {}
    inc_arch = bool(params.get("include_archived", False))
    srv = find_target_server()
    url = f"http://127.0.0.1:{srv['port']}/product.v1.ConversationService/ListConversations"
    req = urllib.request.Request(
        url, data=json.dumps({"pageSize": 100, "includeArchived": inc_arch}).encode("utf-8"),
        headers={"Content-Type": "application/json", "Connect-Protocol-Version": "1", "x-antigravity-csrf-token": srv["token"]},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=6) as r:
        res = json.loads(r.read().decode("utf-8", errors="replace"))

    def dir_size(path):
        total = 0
        if not os.path.isdir(path):
            return 0
        for root, _, fnames in os.walk(path):
            for fn in fnames:
                try:
                    total += os.path.getsize(os.path.join(root, fn))
                except OSError:
                    pass
        return total

    items = []
    for c in res.get("conversations", []):
        cid = c.get("id", "")
        ann = c.get("annotations") or {}
        st = c.get("state") or {}
        meta = c.get("metadata") or {}
        tags = list(meta.get("tags") or []) + list(ann.get("tags") or [])
        brain = os.path.expanduser(f"~/.gemini/antigravity/brain/{cid}")
        items.append({
            "id": cid,
            "title": (ann.get("title") or st.get("summary") or "(未命名会话)").strip(),
            "run_state": st.get("runState", ""),
            "update_time": st.get("updateTime", ""),
            "archived": bool(ann.get("archived", False)),
            "tags": tags,
            "brain_size": dir_size(brain),
            "summary": (st.get("summary") or "").strip(),
        })
    print(json.dumps({"ok": True, "server": {"tag": srv["tag"], "version": srv["version"], "port": srv["port"]}, "conversations": items}, ensure_ascii=False))
except Exception as e:
    print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
    raise SystemExit(1)
`;

const REMOTE_IMPORT_PY =
  "import glob, io, json, os, sys, tarfile, urllib.request, urllib.error\n" +
  REMOTE_DISCOVER_FUNC +
  String.raw`
def safe_extract(tf, dest_dir):
    dest_abs = os.path.abspath(dest_dir)
    count = 0
    for member in tf.getmembers():
        if not member.isfile():
            continue
        norm = os.path.normpath(member.name).lstrip("/\\")
        target = os.path.abspath(os.path.join(dest_abs, norm))
        if not target.startswith(dest_abs + os.sep):
            continue
        os.makedirs(os.path.dirname(target), exist_ok=True)
        src = tf.extractfile(member)
        if src is None:
            continue
        with open(target, "wb") as out:
            out.write(src.read())
        count += 1
    return count

def main():
    raw = sys.stdin.buffer.read()
    if not raw:
        raise RuntimeError("未收到任何 tar.gz 数据")
    srv = find_target_server()
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as tf:
        mf = tf.extractfile("manifest.json")
        if mf is None:
            raise RuntimeError("数据包缺少 manifest.json")
        manifest = json.loads(mf.read().decode("utf-8"))
        folder = manifest.get("folder_name", "imported")
        folder = "".join(ch for ch in folder if ch.isalnum() or ch in ("_", "-")) or "imported"
        base_dir = os.path.expanduser("~/.gemini/antigravity/imported_sessions")
        dest_dir = os.path.join(base_dir, folder)
        os.makedirs(dest_dir, exist_ok=True)
        extracted = safe_extract(tf, dest_dir)

    history_path = os.path.join(dest_dir, "conversation_history.md")
    transcript_path = os.path.join(dest_dir, "transcript.jsonl")
    transcript_full_path = os.path.join(dest_dir, "transcript_full.jsonl")
    artifacts_dir = os.path.join(dest_dir, "artifacts")
    has_artifacts = os.path.isdir(artifacts_dir) and bool(os.listdir(artifacts_dir))
    full_note = f"- 远端完整原始 transcript：{transcript_full_path}\n" if os.path.isfile(transcript_full_path) else ""

    art_note = f"- 同步的 artifacts/附件/文档目录：{artifacts_dir}\n" if has_artifacts else "- 同步的 artifacts/附件目录：（无）\n"
    trunc_note = "（以下仅内联最近对话尾段，完整内容请按需读取上方 conversation_history.md 或 transcript_full.jsonl）" if manifest.get("inline_truncated") else "（已完整内联）"
    src_id = str(manifest.get("source_id") or "")

    handover_prompt = (
        f"这是一个从本地 Antigravity 无缝迁入的续聊会话。\n\n"
        f"- 原会话标题：{manifest.get('source_title')}\n"
        f"- 原会话 ID：{src_id}\n"
        f"- 导出模式：{'完整全部对话与文件' if manifest.get('full_mode') else '精简摘要'}\n"
        f"- 导出时间：{manifest.get('exported_at')}\n"
        f"- 远端完整历史记录：{history_path}\n"
        f"- 远端原始 transcript：{transcript_path}\n"
        f"{full_note}"
        f"{art_note}\n"
        f"---\n\n"
        f"### 迁入的上下文摘要 {trunc_note}\n\n"
        f"{manifest.get('inline_tail', '')}\n\n"
        f"---\n\n"
        f"请简短确认你已收到上述历史上下文和远端文件路径（概括目前最新进展和下一步待办，不要重复执行之前已完成的操作），然后等待我继续发指令。"
    )

    payload = {
        "title": manifest.get("remote_title") or manifest.get("source_title") or "Imported Conversation",
        "model": manifest.get("model") or "flash",
        "tags": ["imported-from-local", f"origin:{src_id[:8]}"],
    }
    if manifest.get("auto_prompt", True):
        payload["prompt"] = [{"text": handover_prompt}]

    url = f"http://127.0.0.1:{srv['port']}/product.v1.ConversationService/CreateConversation"
    req = urllib.request.Request(
        url,
        data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": srv["token"],
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            res = json.loads(r.read().decode("utf-8", errors="replace"))
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"CreateConversation HTTP {e.code}: {err_body}")

    conv = res.get("conversation") or {}
    print(json.dumps({
        "ok": True,
        "remote_conversation_id": conv.get("id", ""),
        "remote_title": payload["title"],
        "remote_dir": dest_dir,
        "extracted_files": extracted,
        "server_tag": srv["tag"],
        "server_port": srv["port"],
        "server_version": srv["version"],
        "auto_prompt": bool(manifest.get("auto_prompt", True)),
        "handover_prompt": "" if manifest.get("auto_prompt", True) else handover_prompt,
    }, ensure_ascii=False))

try:
    main()
except Exception as e:
    print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
    raise SystemExit(1)
`;

const REMOTE_PULL_PY = String.raw`
import base64, datetime as dt, io, json, os, re, sys, tarfile

USER_REQ_RE = re.compile(r"<USER_REQUEST>\s*(.*?)\s*</USER_REQUEST>", re.DOTALL)
BLOCKED_PREFIXES = ("/etc/", "/proc/", "/sys/", "/dev/", "/usr/", "/bin/", "/sbin/", "/lib/", "/boot/")
DOC_TOOLS = {"write_file", "edit_file", "write_to_file", "create_file"}

def unquote_str(val):
    if not isinstance(val, str):
        return ""
    s = val.strip()
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        try:
            dec = json.loads(s)
            if isinstance(dec, str):
                return dec.strip()
        except Exception:
            pass
        return s[1:-1].strip()
    return s

def fmt_ts(iso_str):
    if not iso_str:
        return ""
    try:
        s = iso_str.replace("Z", "+00:00")
        s = re.sub(r"\.(\d{6})\d+", r".\1", s)
        return dt.datetime.fromisoformat(s).astimezone().strftime("%Y-%m-%d %H:%M")
    except Exception:
        return str(iso_str)[:16].replace("T", " ")

def extract_user_text(raw):
    if not raw:
        return ""
    m = USER_REQ_RE.search(raw)
    return m.group(1).strip() if m else raw.strip()

def summarize_tc(tc):
    name = tc.get("name", "tool")
    args = tc.get("args") or {}
    if isinstance(args, dict):
        if "toolSummary" in args:
            return f"` + "`" + String.raw`{name}` + "`" + String.raw`: {unquote_str(args['toolSummary'])}"
        if "Path" in args:
            return f"` + "`" + String.raw`{name}` + "`" + String.raw`: ` + "`" + String.raw`{unquote_str(args['Path'])}` + "`" + String.raw`"
        if "query" in args:
            return f"` + "`" + String.raw`{name}` + "`" + String.raw`: {unquote_str(args['query'])}"
        if "CommandLine" in args:
            cmd = unquote_str(args["CommandLine"]).replace("\n", " ")
            if len(cmd) > 120:
                cmd = cmd[:120] + "..."
            return f"` + "`" + String.raw`{name}` + "`" + String.raw`: ` + "`" + String.raw`{cmd}` + "`" + String.raw`"
    return f"` + "`" + String.raw`{name}` + "`" + String.raw`"

def parse_transcript(tp, min_step_excl=-1, skip_handover=True, full_mode=False):
    lines, turn_count, max_step, touched, seen, skip_reply = [], 0, -1, [], set(), False
    if not os.path.isfile(tp):
        return "", 0, -1, []
    with open(tp, encoding="utf-8", errors="replace") as f:
        for raw_line in f:
            raw_line = raw_line.strip()
            if not raw_line:
                continue
            try:
                obj = json.loads(raw_line)
            except Exception:
                continue
            step = obj.get("step_index")
            if isinstance(step, int) and step > max_step:
                max_step = step
            if isinstance(step, int) and step <= min_step_excl:
                continue
            src = obj.get("source", "")
            typ = obj.get("type", "")
            ts = fmt_ts(obj.get("created_at", ""))
            content = obj.get("content") or ""
            if src == "USER_EXPLICIT" and typ == "USER_INPUT":
                ut = extract_user_text(content)
                if skip_handover and step == 0 and ("无缝迁入的续聊会话" in ut or "这是一个从 Windows 本地" in ut):
                    skip_reply = True
                    continue
                skip_reply = False
                turn_count += 1
                lines.extend([f"## 用户 ({ts})", ""])
                if ut:
                    lines.extend([ut, ""])
                media = obj.get("media") or []
                if media:
                    lines.append("**附带媒体/文件：**")
                    for m in media:
                        lines.append(f"- {os.path.basename(str(m.get('uri') or ''))} ({str(m.get('mime_type') or '')})")
                    lines.append("")
            elif src == "MODEL" and typ == "PLANNER_RESPONSE":
                if skip_reply:
                    continue
                thinking = obj.get("thinking") or ""
                if full_mode and isinstance(thinking, str) and thinking.strip():
                    lines.extend(["<details><summary>思考过程</summary>", "", thinking.strip(), "", "</details>", ""])
                tcs = obj.get("tool_calls") or []
                if content.strip():
                    lines.extend([f"### 助手 ({ts})", "", content.strip(), ""])
                if tcs:
                    sums = []
                    for tc in tcs:
                        if not isinstance(tc, dict):
                            continue
                        if full_mode:
                            tname = tc.get("name", "tool")
                            targs = json.dumps(tc.get("args") or {}, ensure_ascii=False, indent=2)
                            lines.extend([f"<details><summary>工具调用：{tname}</summary>", "", "\x60\x60\x60json", targs, "\x60\x60\x60", "", "</details>", ""])
                        else:
                            sums.append(summarize_tc(tc))
                        if tc.get("name") in DOC_TOOLS:
                            args = tc.get("args") or {}
                            pv = unquote_str(args.get("Path") or args.get("TargetFile") or "")
                            if pv and pv not in seen:
                                seen.add(pv)
                                touched.append(pv)
                    if not full_mode and sums:
                        lines.extend(["<details><summary>调用工具记录</summary>", ""])
                        lines.extend([f"- {s}" for s in sums])
                        lines.extend(["", "</details>", ""])
            elif src == "MODEL" and typ == "GENERIC":
                if skip_reply:
                    continue
                ec = obj.get("exit_code")
                if full_mode:
                    if content.strip() or ec is not None:
                        lbl = f"工具输出 (exit {ec})" if ec is not None else "工具输出"
                        lines.extend([f"<details><summary>{lbl}</summary>", "", "\x60\x60\x60text", content.replace("\r", ""), "\x60\x60\x60", "", "</details>", ""])
                elif ec not in (None, 0):
                    snip = content.strip().replace("\r", "")
                    if len(snip) > 400:
                        snip = snip[:400] + "\n...(已截断)"
                    lines.extend([f"> 工具执行返回非零退出码 {ec}：\n> " + snip.replace("\n", "\n> "), ""])
            elif src == "SYSTEM" and typ == "ERROR_MESSAGE":
                if skip_reply:
                    continue
                err = str(obj.get("error") or content).strip()
                if err:
                    lines.extend([f"> **[系统错误 {ts}]** {err}", ""])
            elif full_mode and src == "SYSTEM" and typ in ("SYSTEM_MESSAGE", "CHECKPOINT"):
                if skip_reply:
                    continue
                if content.strip():
                    lines.extend([f"<details><summary>系统记录：{typ} ({ts})</summary>", "", content.strip(), "", "</details>", ""])
    return "\n".join(lines), turn_count, max_step, touched

def main():
    params = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8")) if len(sys.argv) > 1 else json.loads(sys.stdin.read())
    cid = str(params["remote_id"]).strip()
    min_step = int(params.get("min_step_exclusive", -1))
    full_mode = bool(params.get("full_mode", False))
    inc_art = True if full_mode else bool(params.get("include_artifacts", True))
    inc_up = True if full_mode else bool(params.get("include_uploads", True))
    inc_ws = bool(params.get("include_workspace_docs", True))
    eff_mb = max(500, int(params.get("max_file_mb", 500))) if full_mode else max(1, int(params.get("max_file_mb", 30)))
    max_bytes = int(eff_mb * 1024 * 1024)
    dry_run = bool(params.get("dry_run", False))

    brain = os.path.expanduser(f"~/.gemini/antigravity/brain/{cid}")
    tp_compact = os.path.join(brain, ".system_generated", "logs", "transcript.jsonl")
    tp_full = os.path.join(brain, ".system_generated", "logs", "transcript_full.jsonl")
    tp = tp_full if (full_mode and os.path.isfile(tp_full)) else tp_compact

    delta_md, delta_turns, max_step, _ = parse_transcript(tp, min_step_excl=min_step, skip_handover=True, full_mode=full_mode)
    full_md, full_turns, _, touched_all = parse_transcript(tp, min_step_excl=-1, skip_handover=True, full_mode=full_mode)

    files, warnings, seen_real = [], [], set()

    def try_add(fpath, arcname, origin_label):
        try:
            real = os.path.realpath(fpath)
        except OSError:
            return
        if real in seen_real or not os.path.isfile(real) or real.startswith(BLOCKED_PREFIXES):
            return
        sz = os.path.getsize(real)
        if sz > max_bytes:
            warnings.append(f"跳过大文件（>{eff_mb}MB）：{origin_label} ({sz / 1048576:.1f} MB)")
            return
        seen_real.add(real)
        files.append((real, arcname, origin_label, sz))

    if os.path.isdir(brain):
        if inc_art:
            for name in sorted(os.listdir(brain)):
                if name in (".system_generated", ".user_uploaded"):
                    continue
                if not full_mode and name == "browser_sandbox":
                    continue
                fullp = os.path.join(brain, name)
                if os.path.isfile(fullp):
                    try_add(fullp, f"generated_docs/brain/{name}", f"brain/{name}")
                elif os.path.isdir(fullp):
                    for root, _, fnames in os.walk(fullp):
                        for fn in sorted(fnames):
                            subp = os.path.join(root, fn)
                            rel = os.path.relpath(subp, brain).replace("\\", "/")
                            try_add(subp, f"generated_docs/brain/{rel}", f"brain/{rel}")
            if full_mode:
                tasks_dir = os.path.join(brain, ".system_generated", "tasks")
                if os.path.isdir(tasks_dir):
                    for root, _, fnames in os.walk(tasks_dir):
                        for fn in sorted(fnames):
                            subp = os.path.join(root, fn)
                            rel = os.path.relpath(subp, brain).replace("\\", "/")
                            try_add(subp, f"generated_docs/brain/{rel}", f"brain/{rel}")
        if inc_up:
            up_dir = os.path.join(brain, ".user_uploaded")
            if os.path.isdir(up_dir):
                for fn in sorted(os.listdir(up_dir)):
                    subp = os.path.join(up_dir, fn)
                    if os.path.isfile(subp):
                        try_add(subp, f"generated_docs/user_uploaded/{fn}", f"user_uploaded/{fn}")

    if inc_ws and touched_all:
        used_names = {}
        for raw_p in touched_all:
            if not raw_p.startswith("/") or not os.path.isfile(raw_p):
                continue
            if os.path.realpath(raw_p) in seen_real:
                continue
            bn = os.path.basename(raw_p)
            if bn in used_names:
                used_names[bn] += 1
                stem, ext = os.path.splitext(bn)
                arc = f"generated_docs/workspace_docs/{stem}_{used_names[bn]}{ext}"
            else:
                used_names[bn] = 0
                arc = f"generated_docs/workspace_docs/{bn}"
            try_add(raw_p, arc, raw_p)

    manifest = {
        "ok": True,
        "remote_id": cid,
        "full_mode": full_mode,
        "source_log": os.path.basename(tp),
        "has_transcript": os.path.isfile(tp_compact),
        "has_transcript_full": os.path.isfile(tp_full),
        "min_step_exclusive": min_step,
        "remote_max_step": max_step,
        "delta_turns": delta_turns,
        "full_turns": full_turns,
        "delta_chars": len(delta_md),
        "full_chars": len(full_md),
        "doc_count": len(files),
        "docs": [{"arc": a, "origin": o, "size": s} for _, a, o, s in files],
        "warnings": warnings,
    }

    if dry_run:
        sys.stdout.write(json.dumps(manifest, ensure_ascii=False))
        return

    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        def add_bytes(name, data):
            ti = tarfile.TarInfo(name=name)
            ti.size = len(data)
            ti.mtime = int(dt.datetime.now().timestamp())
            tf.addfile(ti, io.BytesIO(data))
        add_bytes("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8"))
        add_bytes("remote_delta.md", delta_md.encode("utf-8"))
        add_bytes("remote_full_history.md", full_md.encode("utf-8"))
        if os.path.isfile(tp_compact):
            tf.add(tp_compact, arcname="remote_transcript.jsonl")
        if full_mode and os.path.isfile(tp_full):
            tf.add(tp_full, arcname="remote_transcript_full.jsonl")
        for real, arc, _, _ in files:
            tf.add(real, arcname=arc)
    sys.stdout.buffer.write(buf.getvalue())

try:
    main()
except Exception as e:
    sys.stderr.write(str(e))
    raise SystemExit(1)
`;

const REMOTE_NATIVE_PB_HELPERS = String.raw`
def _pb_read_varint(buf, i):
    shift = 0
    val = 0
    n = len(buf)
    while i < n:
        b = buf[i]
        i += 1
        val |= (b & 0x7F) << shift
        if not (b & 0x80):
            return val, i
        shift += 7
    raise ValueError("truncated varint")

def _pb_enc_varint(v):
    out = bytearray()
    while True:
        b = v & 0x7F
        v >>= 7
        if v:
            out.append(b | 0x80)
        else:
            out.append(b)
            return bytes(out)

def _pb_parse(buf):
    fields = []
    i = 0
    n = len(buf)
    while i < n:
        start = i
        tag, i = _pb_read_varint(buf, i)
        fn, wt = tag >> 3, tag & 7
        if wt == 0:
            val, i = _pb_read_varint(buf, i)
            fields.append((fn, wt, val, buf[start:i]))
        elif wt == 1:
            val = buf[i:i+8]
            i += 8
            fields.append((fn, wt, val, buf[start:i]))
        elif wt == 2:
            ln, i = _pb_read_varint(buf, i)
            val = buf[i:i+ln]
            i += ln
            fields.append((fn, wt, val, buf[start:i]))
        elif wt == 5:
            val = buf[i:i+4]
            i += 4
            fields.append((fn, wt, val, buf[start:i]))
        else:
            raise ValueError(f"unsupported wire type {wt}")
    return fields

def _pb_enc_bytes(fn, data):
    return _pb_enc_varint((fn << 3) | 2) + _pb_enc_varint(len(data)) + data

def _pb_build(fields):
    out = bytearray()
    for fn, wt, val, raw in fields:
        if raw is not None:
            out.extend(raw)
        elif wt == 2:
            out.extend(_pb_enc_bytes(fn, val))
        elif wt == 0:
            out.extend(_pb_enc_varint((fn << 3) | 0) + _pb_enc_varint(val))
    return bytes(out)

def _remap_traj_meta(blob, new_proj="outside-of-project", drop_ws=True):
    if not blob:
        return blob
    try:
        fields = _pb_parse(blob)
        has_proj = False
        nxt = []
        for fn, wt, val, raw in fields:
            if drop_ws and fn in (1, 7):
                continue
            if fn == 18 and wt == 2:
                has_proj = True
                nxt.append((18, 2, new_proj.encode("utf-8"), None))
            else:
                nxt.append((fn, wt, val, raw))
        if not has_proj:
            nxt.append((18, 2, new_proj.encode("utf-8"), None))
        return _pb_build(nxt)
    except Exception:
        return blob

def _apply_title_prefix(title, prefix):
    clean_p = str(prefix or "").strip()
    raw_t = str(title or "").strip()
    if not clean_p:
        return raw_t
    import re
    base = re.sub(r"^(?:" + re.escape(clean_p) + r"\s*)+", "", raw_t).strip()
    return f"{clean_p} {base}" if base else clean_p

def _patch_raw_summary_title(blob, new_title):
    if not blob or not new_title:
        return blob
    try:
        tb = str(new_title).encode("utf-8")
        fields = _pb_parse(blob)
        has_f1 = False
        nxt = []
        for fn, wt, val, raw in fields:
            if fn == 1 and wt == 2:
                has_f1 = True
                nxt.append((1, 2, tb, None))
            elif fn == 15 and wt == 2:
                try:
                    sub = _pb_parse(val)
                    has_s1 = False
                    nsub = []
                    for sfn, swt, sval, sraw in sub:
                        if sfn == 1 and swt == 2:
                            has_s1 = True
                            nsub.append((1, 2, tb, None))
                        else:
                            nsub.append((sfn, swt, sval, sraw))
                    if not has_s1:
                        nsub.insert(0, (1, 2, tb, None))
                    nxt.append((15, 2, _pb_build(nsub), None))
                except Exception:
                    nxt.append((fn, wt, val, raw))
            else:
                nxt.append((fn, wt, val, raw))
        if not has_f1:
            nxt.insert(0, (1, 2, tb, None))
        return _pb_build(nxt)
    except Exception:
        return blob

def _patch_annotation_title(text, new_title):
    import re
    esc = str(new_title or "").replace("\\", "\\\\").replace('"', '\\"')
    tok = f'title:"{esc}"'
    src = str(text or "")
    if re.search(r'(?:^|\s)title\s*:\s*"(?:\\.|[^"\\])*"', src):
        return re.sub(r'(^|\s)title\s*:\s*"(?:\\.|[^"\\])*"', lambda m: m.group(1) + tok, src, count=1)
    return f"{tok}  {src.strip()}\n" if src.strip() else f"{tok}\n"

def _remap_raw_summary(blob, new_proj="outside-of-project", drop_ws=True):
    if not blob:
        return blob
    try:
        fields = _pb_parse(blob)
        nxt = []
        for fn, wt, val, raw in fields:
            if drop_ws and fn == 9:
                continue
            if fn == 17 and wt == 2:
                nxt.append((17, 2, _remap_traj_meta(val, new_proj, drop_ws), None))
            else:
                nxt.append((fn, wt, val, raw))
        return _pb_build(nxt)
    except Exception:
        return blob

def _merge_proto_cache(proto_path, cid, raw_summary):
    if not raw_summary:
        return False
    cur = _pb_parse(open(proto_path, "rb").read()) if os.path.isfile(proto_path) and os.path.getsize(proto_path) > 0 else []
    kept = []
    for fn, wt, val, raw in cur:
        if fn == 1 and wt == 2:
            try:
                sub = _pb_parse(val)
                if any(sf == 1 and sw == 2 and sv.decode("utf-8", "replace") == cid for sf, sw, sv, _ in sub):
                    continue
            except Exception:
                pass
        kept.append((fn, wt, val, raw))
    ent = _pb_enc_bytes(1, cid.encode("utf-8")) + _pb_enc_bytes(2, raw_summary)
    kept.append((1, 2, ent, None))
    os.makedirs(os.path.dirname(proto_path), exist_ok=True)
    tmp = f"{proto_path}.agy_tmp_{os.getpid()}"
    with open(tmp, "wb") as f:
        f.write(_pb_build(kept))
    os.replace(tmp, proto_path)
    return True
`;

const REMOTE_PULL_NATIVE_PY = String.raw`
import base64, datetime as dt, json, os, shutil, sqlite3, sys, tarfile, tempfile

BLOCKED_PREFIXES = ("/etc/", "/proc/", "/sys/", "/dev/", "/usr/", "/bin/", "/sbin/", "/lib/", "/boot/")
DOC_TOOLS = {"write_file", "edit_file", "write_to_file", "create_file"}

def unquote_str(val):
    if not isinstance(val, str):
        return ""
    s = val.strip()
    if len(s) >= 2 and s[0] == '"' and s[-1] == '"':
        try:
            dec = json.loads(s)
            if isinstance(dec, str):
                return dec.strip()
        except Exception:
            pass
        return s[1:-1].strip()
    return s

def find_touched_docs(brain_dir):
    paths, seen = [], set()
    for fn in ("transcript_full.jsonl", "transcript.jsonl"):
        tp = os.path.join(brain_dir, ".system_generated", "logs", fn)
        if not os.path.isfile(tp):
            continue
        with open(tp, encoding="utf-8", errors="replace") as f:
            for line in f:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except Exception:
                    continue
                for tc in obj.get("tool_calls") or []:
                    if isinstance(tc, dict) and tc.get("name") in DOC_TOOLS:
                        args = tc.get("args") or {}
                        pv = unquote_str(args.get("Path") or args.get("TargetFile") or "")
                        if pv and pv.startswith("/") and pv not in seen:
                            seen.add(pv)
                            paths.append(pv)
        break
    return paths

def main():
    params = json.loads(base64.b64decode(sys.argv[1]).decode("utf-8")) if len(sys.argv) > 1 else json.loads(sys.stdin.read())
    cid = str(params["remote_id"]).strip()
    if not cid or any(ch in cid for ch in ("/", "\\", "..")):
        raise RuntimeError(f"非法会话 ID: {cid}")
    inc_ws = bool(params.get("include_workspace_docs", True))
    max_mb = max(500, int(params.get("max_file_mb", 500)))
    max_bytes = max_mb * 1024 * 1024
    dry_run = bool(params.get("dry_run", False))

    root = os.path.expanduser("~/.gemini/antigravity")
    db_src = os.path.join(root, "conversations", f"{cid}.db")
    if not os.path.isfile(db_src):
        raise RuntimeError(f"远端未找到会话数据库：{db_src}")
    brain_dir = os.path.join(root, "brain", cid)
    ann_path = os.path.join(root, "annotations", f"{cid}.pbtxt")
    sum_db = os.path.join(root, "conversation_summaries.db")

    summary_row = None
    raw_summary = b""
    if os.path.isfile(sum_db):
        con = sqlite3.connect(f"file:{sum_db}?mode=ro", uri=True, timeout=5)
        try:
            cur = con.execute("SELECT * FROM conversation_summaries WHERE conversation_id = ?", (cid,))
            row = cur.fetchone()
            if row:
                cols = [d[0] for d in cur.description]
                summary_row = {}
                for k, v in zip(cols, row):
                    if k == "raw_summary":
                        if isinstance(v, (bytes, bytearray)):
                            raw_summary = bytes(v)
                    else:
                        summary_row[k] = v
        finally:
            con.close()

    step_count = int((summary_row or {}).get("step_count") or 0)
    try:
        cchk = sqlite3.connect(f"file:{db_src}?mode=ro", uri=True, timeout=5)
        try:
            step_count = int(cchk.execute("SELECT COUNT(*) FROM steps").fetchone()[0])
        finally:
            cchk.close()
    except Exception:
        pass

    brain_files = []
    brain_bytes = 0
    if os.path.isdir(brain_dir):
        for cur_root, _, fnames in os.walk(brain_dir):
            for fn in sorted(fnames):
                fullp = os.path.join(cur_root, fn)
                if not os.path.isfile(fullp) or os.path.islink(fullp):
                    continue
                sz = os.path.getsize(fullp)
                rel = os.path.relpath(fullp, brain_dir).replace("\\", "/")
                brain_files.append((fullp, f"brain/{rel}", sz))
                brain_bytes += sz

    ws_files, warnings, seen_real = [], [], set()
    if inc_ws and os.path.isdir(brain_dir):
        used_names = {}
        for raw_p in find_touched_docs(brain_dir):
            if not os.path.isfile(raw_p):
                continue
            real = os.path.realpath(raw_p)
            if real in seen_real or real.startswith(BLOCKED_PREFIXES):
                continue
            sz = os.path.getsize(real)
            if sz > max_bytes:
                warnings.append(f"跳过大文件（>{max_mb}MB）：{raw_p} ({sz / 1048576:.1f} MB)")
                continue
            seen_real.add(real)
            bn = os.path.basename(raw_p)
            cnt = used_names.get(bn, 0)
            used_names[bn] = cnt + 1
            if cnt == 0:
                arc = f"workspace_docs/{bn}"
            else:
                stem, ext = os.path.splitext(bn)
                arc = f"workspace_docs/{stem}_{cnt}{ext}"
            ws_files.append((real, arc, raw_p, sz))

    manifest = {
        "ok": True,
        "mode": "native",
        "conversation_id": cid,
        "title": str((summary_row or {}).get("title") or cid),
        "step_count": step_count,
        "db_size": os.path.getsize(db_src),
        "brain_file_count": len(brain_files),
        "brain_size": brain_bytes,
        "doc_count": len(ws_files),
        "docs": [{"arc": a, "origin": o, "size": s} for _, a, o, s in ws_files],
        "has_summary": summary_row is not None,
        "has_raw_summary": bool(raw_summary),
        "has_annotation": os.path.isfile(ann_path),
        "warnings": warnings,
    }

    if dry_run:
        sys.stdout.write(json.dumps(manifest, ensure_ascii=False))
        return

    tmp_dir = tempfile.mkdtemp(prefix="agy_nat_pull_")
    try:
        db_snap = os.path.join(tmp_dir, "conversation.db")
        src_con = sqlite3.connect(f"file:{db_src}?mode=ro", uri=True, timeout=5)
        dst_con = sqlite3.connect(db_snap)
        try:
            src_con.backup(dst_con)
        finally:
            dst_con.close()
            src_con.close()
        manifest["db_size"] = os.path.getsize(db_snap)

        mf_path = os.path.join(tmp_dir, "native_manifest.json")
        with open(mf_path, "w", encoding="utf-8") as f:
            json.dump(manifest, f, ensure_ascii=False, indent=2)
        sr_path = os.path.join(tmp_dir, "summary_row.json")
        with open(sr_path, "w", encoding="utf-8") as f:
            json.dump(summary_row or {}, f, ensure_ascii=False, indent=2)
        raw_path = os.path.join(tmp_dir, "summary_raw.bin")
        if raw_summary:
            with open(raw_path, "wb") as f:
                f.write(raw_summary)

        gz_path = os.path.join(tmp_dir, "bundle.tar.gz")
        with tarfile.open(gz_path, mode="w:gz") as tf:
            tf.add(mf_path, arcname="native_manifest.json")
            tf.add(db_snap, arcname="conversation.db")
            tf.add(sr_path, arcname="summary_row.json")
            if raw_summary:
                tf.add(raw_path, arcname="summary_raw.bin")
            if os.path.isfile(ann_path):
                tf.add(ann_path, arcname="annotation.pbtxt")
            for real, arc, _ in brain_files:
                tf.add(real, arcname=arc)
            for real, arc, _, _ in ws_files:
                tf.add(real, arcname=arc)

        with open(gz_path, "rb") as f:
            while True:
                chunk = f.read(65536)
                if not chunk:
                    break
                sys.stdout.buffer.write(chunk)
        sys.stdout.buffer.flush()
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)

try:
    main()
except Exception as e:
    sys.stderr.write(str(e))
    raise SystemExit(1)
`;

const REMOTE_IMPORT_NATIVE_PY =
  "import base64, datetime as dt, glob, json, os, shutil, sqlite3, sys, tarfile, tempfile\n" +
  REMOTE_NATIVE_PB_HELPERS +
  String.raw`
def safe_extract(tf, dest_dir):
    dest_abs = os.path.abspath(dest_dir)
    count = 0
    for member in tf.getmembers():
        if not member.isfile():
            continue
        raw_name = member.name.replace("\\", "/")
        if raw_name.startswith("/") or (len(raw_name) >= 2 and raw_name[1] == ":"):
            continue
        norm = os.path.normpath(raw_name).lstrip("/\\")
        if not norm or norm == "." or norm.startswith(".."):
            continue
        target = os.path.abspath(os.path.join(dest_abs, norm))
        if not target.startswith(dest_abs + os.sep):
            continue
        os.makedirs(os.path.dirname(target), exist_ok=True)
        src = tf.extractfile(member)
        if src is None:
            continue
        with open(target, "wb") as out:
            shutil.copyfileobj(src, out, length=65536)
        count += 1
    return count

def copy_merge(src_dir, dst_dir):
    if not os.path.isdir(src_dir):
        return 0
    os.makedirs(dst_dir, exist_ok=True)
    cnt = 0
    for cur_root, _, fnames in os.walk(src_dir):
        rel_dir = os.path.relpath(cur_root, src_dir)
        out_dir = dst_dir if rel_dir == "." else os.path.join(dst_dir, rel_dir)
        os.makedirs(out_dir, exist_ok=True)
        for fn in fnames:
            shutil.copy2(os.path.join(cur_root, fn), os.path.join(out_dir, fn))
            cnt += 1
    return cnt

def is_ls_alive():
    daemon_dir = os.path.expanduser("~/.gemini/antigravity/daemon")
    for p in glob.glob(os.path.join(daemon_dir, "*.json")):
        try:
            d = json.load(open(p, encoding="utf-8"))
            pid = int(d.get("pid") or 0)
            if pid > 0 and os.path.exists(f"/proc/{pid}"):
                return True
        except Exception:
            pass
    return False

def main():
    tmp_dir = tempfile.mkdtemp(prefix="agy_nat_imp_")
    try:
        gz_path = os.path.join(tmp_dir, "incoming.tar.gz")
        total_in = 0
        with open(gz_path, "wb") as f:
            while True:
                chunk = sys.stdin.buffer.read(65536)
                if not chunk:
                    break
                f.write(chunk)
                total_in += len(chunk)
        if total_in == 0:
            raise RuntimeError("未收到任何 tar.gz 数据")

        ext_dir = os.path.join(tmp_dir, "ext")
        os.makedirs(ext_dir, exist_ok=True)
        with tarfile.open(gz_path, mode="r:gz") as tf:
            extracted = safe_extract(tf, ext_dir)

        mf = json.load(open(os.path.join(ext_dir, "native_manifest.json"), encoding="utf-8"))
        cid = str(mf["conversation_id"]).strip()
        if not cid or any(ch in cid for ch in ("/", "\\", "..")):
            raise RuntimeError(f"非法会话 ID: {cid}")
        id8 = cid[:8]
        ts = dt.datetime.now().strftime("%Y%m%d_%H%M%S")
        root = os.path.expanduser("~/.gemini/antigravity")
        backup_dir = os.path.join(root, "sync_backups", f"{id8}_{ts}")
        os.makedirs(backup_dir, exist_ok=True)

        db_src = os.path.join(ext_dir, "conversation.db")
        if not os.path.isfile(db_src):
            raise RuntimeError("原生数据包缺少 conversation.db")

        sum_row_path = os.path.join(ext_dir, "summary_row.json")
        sum_row = json.load(open(sum_row_path, encoding="utf-8")) if os.path.isfile(sum_row_path) else {}
        raw_sum_path = os.path.join(ext_dir, "summary_raw.bin")
        raw_sum = open(raw_sum_path, "rb").read() if os.path.isfile(raw_sum_path) else b""

        title_prefix = str(mf.get("title_prefix") or "").strip()
        effective_title = _apply_title_prefix(mf.get("title") or sum_row.get("title") or cid, title_prefix) if title_prefix else str(mf.get("title") or sum_row.get("title") or cid)

        sum_db = os.path.join(root, "conversation_summaries.db")
        remapped = False
        effective_raw = raw_sum
        if title_prefix and effective_raw:
            effective_raw = _patch_raw_summary_title(effective_raw, effective_title)
        if os.path.isfile(sum_db):
            b_src = sqlite3.connect(f"file:{sum_db}?mode=ro", uri=True, timeout=5)
            b_dst = sqlite3.connect(os.path.join(backup_dir, "conversation_summaries.db"))
            try:
                b_src.backup(b_dst)
            finally:
                b_dst.close()
                b_src.close()

            con = sqlite3.connect(sum_db, timeout=5)
            try:
                cols = [r[1] for r in con.execute("PRAGMA table_info(conversation_summaries)").fetchall()]
                src_proj = str(sum_row.get("project_id") or "")
                if src_proj and src_proj != "outside-of-project":
                    same_proj = con.execute("SELECT 1 FROM conversation_summaries WHERE project_id=? AND conversation_id!=? LIMIT 1", (src_proj, cid)).fetchone()
                    same_conv = con.execute("SELECT project_id FROM conversation_summaries WHERE conversation_id=? LIMIT 1", (cid,)).fetchone()
                    if not same_proj and (not same_conv or same_conv[0] != src_proj):
                        remapped = True
                row_data = dict(sum_row)
                row_data["conversation_id"] = cid
                if title_prefix:
                    old_t = str(row_data.get("title") or "")
                    row_data["title"] = effective_title
                    if not row_data.get("preview") or row_data.get("preview") == old_t:
                        row_data["preview"] = effective_title
                row_data.setdefault("app_data_dir", "antigravity")
                now_iso = dt.datetime.now(dt.timezone.utc).isoformat().replace("T", " ")
                row_data.setdefault("last_modified_time", now_iso)
                row_data.setdefault("last_user_input_time", row_data["last_modified_time"])
                if remapped:
                    row_data["project_id"] = "outside-of-project"
                    row_data["workspace_uris"] = ""
                    if effective_raw:
                        effective_raw = _remap_raw_summary(effective_raw, "outside-of-project", True)
                if effective_raw and "raw_summary" in cols:
                    row_data["raw_summary"] = effective_raw
                use_cols = [c for c in cols if c in row_data and row_data[c] is not None]
                ph = ",".join("?" for _ in use_cols)
                upd = ",".join(f"{c}=excluded.{c}" for c in use_cols if c != "conversation_id")
                con.execute(
                    f"INSERT INTO conversation_summaries ({','.join(use_cols)}) VALUES ({ph}) "
                    f"ON CONFLICT(conversation_id) DO UPDATE SET {upd}",
                    [row_data[c] for c in use_cols],
                )
                con.commit()
            finally:
                con.close()

        if remapped:
            pcon = sqlite3.connect(db_src, timeout=5)
            try:
                prow = pcon.execute("SELECT data FROM trajectory_metadata_blob WHERE id='main'").fetchone()
                if prow and prow[0]:
                    patched = _remap_traj_meta(bytes(prow[0]), "outside-of-project", True)
                    pcon.execute("UPDATE trajectory_metadata_blob SET data=? WHERE id='main'", (patched,))
                    pcon.commit()
            finally:
                pcon.close()

        proto_path = os.path.join(root, "agyhub_summaries_proto.pb")
        proto_updated = False
        if os.path.isfile(proto_path):
            shutil.copy2(proto_path, os.path.join(backup_dir, "agyhub_summaries_proto.pb"))
        if effective_raw:
            try:
                proto_updated = _merge_proto_cache(proto_path, cid, effective_raw)
            except Exception:
                proto_updated = False

        conv_dir = os.path.join(root, "conversations")
        os.makedirs(conv_dir, exist_ok=True)
        dst_db = os.path.join(conv_dir, f"{cid}.db")
        if os.path.isfile(dst_db):
            try:
                c1 = sqlite3.connect(f"file:{dst_db}?mode=ro", uri=True, timeout=5)
                c2 = sqlite3.connect(os.path.join(backup_dir, f"{cid}.db"))
                try:
                    c1.backup(c2)
                finally:
                    c2.close()
                    c1.close()
            except Exception:
                shutil.copy2(dst_db, os.path.join(backup_dir, f"{cid}.db.raw"))
        for ext in ("-wal", "-shm"):
            side = dst_db + ext
            if os.path.isfile(side):
                shutil.copy2(side, os.path.join(backup_dir, f"{cid}.db{ext}"))
                os.remove(side)
        tmp_db = f"{dst_db}.agy_tmp_{os.getpid()}"
        shutil.copy2(db_src, tmp_db)
        os.replace(tmp_db, dst_db)

        ann_src = os.path.join(ext_dir, "annotation.pbtxt")
        if title_prefix or os.path.isfile(ann_src):
            ann_dir = os.path.join(root, "annotations")
            os.makedirs(ann_dir, exist_ok=True)
            ann_dst = os.path.join(ann_dir, f"{cid}.pbtxt")
            if os.path.isfile(ann_dst):
                shutil.copy2(ann_dst, os.path.join(backup_dir, f"{cid}.pbtxt"))
            if title_prefix:
                orig_ann = open(ann_src, encoding="utf-8", errors="replace").read() if os.path.isfile(ann_src) else ""
                with open(ann_dst, "w", encoding="utf-8") as f:
                    f.write(_patch_annotation_title(orig_ann, effective_title))
            else:
                shutil.copy2(ann_src, ann_dst)

        brain_copied = copy_merge(os.path.join(ext_dir, "brain"), os.path.join(root, "brain", cid))
        ws_dir = os.path.join(root, "imported_sessions", id8, "workspace_docs")
        ws_copied = copy_merge(os.path.join(ext_dir, "workspace_docs"), ws_dir)

        print(json.dumps({
            "ok": True,
            "mode": "native",
            "remote_conversation_id": cid,
            "remote_title": effective_title,
            "title_prefix": title_prefix,
            "step_count": mf.get("step_count", 0),
            "brain_files_copied": brain_copied,
            "workspace_docs_copied": ws_copied,
            "remote_dir": os.path.join(root, "imported_sessions", id8),
            "backup_dir": backup_dir,
            "remapped_project": remapped,
            "proto_updated": proto_updated,
            "ls_alive": is_ls_alive(),
            "extracted_files": extracted,
        }, ensure_ascii=False))
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)

try:
    main()
except Exception as e:
    print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False))
    raise SystemExit(1)
`;

module.exports = {
  REMOTE_PROBE_PY,
  REMOTE_LIST_PY,
  REMOTE_IMPORT_PY,
  REMOTE_PULL_PY,
  REMOTE_PULL_NATIVE_PY,
  REMOTE_IMPORT_NATIVE_PY,
};
