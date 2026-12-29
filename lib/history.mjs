import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { liveSessionAlive } from "./leader.mjs";

function grokHome() {
  return path.join(os.homedir(), ".grok");
}
function sessionRoot() {
  return path.join(grokHome(), "sessions");
}
const searchBlobs = new Map();

function sessionSearchText(sessionId) {
  const file = findUpdatesFile(sessionId);
  if (!file) return "";
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return "";
  }
  let slot = searchBlobs.get(sessionId);
  if (slot && slot.size === st.size && slot.mtime === st.mtimeMs) return slot.text;
  if (!slot || st.size < slot.size) {
    const len = Math.min(st.size, 180000);
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(file, "r");
    try {
      fs.readSync(fd, buf, 0, len, Math.max(0, st.size - len));
    } finally {
      fs.closeSync(fd);
    }
    slot = { size: st.size, mtime: st.mtimeMs, text: buf.toString("utf8") };
    searchBlobs.set(sessionId, slot);
    return slot.text;
  }
  const len = st.size - slot.size;
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(file, "r");
  try {
    fs.readSync(fd, buf, 0, len, slot.size);
  } finally {
    fs.closeSync(fd);
  }
  slot.text += buf.toString("utf8");
  if (slot.text.length > 180000) slot.text = slot.text.slice(-180000);
  slot.size = st.size;
  slot.mtime = st.mtimeMs;
  return slot.text;
}

export function searchSessionText(query) {
  const q = String(query || "").trim().toLowerCase();
  if (q.length < 2) return [];
  const hits = [];
  for (const s of listDiskSessions().slice(0, 40)) {
    const text = sessionSearchText(s.sessionId);
    if (!text) continue;
    const at = text.toLowerCase().lastIndexOf(q);
    if (at < 0) continue;
    let snippet = text.slice(Math.max(0, at - 48), at + q.length + 72);
    snippet = snippet.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();
    if (snippet.length > 140) snippet = snippet.slice(0, 140);
    hits.push({ sessionId: s.sessionId, title: s.title || "Untitled", snippet });
    if (hits.length >= 20) break;
  }
  return hits;
}

export function findUpdatesFile(sessionId) {
  const dir = findSessionDir(sessionId);
  if (!dir) return null;
  const p = path.join(dir, "updates.jsonl");
  return fs.existsSync(p) ? p : null;
}

export function listDiskSessions() {
  const root = sessionRoot();
  const out = [];
  if (!fs.existsSync(root)) return out;
  for (const cwdEnc of fs.readdirSync(root)) {
    const cwdDir = path.join(root, cwdEnc);
    let st;
    try {
      st = fs.statSync(cwdDir);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    let cwd = cwdEnc;
    try {
      cwd = decodeURIComponent(cwdEnc);
    } catch {
      /* keep encoded */
    }
    let ids = [];
    try {
      ids = fs.readdirSync(cwdDir);
    } catch {
      continue;
    }
    for (const id of ids) {
      const dir = path.join(cwdDir, id);
      try {
        if (!fs.statSync(dir).isDirectory()) continue;
      } catch {
        continue;
      }
      if (fs.existsSync(path.join(dir, "STALE.txt"))) continue;
      const summaryFile = path.join(dir, "summary.json");
      const updatesFile = path.join(dir, "updates.jsonl");
      if (!fs.existsSync(summaryFile) && !fs.existsSync(updatesFile)) continue;
      const summary = readJsonFile(summaryFile, {});
      if (String(summary.session_kind || "").toLowerCase() === "subagent") continue;
      const title = String(summary.generated_title || summary.session_summary || "").trim();
      const msgs = Number(summary.num_messages || 0);
      if (!title && msgs < 2) continue;
      const signals = readJsonFile(path.join(dir, "signals.json"), {});
      let mtime = st.mtime;
      try {
        mtime = fs.statSync(fs.existsSync(updatesFile) ? updatesFile : dir).mtime;
      } catch {
        /* keep */
      }
      const resident = !!liveSessionAlive(id);
      const ageMs = Date.now() - new Date(mtime).getTime();
      const working = Number.isFinite(ageMs) && ageMs >= 0 && ageMs < 12000;
      const row = {
        sessionId: id,
        title: title || "Untitled",
        cwd: summary.info?.cwd || cwd,
        updatedAt: summary.updated_at || summary.last_active_at || mtime.toISOString(),
        activity: working ? "working" : resident ? "live" : "idle",
        resident,
        modelId: summary.current_model_id || signals.primaryModelId || null,
        effort: summary.reasoning_effort || "",
        planMode: String(readJsonFile(path.join(dir, "plan_mode.json"), {}).state || "").toLowerCase() === "active" ? "plan" : "",
        reasoningEffort: summary.reasoning_effort || null,
        lastTurnSummary: summary.last_turn_summary || summary.session_summary || "",
        lastTurnSummaryPromptId: summary.last_turn_summary_prompt_id || "",
        lastCaption: fs.existsSync(updatesFile) ? latestAgentCaption(updatesFile) : "",
        subagents: readSubagents(id),
        origin: "disk",
      };
      applyLiveRow(row, dir);
      out.push(row);
    }
  }
  out.sort((a, b) => String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  return out;
}

const subSlots = new Map();

function applySubLine(map, line) {
  if (!line.includes("subagent_")) return;
  let row;
  try {
    row = JSON.parse(line);
  } catch {
    return;
  }
  const u = row.params?.update || row.update || row;
  const id = u.child_session_id || u.subagent_id;
  if (!id) return;
  if (u.sessionUpdate === "subagent_spawned") {
    map.set(id, String(u.description || "Subagent").slice(0, 80));
  } else if (u.sessionUpdate === "subagent_finished") {
    map.delete(id);
  }
}

function summarizeSubs(map) {
  const names = [...map.values()].slice(0, 3);
  return { running: map.size, names };
}

function readSubagents(sessionId) {
  const file = findUpdatesFile(sessionId);
  if (!file) return { running: 0, names: [] };
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return { running: 0, names: [] };
  }
  let slot = subSlots.get(sessionId);
  if (!slot) {
    slot = { map: new Map(), pos: null, leftover: "" };
    subSlots.set(sessionId, slot);
  }
  if (slot.pos != null && slot.size === st.size && slot.mtime === st.mtimeMs) {
    return summarizeSubs(slot.map);
  }
  if (slot.pos == null) {
    const idleMs = Date.now() - st.mtimeMs;
    slot.map = new Map();
    slot.leftover = "";
    slot.pos = idleMs > 60 * 60 * 1000 ? st.size : 0;
  }
  if (st.size < slot.pos) {
    slot.map = new Map();
    slot.pos = 0;
    slot.leftover = "";
  }
  const len = st.size - slot.pos;
  if (len > 0) {
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(file, "r");
    try {
      fs.readSync(fd, buf, 0, len, slot.pos);
    } finally {
      fs.closeSync(fd);
    }
    slot.pos = st.size;
    const parts = ((slot.leftover || "") + buf.toString("utf8")).split("\n");
    slot.leftover = parts.pop() || "";
    for (const line of parts) applySubLine(slot.map, line);
  }
  slot.size = st.size;
  slot.mtime = st.mtimeMs;
  return summarizeSubs(slot.map);
}

export function findSessionDir(sessionId) {
  const root = sessionRoot();
  if (!fs.existsSync(root) || !sessionId) return null;
  for (const cwdEnc of fs.readdirSync(root)) {
    const dir = path.join(root, cwdEnc, sessionId);
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) return dir;
  }
  return null;
}

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function normalizeTodo(t) {
  if (!t) return null;
  if (typeof t === "string") return { content: t, status: "pending" };
  const content = t.content || t.title || t.text || t.id || "";
  if (!content) return null;
  return { content, status: t.status || "pending", priority: t.priority || "" };
}

export function todosFromPlan(plan) {
  if (!plan) return [];
  if (Array.isArray(plan.todos)) return plan.todos.map(normalizeTodo).filter(Boolean);
  if (plan.todos && typeof plan.todos === "object") {
    return Object.values(plan.todos).map(normalizeTodo).filter(Boolean);
  }
  if (Array.isArray(plan.entries)) return plan.entries.map(normalizeTodo).filter(Boolean);
  return [];
}

function estimateTokens(text) {
  const n = String(text || "").length;
  if (!n) return 0;
  return Math.max(1, Math.round(n / 4));
}

function readText(file) {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

let uiChromeCache = null;
let uiChromeAt = 0;
function readUiChrome() {
  if (uiChromeCache && Date.now() - uiChromeAt < 8000) return uiChromeCache;
  let mode = "auto";
  let dashboard = true;
  try {
    const text = fs.readFileSync(path.join(grokHome(), "config.toml"), "utf8");
    const ui = text.match(/\[ui\][^\[]*/);
    const block = ui ? ui[0] : "";
    const modeMatch = block.match(/permission_mode\s*=\s*"([^"]+)"/);
    if (modeMatch) mode = modeMatch[1];
    const dash = block.match(/dashboard\.enabled\s*=\s*(true|false)/i)
      || text.match(/\[dashboard\][^\[]*enabled\s*=\s*(true|false)/i);
    if (dash && String(dash[1]).toLowerCase() === "false") dashboard = false;
  } catch {
    /* keep the TUI defaults */
  }
  if (mode === "bypassPermissions") mode = "always-approve";
  if (mode === "default") mode = "auto";
  uiChromeCache = { mode, dashboard };
  uiChromeAt = Date.now();
  return uiChromeCache;
}

function shortCwd(dir) {
  const home = os.homedir().replace(/\\/g, "/");
  const norm = String(dir || "").replace(/\\/g, "/");
  if (!norm) return "";
  const low = norm.toLowerCase();
  const homeLow = home.toLowerCase();
  if (low === homeLow) return "~";
  if (low.startsWith(homeLow + "/")) return "~" + norm.slice(home.length);
  return norm;
}

function agentHostDir(sessionId) {
  return path.join(grokHome(), "agent-host", "sessions", sessionId);
}

function readLiveFiles(sessionId) {
  const dir = agentHostDir(sessionId);
  const metaPath = path.join(dir, "meta.json");
  if (!fs.existsSync(metaPath)) return null;
  let mtime = 0;
  try { mtime = fs.statSync(metaPath).mtimeMs; } catch { /* keep */ }
  const meta = readJsonFile(metaPath, {});
  const modelId = readText(path.join(dir, "grok-session-model")).trim();
  const effortLines = readText(path.join(dir, "grok-session-effort"))
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  const effortRaw = effortLines.length ? effortLines[effortLines.length - 1] : "";
  const effort = /^grok-/i.test(effortRaw) ? "" : effortRaw;
  const sandbox = readText(path.join(dir, "grok-sandbox-profile")).trim();
  const cwd = Array.isArray(meta.workspacePaths) && meta.workspacePaths[0]
    ? String(meta.workspacePaths[0])
    : "";
  return {
    mtime,
    title: String(meta.title || ""),
    cwd,
    modelId,
    effort,
    sandbox,
  };
}

function planModeFresh(sessionDir, liveMtime) {
  const file = path.join(sessionDir, "plan_mode.json");
  let st;
  try { st = fs.statSync(file); } catch { return ""; }
  if (liveMtime && st.mtimeMs + 2000 < liveMtime) return "";
  const pm = readJsonFile(file, {});
  return String(pm.state || "").toLowerCase() === "active" ? "plan" : "";
}

function readVarint(buf, i) {
  let n = 0;
  let shift = 0;
  while (i < buf.length && shift < 35) {
    const b = buf[i++];
    n += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) return [n, i];
    shift += 7;
  }
  return null;
}

const CONTEXT_LABELS = [
  "System prompt",
  "Tool definitions",
  "Rules",
  "Skills",
  "MCP & dynamic tools",
  "Subagent definitions",
  "Summarized conversation",
  "Conversation",
];

function categoryTokens(buf, label) {
  const key = Buffer.concat([Buffer.from([0x12, Buffer.byteLength(label)]), Buffer.from(label)]);
  const j = buf.lastIndexOf(key);
  if (j < 0) return 0;
  let i = j + key.length;
  for (let guard = 0; guard < 4 && i < buf.length; guard++) {
    const tag = readVarint(buf, i);
    if (!tag) return 0;
    const fn = tag[0] >> 3;
    const wire = tag[0] & 7;
    if (wire !== 0 || fn > 16) return 0;
    const val = readVarint(buf, tag[1]);
    if (!val) return 0;
    i = val[1];
    if (fn === 3) return val[0];
  }
  return 0;
}

function windowTokensNear(buf, at) {
  const start = Math.max(0, at - 32);
  const rel = buf.lastIndexOf(0x10, at);
  if (rel < start) return 0;
  const val = readVarint(buf, rel + 1);
  if (!val) return 0;
  const n = val[0];
  if (n >= 8000 && n <= 2_000_000) return n;
  return 0;
}

function readLiveContext(sessionId) {
  const dbPath = path.join(agentHostDir(sessionId), "session.sqlite");
  if (!fs.existsSync(dbPath)) return null;
  let db;
  try {
    const meta = readJsonFile(path.join(agentHostDir(sessionId), "meta.json"), {});
    const blobId = String(meta.latestRootBlobIdHex || "");
    if (!/^[0-9a-f]{16,}$/i.test(blobId)) return null;
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 200 });
    const row = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get("agentKv:blob:" + blobId);
    const raw = row && (row.value ?? row[0]);
    if (!raw) return null;
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
    let used = 0;
    let found = 0;
    for (const label of CONTEXT_LABELS) {
      const n = categoryTokens(buf, label);
      if (n > 0) {
        used += n;
        found += 1;
      }
    }
    const anchor = buf.lastIndexOf(Buffer.from("System prompt"));
    const windowTokens = anchor > 0 ? windowTokensNear(buf, anchor) : 0;
    if (found < 4 || used <= 0 || windowTokens <= 0) return null;
    if (used > windowTokens * 1.05) return null;
    return { tokensUsed: used, windowTokens };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export function liveSessionUpdatedAt(sessionId, fallback) {
  const dir = agentHostDir(sessionId);
  let best = Date.parse(String(fallback || "")) || 0;
  try {
    const liveAt = Date.parse(fs.readFileSync(path.join(dir, "grok-last-active-at"), "utf8").trim());
    if (liveAt > best) best = liveAt;
  } catch { /* no live stamp */ }
  const meta = readJsonFile(path.join(dir, "meta.json"), {});
  const metaAt = Number(meta.updatedAtMs) || 0;
  if (metaAt > best) best = metaAt;
  if (!best) {
    try { best = fs.statSync(path.join(dir, "meta.json")).mtimeMs; } catch { /* no live meta */ }
  }
  return best ? new Date(best).toISOString() : (fallback || null);
}

function applyLiveRow(row, sessionDir) {
  const ui = readUiChrome();
  const live = readLiveFiles(row.sessionId);
  const plan = planModeFresh(sessionDir, live?.mtime || 0);
  row.permissionMode = plan || ui.mode || "";
  row.dashboard = ui.dashboard;
  row.updatedAt = liveSessionUpdatedAt(row.sessionId, row.updatedAt);
  if (!live) return;
  row.live = true;
  if (live.title) row.title = live.title;
  if (live.cwd) row.cwd = live.cwd;
  if (live.modelId) row.modelId = live.modelId;
  if (live.effort) {
    row.effort = live.effort;
    row.reasoningEffort = live.effort;
  }
  if (plan) row.planMode = "plan";
  else row.planMode = "";
}

function contextSplit(dir, used, win) {
  const system = estimateTokens(readText(path.join(dir, "system_prompt.txt")));
  const tools = estimateTokens(readText(path.join(dir, "tool_definitions.json")));
  const free = win > used ? win - used : 0;
  const known = system + tools;
  if (!(used > 0) || !(win > 0) || known <= 0 || known >= used) {
    return { system: null, tools: null, messages: null, free, estimated: false };
  }
  return {
    system,
    tools,
    messages: used - known,
    free,
    estimated: true,
  };
}

export function buildMeta(sessionId) {
  const dir = findSessionDir(sessionId);
  if (!dir) return { ok: false, error: "session not found" };
  const summary = readJsonFile(path.join(dir, "summary.json"), {});
  const signals = readJsonFile(path.join(dir, "signals.json"), {});
  const plan = readJsonFile(path.join(dir, "plan.json"), {});
  const used = Number(signals.contextTokensUsed || 0);
  const win = Number(signals.contextWindowTokens || 0);
  const percent =
    signals.contextWindowUsage != null
      ? Number(signals.contextWindowUsage)
      : win
        ? Math.round((used / win) * 100)
        : null;
  const live = readLiveFiles(sessionId);
  const ui = readUiChrome();
  const livePlan = planModeFresh(dir, live?.mtime || 0);
  const liveCtx = live ? readLiveContext(sessionId) : null;
  const cwd = live?.cwd || summary.info?.cwd || "";
  const tokensUsed = liveCtx?.tokensUsed || used;
  const windowTokens = liveCtx?.windowTokens || win;
  const livePercent = liveCtx
    ? Math.round((liveCtx.tokensUsed / liveCtx.windowTokens) * 100)
    : percent;
  return {
    ok: true,
    sessionId,
    title: live?.title || summary.generated_title || summary.session_summary || "",
    cwd,
    cwdShort: shortCwd(cwd),
    sandbox: live?.sandbox || summary.sandbox_profile || "",
    modelId: live?.modelId || summary.current_model_id || signals.primaryModelId || null,
    effort: live?.effort || summary.reasoning_effort || "",
    permissionMode: livePlan || ui.mode || "",
    dashboard: ui.dashboard,
    live: !!live,
    usage: {
      percent: livePercent,
      tokensUsed,
      windowTokens,
      turns: signals.turnCount || 0,
      tools: signals.toolCallCount || 0,
      userTurns: signals.userMessageCount || 0,
      compactions: signals.compactionCount || 0,
      errors: signals.errorCount || 0,
      durationSec: signals.sessionDurationSeconds || 0,
      models: signals.modelsUsed || [],
      toolsUsed: Array.isArray(signals.toolsUsed) ? signals.toolsUsed.slice(0, 16) : [],
      context: liveCtx
        ? { system: null, tools: null, messages: null, free: Math.max(0, windowTokens - tokensUsed), estimated: false }
        : contextSplit(dir, used, win),
    },
    plan: readPlanState(sessionId),
    todos: todosFromPlan(plan),
  };
}

export function readPlanState(sessionId) {
  const dir = findSessionDir(sessionId);
  if (!dir) return { state: "Inactive", awaiting: false, hasPlan: false };
  const pm = readJsonFile(path.join(dir, "plan_mode.json"), {});
  let hasPlan = false;
  try {
    const file = path.join(dir, "plan.md");
    hasPlan = fs.existsSync(file) && fs.statSync(file).size > 0;
  } catch {
    hasPlan = false;
  }
  return {
    state: String(pm.state || "Inactive"),
    awaiting: !!pm.awaiting_plan_approval,
    hasPlan,
  };
}

export function readPlanMarkdown(sessionId) {
  const dir = findSessionDir(sessionId);
  if (!dir) return { ok: false, error: "session not found" };
  const file = path.join(dir, "plan.md");
  let markdown = "";
  try {
    if (fs.existsSync(file)) markdown = fs.readFileSync(file, "utf8");
  } catch (err) {
    return { ok: false, error: err.message };
  }
  const trimmed = String(markdown || "").trim();
  return { ok: true, sessionId, file, empty: !trimmed, markdown: trimmed };
}

export function renameSession(sessionId, title, { auto = false } = {}) {
  const dir = findSessionDir(sessionId);
  if (!dir) return { ok: false, error: "session not found" };
  const file = path.join(dir, "summary.json");
  const summary = readJsonFile(file, {});
  if (auto) {
    summary.title_is_manual = false;
    fs.writeFileSync(file, JSON.stringify(summary, null, 2), "utf8");
    return { ok: true, auto: true, title: summary.generated_title || summary.session_summary || "" };
  }
  const t = String(title || "").trim();
  if (!t) return { ok: false, error: "title required" };
  summary.generated_title = t;
  summary.session_summary = t;
  summary.title_is_manual = true;
  fs.writeFileSync(file, JSON.stringify(summary, null, 2), "utf8");
  return { ok: true, title: t };
}

export function deleteSessionDir(sessionId) {
  const dir = findSessionDir(sessionId);
  if (!dir) return { ok: false, error: "session not found" };
  fs.rmSync(dir, { recursive: true, force: true });
  return { ok: true, sessionId };
}

export function imagesOf(content, out, seen) {
  if (!content || out.length >= 4) return;
  if (typeof content === "string") {
    const s = content.trim();
    if ((s.startsWith("{") || s.startsWith("[")) && s.length < 2000000) {
      try { imagesOf(JSON.parse(s), out, seen); } catch { /* not json */ }
    }
    return;
  }
  if (typeof content !== "object") return;
  if (!seen) seen = new Set();
  if (seen.has(content)) return;
  seen.add(content);
  if (Array.isArray(content)) {
    content.forEach((part) => imagesOf(part, out, seen));
    return;
  }
  const type = String(content.type || "");
  const mime = content.mimeType || content.mime || content.source?.media_type || "image/jpeg";
  const data = content.data || content.base64 || content.source?.data || "";
  if ((type === "image" || type === "image_url" || content.source?.type === "base64") && data) {
    const raw = String(data).replace(/^data:[^,]*,/, "");
    if (raw.length > 80 && raw.length < 1500000) out.push(`data:${mime};base64,${raw}`);
  }
  const url = content.image_url?.url || (type === "image_url" ? content.url : "") || "";
  if (typeof url === "string" && (url.startsWith("data:image/") || url.startsWith("https://")) && !out.includes(url)) {
    out.push(url);
  }
  if (content.content) imagesOf(content.content, out, seen);
  if (content.parts) imagesOf(content.parts, out, seen);
}
function textOf(content) {
  if (!content) return "";
  if (typeof content === "string") return content;
  if (content.text) return content.text;
  if (Array.isArray(content)) return content.map(textOf).join("");
  return "";
}

const captionSlots = new Map();

function cleanCaption(text) {
  return String(text || "").replace(/\s+/g, " ").trim().slice(0, 500);
}

function captionFromUpdateText(raw) {
  let current = "";
  let last = "";
  let inAgent = false;
  for (const line of String(raw || "").split("\n")) {
    const u = parseUpdateLine(line);
    if (!u) continue;
    if (u.sessionUpdate === "agent_message_chunk") {
      const t = textOf(u.content);
      if (inAgent) current += t;
      else {
        current = t;
        inAgent = true;
      }
    } else if (inAgent) {
      const cleaned = cleanCaption(current);
      if (cleaned) last = cleaned;
      current = "";
      inAgent = false;
    }
  }
  if (inAgent) {
    const cleaned = cleanCaption(current);
    if (cleaned) last = cleaned;
  }
  return last;
}

function readUpdateSlice(fd, start, size) {
  const len = size - start;
  if (len <= 0) return "";
  const buf = Buffer.alloc(len);
  fs.readSync(fd, buf, 0, len, start);
  let raw = buf.toString("utf8");
  if (start > 0) {
    const cut = raw.indexOf("\n");
    raw = cut >= 0 ? raw.slice(cut + 1) : "";
  }
  return raw;
}

// Tail only. Reading a whole updates.jsonl stalls the gateway.
function scanLatestCaption(file, size) {
  if (size <= 0) return "";
  const fd = fs.openSync(file, "r");
  try {
    for (const win of [256 * 1024, 1024 * 1024]) {
      const start = Math.max(0, size - win);
      const text = captionFromUpdateText(readUpdateSlice(fd, start, size));
      if (text) return text;
      if (start === 0) break;
    }
    return "";
  } finally {
    fs.closeSync(fd);
  }
}

function latestAgentCaption(file) {
  let st;
  try {
    st = fs.statSync(file);
  } catch {
    return "";
  }
  const hit = captionSlots.get(file);
  if (hit && hit.size === st.size && hit.mtime === st.mtimeMs) return hit.text;
  let text = "";
  try {
    text = scanLatestCaption(file, st.size);
  } catch {
    text = "";
  }
  const next = text || hit?.text || "";
  captionSlots.set(file, { size: st.size, mtime: st.mtimeMs, text: next });
  if (captionSlots.size > 80) captionSlots.delete(captionSlots.keys().next().value);
  return next;
}

const REMOTE_PREFIX_RE = /^\[Grok Remote(?:\s+Web(?:\s*[·•]\s*([^\]]*?))?)?\]\s*/i;

export function remoteOrigin(text) {
  const raw = String(text || "");
  const m = raw.match(REMOTE_PREFIX_RE);
  if (!m) return { source: "pc", clientName: "" };
  if (/^\[Grok Remote\s+Web/i.test(raw)) {
    return { source: "web", clientName: String(m[1] || "").trim() };
  }
  return { source: "app", clientName: "" };
}

export function isRemotePrompt(text) {
  return remoteOrigin(text).source !== "pc";
}

export function stripRemotePrefix(text) {
  return String(text || "").replace(REMOTE_PREFIX_RE, "");
}

function descOf(content) {
  if (!content) return "";
  if (typeof content === "string") {
    try { return descOf(JSON.parse(content)); } catch { return ""; }
  }
  if (Array.isArray(content)) return content.map(descOf).filter(Boolean).join(" ").slice(0, 160);
  if (typeof content === "object") {
    if (content.text && content.type === "text") return String(content.text).slice(0, 160);
    if (content.content) return descOf(content.content);
  }
  return "";
}

function parseDiffContent(content) {
  let data = content;
  if (typeof data === "string") {
    try { data = JSON.parse(data); } catch { return null; }
  }
  const parts = Array.isArray(data) ? data : data ? [data] : [];
  const diffs = [];
  for (const part of parts) {
    if (!part || part.type !== "diff") continue;
    const details = part._meta?.details || [];
    const hunks = (details.length ? details : [{ old_string: part.oldText, new_string: part.newText }]).map((d) => ({
      oldLine: Number(d.old_line) || 0,
      newLine: Number(d.new_line) || 0,
      before: String(d.context_before || "").split("\n").filter((l) => l !== "").slice(-2),
      old: String(d.old_string || ""),
      neu: String(d.new_string || ""),
      after: String(d.context_after || "").split("\n").filter((l) => l !== "").slice(0, 2),
    }));
    diffs.push({ path: String(part.path || ""), hunks });
  }
  return diffs.length ? diffs : null;
}

function toolDetail(u) {
  const input = u?.rawInput || u?.raw_input || {};
  const cmd = String(input.command || input.cmd || "").trim();
  if (cmd) return cmd.slice(0, 1200);
  const lines = [];
  const file = String(input.path || input.file_path || input.target_file || "").trim();
  if (file) lines.push(file);
  for (const k of ["url", "script", "query", "pattern", "expression", "function", "text", "prompt", "selector"]) {
    if (input[k] == null || input[k] === "") continue;
    const s = typeof input[k] === "string" ? input[k] : JSON.stringify(input[k]);
    if (s) lines.push(k + ": " + s.replace(/\s+/g, " ").slice(0, 400));
  }
  if (!lines.length) {
    for (const [k, v] of Object.entries(input)) {
      if (k === "description" || v == null || v === "") continue;
      const s = typeof v === "string" ? v : JSON.stringify(v);
      if (!s) continue;
      lines.push(k + ": " + s.replace(/\s+/g, " ").slice(0, 240));
      if (lines.length >= 8) break;
    }
  }
  return lines.join("\n").slice(0, 1500);
}

function tsOf(u) {
  return Number(u?._meta?.agentTimestampMs || 0) || null;
}

function stampWorked(items, endTs) {
  let turnStart = null;
  let lastAgent = null;
  let lastTs = null;
  for (const it of items) {
    if (it.kind === "user") {
      if (lastAgent && turnStart && lastTs) {
        lastAgent.workedMs = Math.max(0, lastTs - turnStart);
      }
      turnStart = null;
      lastAgent = null;
      lastTs = it.at || lastTs;
      continue;
    }
    const ts = it.startedAt || it.at || it.endedAt || null;
    if ((it.kind === "think" || it.kind === "tool" || it.kind === "agent") && !turnStart) {
      turnStart = ts || lastTs;
    }
    if (it.kind === "agent") lastAgent = it;
    if (ts) lastTs = ts;
  }
  const end = endTs || lastTs;
  if (lastAgent && turnStart && end) {
    lastAgent.workedMs = Math.max(0, end - turnStart);
  }
}

function closeThink(items, ts) {
  const last = items[items.length - 1];
  if (!last || last.kind !== "think") return;
  last.live = false;
  if (last.startedAt && ts && ts >= last.startedAt) {
    last.durationMs = ts - last.startedAt;
  }
}

function collectPrompts(items) {
  const list = [];
  for (const it of items) {
    if (it.kind !== "user") continue;
    const text = stripRemotePrefix(it.text).trim();
    if (!text) continue;
    list.push({ text, source: it.source || "pc", clientName: it.clientName || "" });
  }
  const out = [];
  const seen = new Set();
  for (let i = list.length - 1; i >= 0; i--) {
    if (seen.has(list[i].text)) continue;
    seen.add(list[i].text);
    out.push(list[i]);
  }
  return out;
}

export function promptHistoryFile(sessionId) {
  const dir = findSessionDir(sessionId);
  if (!dir) return null;
  return path.join(path.dirname(dir), "prompt_history.jsonl");
}

export function historyContainsPrompt(sessionId, text) {
  const needle = String(text || "").replace(/\s+/g, " ").trim().slice(0, 80);
  if (!needle) return false;
  const dir = findSessionDir(sessionId);
  const files = [];
  if (dir) {
    files.push(path.join(dir, "prompt_history.jsonl"));
    files.push(path.join(dir, "chat_history.jsonl"));
    files.push(path.join(path.dirname(dir), "prompt_history.jsonl"));
  }
  const extra = promptHistoryFile(sessionId);
  if (extra) files.push(extra);
  const seen = new Set();
  for (const file of files) {
    if (!file || seen.has(file)) continue;
    seen.add(file);
    try {
      if (fs.existsSync(file) && fs.readFileSync(file, "utf8").includes(needle)) return true;
    } catch {
      /* ignore */
    }
  }
  return false;
}

export function appendPromptHistory(sessionId, prompt) {
  const text = String(prompt || "").trim();
  if (!text || text === "[Grok Remote]" || /^\[Grok Remote Web(?:\s*[·•]\s*[^\]]*)?\]$/i.test(text)) return { ok: false, error: "empty" };
  const file = promptHistoryFile(sessionId);
  if (!file) return { ok: false, error: "session not found" };
  const row = {
    timestamp: new Date().toISOString(),
    session_id: sessionId,
    prompt: text,
    is_bash: false,
  };
  fs.appendFileSync(file, JSON.stringify(row) + "\n", "utf8");
  return { ok: true };
}

export function readPromptHistory(sessionId, { limit = 80 } = {}) {
  const file = promptHistoryFile(sessionId);
  const out = [];
  const seen = new Set();
  if (!file || !fs.existsSync(file)) return out;
  let raw = "";
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return out;
  }
  const lines = raw.split(/\n/);
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const rowSid = String(o.session_id || o.sessionId || "");
    if (rowSid !== sessionId) continue;
    const prompt = String(o.prompt || "").trim();
    if (!prompt) continue;
    const text = stripRemotePrefix(prompt).trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    const origin = remoteOrigin(prompt);
    out.push({
      text,
      source: origin.source,
      clientName: origin.clientName,
      at: o.timestamp || null,
      sessionId: o.session_id || sessionId,
    });
  }
  return out;
}

export function listRewindPoints(sessionId) {
  const dir = findSessionDir(sessionId);
  if (!dir) return { ok: false, error: "session not found", points: [] };
  const file = path.join(dir, "rewind_points.jsonl");
  const byIndex = new Map();
  if (fs.existsSync(file)) {
    const raw = fs.readFileSync(file, "utf8");
    const re = /\{"prompt_index":(\d+),"created_at":"([^"]+)"/g;
    let m;
    while ((m = re.exec(raw))) {
      const promptIndex = Number(m[1]);
      byIndex.set(promptIndex, { promptIndex, at: m[2] });
    }
  }
  const hist = buildHistory(sessionId, { maxAgeMs: HISTORY_WEEK_MS });
  const users = (hist.items || []).filter((i) => i.kind === "user");
  const previewFor = (idx) => {
    const hit =
      users.find((u) => Number(u.promptIndex) === idx) ||
      users[idx] ||
      users[idx - 1] ||
      null;
    const t = stripRemotePrefix(hit?.text || "").replace(/\s+/g, " ").trim();
    return t ? t.slice(0, 140) : "Turn " + idx;
  };
  const points = [...byIndex.values()]
    .sort((a, b) => b.promptIndex - a.promptIndex)
    .map((p) => ({ ...p, preview: previewFor(p.promptIndex) }));
  return { ok: true, sessionId, points };
}

function mergePromptLists(primary, secondary, limit = 80) {
  const seen = new Set();
  const out = [];
  for (const p of [...(primary || []), ...(secondary || [])]) {
    const text = stripRemotePrefix(p?.text || "").trim();
    if (!text) continue;
    if (seen.has(text)) {
      if (p.source === "app" || p.source === "web") {
        const existing = out.find((x) => x.text === text);
        if (existing) {
          existing.source = p.source;
          if (p.clientName) existing.clientName = p.clientName;
        }
      }
      continue;
    }
    seen.add(text);
    out.push({
      text,
      source: p.source === "web" ? "web" : p.source === "app" ? "app" : "pc",
      clientName: p.source === "web" ? (p.clientName || "") : "",
    });
    if (out.length >= limit) break;
  }
  return out;
}

const HISTORY_WEEK_MS = 7 * 24 * 60 * 60 * 1000;

function nextLineStart(fd, offset, size) {
  if (offset <= 0) return 0;
  let pos = offset;
  const cap = Math.min(size, offset + 8 * 1024 * 1024);
  while (pos < cap) {
    const n = Math.min(256 * 1024, cap - pos);
    const buf = Buffer.alloc(n);
    fs.readSync(fd, buf, 0, n, pos);
    const i = buf.indexOf(0x0a);
    if (i >= 0) return pos + i + 1;
    pos += n;
  }
  return offset;
}

function timestampNear(fd, offset, size) {
  const lineAt = offset <= 0 ? 0 : nextLineStart(fd, offset, size);
  if (lineAt >= size) return null;
  const n = Math.min(160, size - lineAt);
  const buf = Buffer.alloc(n);
  fs.readSync(fd, buf, 0, n, lineAt);
  const m = buf.toString("utf8").match(/"timestamp":(\d+)/);
  if (!m) return null;
  const v = Number(m[1]);
  if (!Number.isFinite(v) || v <= 0) return null;
  return v > 1e12 ? Math.floor(v / 1000) : v;
}

function readUpdatesSince(file, cutoffMs) {
  const size = fs.statSync(file).size;
  const cutoffSec = Math.floor(cutoffMs / 1000);
  if (size < 1500000) return { text: fs.readFileSync(file, "utf8"), trimmed: false };
  const fd = fs.openSync(file, "r");
  try {
    const first = timestampNear(fd, 0, size);
    if (first != null && first >= cutoffSec) {
      return { text: fs.readFileSync(file, "utf8"), trimmed: false };
    }
    let lo = 0;
    let hi = size;
    while (hi - lo > 128 * 1024) {
      const mid = Math.floor((lo + hi) / 2);
      const ts = timestampNear(fd, mid, size);
      if (ts == null || ts < cutoffSec) lo = mid;
      else hi = mid;
    }
    let start = nextLineStart(fd, lo, size);
    if (start >= size) start = lo;
    const len = size - start;
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, start);
    let text = buf.toString("utf8");
    if (start > 0 && !text.startsWith("{")) {
      const cut = text.indexOf("\n");
      text = cut >= 0 ? text.slice(cut + 1) : "";
    }
    return { text, trimmed: start > 0 };
  } finally {
    fs.closeSync(fd);
  }
}

export function parseUpdateLine(line) {
  if (!line || !String(line).trim()) return null;
  let o;
  try {
    o = JSON.parse(line);
  } catch {
    return null;
  }
  const params = o.params || {};
  const u = params.update || o.update;
  if (!u || typeof u !== "object") return null;
  const meta = { ...(params._meta || {}), ...(u._meta || {}) };
  if (Object.keys(meta).length) u._meta = meta;
  if (params.sessionId && !u.sessionId) u.sessionId = params.sessionId;
  return u;
}

const hostHistCache = new Map();

function asBuf(raw) {
  if (!raw) return null;
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw);
  return Buffer.from(raw);
}

function rootChildIds(buf) {
  const ids = [];
  let i = 0;
  while (i + 34 <= buf.length && buf[i] === 0x0a && buf[i + 1] === 0x20) {
    ids.push(buf.subarray(i + 2, i + 34).toString("hex"));
    i += 34;
  }
  return ids;
}

function protoFields(buf) {
  const out = [];
  let i = 0;
  let guard = 0;
  while (buf && i < buf.length && guard++ < 8000) {
    const key = readVarint(buf, i);
    if (!key) break;
    i = key[1];
    const field = key[0] >> 3;
    const wire = key[0] & 7;
    if (wire === 0) {
      const v = readVarint(buf, i);
      if (!v) break;
      i = v[1];
      out.push({ field, n: v[0] });
    } else if (wire === 1) {
      if (i + 8 > buf.length) break;
      i += 8;
    } else if (wire === 5) {
      if (i + 4 > buf.length) break;
      i += 4;
    } else if (wire === 2) {
      const len = readVarint(buf, i);
      if (!len) break;
      i = len[1];
      if (i + len[0] > buf.length) break;
      out.push({ field, bytes: buf.subarray(i, i + len[0]) });
      i += len[0];
    } else break;
  }
  return out;
}

function walkProtoHashes(buf, depth, out) {
  for (const f of protoFields(buf)) {
    if (f.bytes && f.bytes.length === 32) out.push(f.bytes.toString("hex"));
    else if (f.bytes && depth < 4 && f.bytes.length > 34) walkProtoHashes(f.bytes, depth + 1, out);
  }
}

function blobBuf(stmt, id) {
  const row = stmt.get("agentKv:blob:" + id);
  return asBuf(row && (row.value ?? row[0]));
}

function thoughtBlobText(buf) {
  if (!buf || buf.length < 4 || buf[0] !== 0x1a) return "";
  const f3 = protoFields(buf).find((f) => f.field === 3 && f.bytes);
  if (!f3) return "";
  const t = protoFields(f3.bytes).find((f) => f.field === 1 && f.bytes);
  if (!t) return "";
  const text = t.bytes.toString("utf8").trim();
  return text.length >= 2 ? text.slice(0, 12000) : "";
}

function sayBlobText(buf) {
  if (!buf || buf.length < 4 || buf[0] !== 0x0a) return "";
  const f1 = protoFields(buf).find((f) => f.field === 1 && f.bytes);
  if (!f1 || !f1.bytes.length || f1.bytes[0] !== 0x0a) return "";
  const inner = protoFields(f1.bytes).find((f) => f.field === 1 && f.bytes);
  return inner ? inner.bytes.toString("utf8").trim() : "";
}

function userBlobText(buf) {
  if (!buf || buf.length < 3 || buf[0] !== 0x0a) return "";
  const f1 = protoFields(buf).find((f) => f.field === 1 && f.bytes);
  if (!f1 || !f1.bytes.length || f1.bytes[0] === 0x0a) return "";
  const text = f1.bytes.toString("utf8").trim();
  return /[A-Za-z0-9]/.test(text) ? text : "";
}

function normText(s) {
  return String(s || "")
    .replace(/[\u2018\u2019\u201A\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201E]/g, "\"")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function sameText(a, b) {
  const x = normText(a);
  const y = normText(b);
  if (!x || !y) return false;
  if (x === y) return true;
  if (x.length < 16 || y.length < 16) return false;
  return x.startsWith(y) || y.startsWith(x);
}

function turnThoughtIndexes(stmt, root) {
  const best = new Map();
  for (const f of protoFields(root)) {
    if (f.field !== 8 || !f.bytes || f.bytes.length !== 32) continue;
    const buf = blobBuf(stmt, f.bytes.toString("hex"));
    if (!buf || buf[0] !== 0x0a) continue;
    const hashes = [];
    walkProtoHashes(buf, 0, hashes);
    if (hashes.length < 2) continue;
    const events = [];
    let user = "";
    let thinks = 0;
    for (const id of hashes) {
      const child = blobBuf(stmt, id);
      if (!child) continue;
      const said = userBlobText(child);
      const thought = thoughtBlobText(child);
      const reply = sayBlobText(child);
      if (said && !user) {
        user = said;
        events.push({ kind: "user", text: said });
      } else if (thought) {
        thinks += 1;
        events.push({ kind: "think", text: thought });
      } else if (reply) {
        events.push({ kind: "say", text: reply });
      }
    }
    if (!user || !thinks) continue;
    const key = normText(user);
    const prev = best.get(key);
    if (!prev || hashes.length > prev.hashes) best.set(key, { user, events, hashes: hashes.length });
  }
  return [...best.values()];
}

function insertTurnThoughts(items, indexes) {
  if (!indexes.length) return items;
  const out = [];
  let i = 0;
  while (i < items.length) {
    const item = items[i];
    if (item.kind !== "user") {
      out.push(item);
      i += 1;
      continue;
    }
    out.push(item);
    const turn = [];
    i += 1;
    while (i < items.length && items[i].kind !== "user") {
      turn.push(items[i]);
      i += 1;
    }
    const ix = indexes.find((row) => sameText(row.user, item.text) || sameText(stripRemotePrefix(row.user), item.text));
    if (!ix) {
      out.push(...turn);
      continue;
    }
    const used = new Set();
    let pending = [];
    let cursor = 0;
    const flushThoughts = () => {
      for (const text of pending) out.push({ kind: "think", text, live: false, startedAt: item.at || 0 });
      pending = [];
    };
    for (const ev of ix.events) {
      if (ev.kind === "think") {
        pending.push(ev.text);
        continue;
      }
      if (ev.kind !== "say") continue;
      let found = -1;
      for (let t = cursor; t < turn.length; t++) {
        if (turn[t].kind === "agent" && !used.has(t) && sameText(turn[t].text, ev.text)) {
          found = t;
          break;
        }
      }
      if (found < 0) continue;
      while (cursor < found) out.push(turn[cursor++]);
      flushThoughts();
      used.add(found);
      out.push(turn[cursor++]);
    }
    while (cursor < turn.length) out.push(turn[cursor++]);
    flushThoughts();
  }
  return out;
}

function withLiveThought(items, live) {
  const out = (items || []).map((it) => (it.kind === "think" ? { ...it, live: false } : it));
  if (!live?.active || (live.phase !== "thinking" && live.phase !== "waiting")) return out;
  for (let i = out.length - 1; i >= 0; i--) {
    if (out[i].kind === "user" || out[i].kind === "agent") break;
    if (out[i].kind === "think") {
      out[i].live = true;
      break;
    }
  }
  return out;
}

function visibleUserText(text) {
  const raw = String(text || "");
  const all = [...raw.matchAll(/<user_query>([\s\S]*?)<\/user_query>/gi)];
  if (all.length) return all[all.length - 1][1].trim();
  if (/<user_info>|<conversation_summary>/i.test(raw)) return "";
  return raw.trim();
}

function stampMs(text) {
  const m = String(text || "").match(/<timestamp>([^<]+)<\/timestamp>/i);
  if (!m) return 0;
  const s = m[1].trim().replace(/^[A-Za-z]+,\s*/, "").replace(/\s*\(UTC([+-]\d+)\)\s*$/, " GMT$1");
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : 0;
}

function contentText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const p of content) {
    if (typeof p === "string") out += p;
    else if (p && typeof p === "object" && typeof p.text === "string" && p.type !== "reasoning") out += p.text;
  }
  return out;
}

function toolArgDetail(args) {
  if (!args || typeof args !== "object") return "";
  const bits = [];
  for (const key of ["path", "command", "pattern", "query", "name"]) {
    if (args[key]) bits.push(String(args[key]));
  }
  return bits.join(" · ").slice(0, 240);
}

function pushAssistant(content, items, at, doneIds) {
  const parts = Array.isArray(content)
    ? content
    : (typeof content === "string" ? [{ type: "text", text: content }] : []);
  let text = "";
  const flush = () => {
    const t = text.trim();
    text = "";
    if (!t) return;
    items.push({ kind: "agent", text: t, at: at || 0 });
  };
  for (const p of parts) {
    if (!p || typeof p !== "object") continue;
    if (p.type === "reasoning") {
      const thought = String(p.text || "").trim();
      if (thought) {
        flush();
        items.push({ kind: "think", text: thought, live: false, startedAt: at || 0 });
      }
      continue;
    }
    if (p.type === "text") {
      text += p.text || "";
      continue;
    }
    if (p.type === "tool-call" || p.type === "tool_use") {
      flush();
      const name = String(p.toolName || p.name || "tool").slice(0, 80);
      const id = String(p.toolCallId || p.id || `${name}-${items.length}`);
      const args = p.args || p.input || {};
      const detail = toolArgDetail(args);
      const blurb = String(args.description || args.prompt || "").slice(0, 160);
      const background = !!(args && (args.block_until_ms === 0 || args.blockUntilMs === 0 || args.background === true));
      const done = !doneIds || doneIds.has(id);
      if (background && /shell|bash|terminal/i.test(name)) {
        items.push({
          kind: "task",
          phase: done ? "done" : "started",
          id,
          text: blurb || detail || "command",
          command: String(args.command || detail || ""),
          at: at || 0,
        });
        continue;
      }
      items.push({
        kind: "tool",
        id,
        title: name,
        toolKind: /^execute$/i.test(name) ? "workflow" : name,
        status: done ? "completed" : "in_progress",
        detail,
        blurb,
        workflow: /^execute$/i.test(name),
        startedAt: at || 0,
      });
    }
  }
  flush();
}

function fileMtime(file) {
  try { return fs.statSync(file).mtimeMs; } catch { return 0; }
}

function hostTurnLive(sessionId, items) {
  const dir = agentHostDir(sessionId);
  const started = fileMtime(path.join(dir, "grok-started-run"));
  const summary = fileMtime(path.join(dir, "grok-last-turn-summary"));
  const wal = Math.max(
    fileMtime(path.join(dir, "session.sqlite-wal")),
    fileMtime(path.join(dir, "meta.json")),
    fileMtime(path.join(dir, "session.sqlite")),
  );
  const open = (items || []).filter((it) => it.kind === "tool" && it.status === "in_progress");
  const recent = wal > 0 && Date.now() - wal < 10 * 60 * 1000;
  const active = started > summary && (recent || open.length > 0) && !!liveSessionAlive(sessionId);
  if (!active) return null;
  const lastOpen = open[open.length - 1];
  let label = "Thinking...";
  let phase = "thinking";
  if (lastOpen) {
    label = String(lastOpen.blurb || lastOpen.detail || lastOpen.title || "Working").slice(0, 80);
    phase = "tool";
  } else {
    const lastUser = [...(items || [])].reverse().findIndex((it) => it.kind === "user");
    const after = lastUser < 0 ? items || [] : (items || []).slice((items || []).length - lastUser);
    const sawStep = after.some((it) => it.kind === "tool" || it.kind === "agent" || it.kind === "think" || it.kind === "task");
    if (!sawStep) {
      label = "Waiting for response...";
      phase = "waiting";
    }
  }
  return {
    active: true,
    phase,
    label,
    startedAt: started || Date.now(),
    updatedAt: wal || Date.now(),
  };
}

// Live Grok 2.x transcript: ordered children of the current root blob.
// Tool-result bodies stay on the PC. Cached until that root id changes.
function readHostHistory(sessionId) {
  const dir = agentHostDir(sessionId);
  const dbPath = path.join(dir, "session.sqlite");
  if (!fs.existsSync(dbPath)) return null;
  const meta = readJsonFile(path.join(dir, "meta.json"), {});
  const blobId = String(meta.latestRootBlobIdHex || "");
  if (!/^[0-9a-f]{16,}$/i.test(blobId)) return null;
  const stamp = Math.max(
    fileMtime(path.join(dir, "session.sqlite-wal")),
    fileMtime(path.join(dir, "meta.json")),
    fileMtime(dbPath),
  );
  const hit = hostHistCache.get(sessionId);
  if (hit && hit.blobId === blobId && hit.stamp === stamp && Array.isArray(hit.items) && hit.items.length) return hit.items;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 200 });
    const rootRow = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get("agentKv:blob:" + blobId);
    const root = asBuf(rootRow && (rootRow.value ?? rootRow[0]));
    if (!root) return hit?.items || null;
    const ids = rootChildIds(root);
    if (!ids.length) return hit?.items || null;
    const stmt = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?");
    const parsed = [];
    const doneIds = new Set();
    for (const id of ids) {
      const row = stmt.get("agentKv:blob:" + id);
      const buf = asBuf(row && (row.value ?? row[0]));
      if (!buf || buf.length < 12 || buf[0] !== 0x7b || buf.length > 8_000_000) continue;
      let o;
      try { o = JSON.parse(buf.toString("utf8")); } catch { continue; }
      parsed.push(o);
      if (o.role === "tool") {
        const part = Array.isArray(o.content) ? o.content[0] : null;
        const rid = String(o.id || part?.toolCallId || "");
        if (rid) doneIds.add(rid);
      }
    }
    const items = [];
    let carried = 0;
    for (const o of parsed) {
      if (o.role === "user") {
        const raw = contentText(o.content);
        const text = visibleUserText(raw);
        const at = stampMs(raw) || carried;
        if (at) carried = at;
        if (!text) continue;
        const origin = remoteOrigin(text);
        const unsent = !!(o.unsent || o.providerOptions?.cursor?.unsent || /\bunsent\b/i.test(String(o.providerOptions?.cursor?.mark || "")));
        items.push({ kind: "user", text: stripRemotePrefix(text), source: origin.source, clientName: origin.clientName, unsent, at: at || 0 });
      } else if (o.role === "assistant") {
        pushAssistant(o.content, items, carried, doneIds);
      }
    }
    if (!items.length) return hit?.items || null;
    const merged = insertTurnThoughts(items, turnThoughtIndexes(stmt, root));
    stampWorked(merged, null);
    hostHistCache.set(sessionId, { blobId, stamp, items: merged });
    while (hostHistCache.size > 24) {
      const first = hostHistCache.keys().next().value;
      hostHistCache.delete(first);
    }
    return merged;
  } catch {
    return hit?.items || null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

export function buildHistory(sessionId, opts = {}) {
  const hostItems = readHostHistory(sessionId);
  if (hostItems && hostItems.length) {
    const disk = findSessionDir(sessionId);
    const plan = disk ? readJsonFile(path.join(disk, "plan.json"), {}) : {};
    const prompts = mergePromptLists(readPromptHistory(sessionId), collectPrompts(hostItems));
    const live = hostTurnLive(sessionId, hostItems);
    const items = withLiveThought(hostItems, live);
    return {
      ok: true,
      sessionId,
      file: "agent-host",
      items,
      trimmed: false,
      prompts,
      todos: todosFromPlan(plan),
      live,
      counts: {
        user: items.filter((i) => i.kind === "user").length,
        agent: items.filter((i) => i.kind === "agent").length,
        tool: items.filter((i) => i.kind === "tool").length,
        think: items.filter((i) => i.kind === "think").length,
      },
    };
  }
  const file = findUpdatesFile(sessionId);
  if (!file) return { ok: false, error: "session not found", items: [] };
  const items = [];
  const tools = new Map();
  const taskStartedAt = new Map();
  let lastTodos = [];
  const maxAgeMs = Number(opts.maxAgeMs) || 0;
  const slice = maxAgeMs > 0 ? readUpdatesSince(file, Date.now() - maxAgeMs) : { text: fs.readFileSync(file, "utf8"), trimmed: false };
  const raw = slice.text;
  const trimmed = !!slice.trimmed;
  for (const line of raw.split(/\n/)) {
    const u = parseUpdateLine(line);
    if (!u) continue;
    const kind = u.sessionUpdate;
    const ts = tsOf(u);
    if (kind === "user_message_chunk") {
      closeThink(items, ts);
      const raw = textOf(u.content);
      const origin = remoteOrigin(raw);
      const source = origin.source;
      const t = stripRemotePrefix(raw);
      const images = [];
      imagesOf(u.content, images);
      const last = items[items.length - 1];
      if (last && last.kind === "user") {
        last.text += t;
        if (images.length) last.images = (last.images || []).concat(images).slice(0, 4);
        if (ts) last.at = ts;
        if (u._meta?.promptIndex != null) last.promptIndex = u._meta.promptIndex;
      } else items.push({ kind: "user", text: t, source, clientName: origin.clientName, at: ts, promptIndex: u._meta?.promptIndex, images });
    } else if (kind === "agent_message_chunk") {
      closeThink(items, ts);
      const t = textOf(u.content);
      const last = items[items.length - 1];
      if (last && last.kind === "agent") {
        last.text += t;
        if (ts) last.at = ts;
      } else items.push({ kind: "agent", text: t, at: ts });
    } else if (kind === "agent_thought_chunk") {
      const t = textOf(u.content);
      const last = items[items.length - 1];
      if (last && last.kind === "think") {
        last.text += t;
        if (ts) last.endedAt = ts;
      } else {
        items.push({ kind: "think", text: t, startedAt: ts, endedAt: ts, live: false });
      }
    } else if (kind === "tool_call") {
      closeThink(items, ts);
      const id = u.toolCallId;
      const card = {
        kind: "tool",
        id,
        title: u.title || u.kind || id,
        toolKind: u.kind || u._meta?.["x.ai/tool"]?.kind || u._meta?.["x.ai/tool"]?.name || "",
        status: u.status || "running",
        detail: toolDetail(u),
        blurb: String((u.rawInput || {}).description || "").trim(),
        offset: Number((u.rawInput || {}).offset) || 0,
        limit: Number((u.rawInput || {}).limit) || 0,
        pattern: String((u.rawInput || {}).pattern || ""),
        toolName: String((u.rawInput || {}).tool_name || ""),
        startedAt: ts || 0,
      };
      tools.set(id, card);
      items.push(card);
    } else if (kind === "tool_call_update") {
      const card = tools.get(u.toolCallId);
      if (card) {
        if (u.status) card.status = u.status;
        if (u.title) card.title = u.title;
        const diff = parseDiffContent(u.content);
        if (diff) card.diff = diff;
        if (ts) card.endedAt = ts;
        const blurb = descOf(u.content);
        if (blurb && !card.blurb) card.blurb = blurb;
        const images = [];
        imagesOf(u.content, images);
        if (images.length) card.images = [...new Set([...(card.images || []), ...images])].slice(0, 4);
      }
    } else if (kind === "task_backgrounded" || kind === "task_completed") {
      const snap = u.task_snapshot || {};
      const id = u.tool_call_id || snap.task_id || u.task_id || "";
      const text = String(u.description || snap.description || "").trim() || "command";
      const card = id && tools.get(id);
      if (card) card.hidden = true;
      const command = String(u.command || snap.command || card?.detail || "").trim();
      if (kind === "task_backgrounded") {
        taskStartedAt.set(id, ts || 0);
        items.push({ kind: "task", phase: "started", id, text, command, at: ts || 0 });
      } else {
        const started = id ? taskStartedAt.get(id) || 0 : 0;
        const ended = ts || 0;
        items.push({
          kind: "task",
          phase: "done",
          id,
          text,
          command,
          at: ended,
          durationMs: started && ended >= started ? ended - started : 0,
          exitCode: snap.exit_code,
        });
      }
    } else if (kind === "auto_compact_started") {
      const pct = Number(u.percentage) || 0;
      items.push({
        kind: "compact",
        text: pct ? "Context " + pct + "% full. Compacting..." : (u.reason || "Compacting..."),
        startedAt: ts || 0,
        live: true,
      });
    } else if (kind === "auto_compact_completed") {
      for (let i = items.length - 1; i >= 0; i--) {
        if (items[i].kind === "compact" && items[i].live) {
          items[i].live = false;
          items[i].elapsedMs = Number(u.elapsed_ms) || 0;
          if (ts) items[i].endedAt = ts;
          break;
        }
      }
    } else if (kind === "plan") {
      closeThink(items, ts);
      lastTodos = (u.entries || [])
        .map((e) => ({
          content: e.content || e.title || "",
          status: e.status || "pending",
          priority: e.priority || "",
        }))
        .filter((e) => e.content);
      if (lastTodos.length) items.push({ kind: "plan", text: lastTodos.map((e) => e.content).join("\n") });
    }
  }
  closeThink(items, null);
  stampWorked(items, null);
  let visible = items.filter((it) => !it.hidden);
  if (maxAgeMs > 0) {
    const cutoff = Date.now() - maxAgeMs;
    let start = 0;
    while (start < visible.length) {
      const it = visible[start];
      const t = Number(it.at || it.startedAt || it.endedAt) || 0;
      if (t && t < cutoff) start++;
      else break;
    }
    if (start > 0) visible = visible.slice(start);
  }
  const prompts = mergePromptLists(readPromptHistory(sessionId), collectPrompts(items));
  return {
    ok: true,
    sessionId,
    file,
    items: visible,
    trimmed,
    prompts,
    todos: lastTodos,
    counts: {
      user: visible.filter((i) => i.kind === "user").length,
      agent: visible.filter((i) => i.kind === "agent").length,
      tool: visible.filter((i) => i.kind === "tool").length,
      think: visible.filter((i) => i.kind === "think").length,
    },
  };
}
