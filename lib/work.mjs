import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { findSessionDir } from "./history.mjs";
import { pidAlive } from "./leader.mjs";

function grokHome() {
  return process.env.GROK_HOME || path.join(os.homedir(), ".grok");
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function leasePid(sessionId) {
  const file = path.join(grokHome(), "agent-host", "session-leases", String(sessionId) + ".lock");
  try {
    const pid = Number(String(fs.readFileSync(file, "utf8").split(/\r?\n/)[0] || "").trim());
    return Number.isFinite(pid) && pid > 0 ? pid : 0;
  } catch {
    return 0;
  }
}

function childRunning(childId, meta) {
  const status = String(meta?.status || "").toLowerCase();
  if (/complete|fail|error|cancel|done/.test(status)) return false;
  const pid = leasePid(childId);
  if (pid && pidAlive(pid)) return true;
  if (meta?.completed_at) return false;
  if (/run|start|progress|active/.test(status)) return true;
  return false;
}

function readSubagentRows(sessionId) {
  const rows = [];
  const seen = new Set();
  const dir = findSessionDir(sessionId);
  const subRoot = dir ? path.join(dir, "subagents") : "";
  if (subRoot && fs.existsSync(subRoot)) {
    for (const name of fs.readdirSync(subRoot)) {
      const meta = readJson(path.join(subRoot, name, "meta.json"), null);
      if (!meta) continue;
      const id = String(meta.child_session_id || meta.subagent_id || name);
      seen.add(id);
      rows.push({
        id,
        title: String(meta.description || meta.subagent_type || "Subagent").slice(0, 80),
        status: String(meta.status || ""),
        running: childRunning(id, meta),
      });
    }
  }
  const dbPath = path.join(grokHome(), "agent-host", "data.sqlite");
  if (fs.existsSync(dbPath)) {
    let db;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true, timeout: 200 });
      const prefix = "agentHostDaemon:subagentChild:" + sessionId + ":";
      const found = db.prepare("SELECT key, value FROM ItemTable WHERE key LIKE ?").all(prefix + "%");
      for (const row of found) {
        const childId = String(row.value || "").replace(/^"|"$/g, "");
        if (!childId || seen.has(childId)) continue;
        seen.add(childId);
        const hostMeta = readJson(path.join(grokHome(), "agent-host", "sessions", childId, "meta.json"), {});
        const diskMeta = dir ? readJson(path.join(dir, "subagents", childId, "meta.json"), {}) : {};
        const meta = { ...hostMeta, ...diskMeta };
        rows.push({
          id: childId,
          title: String(meta.description || hostMeta.title || "Subagent").slice(0, 80),
          status: String(meta.status || ""),
          running: childRunning(childId, meta),
        });
      }
    } catch {
      /* host map is optional */
    } finally {
      try { db?.close(); } catch { /* ignore */ }
    }
  }
  return rows;
}

function readWorktree(sessionId) {
  const file = path.join(grokHome(), "worktrees.db");
  if (!fs.existsSync(file)) return null;
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true, timeout: 200 });
    const row = db.prepare(
      "SELECT path, repo_name, status, kind FROM worktrees WHERE session_id = ? ORDER BY last_accessed_at DESC LIMIT 1"
    ).get(sessionId);
    if (!row || !row.path) return null;
    return {
      path: String(row.path),
      label: String(row.repo_name || path.basename(String(row.path)) || "Worktree"),
      status: String(row.status || ""),
    };
  } catch {
    return null;
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

function readGoal(sessionId) {
  const dir = findSessionDir(sessionId);
  if (!dir) return null;
  const file = path.join(dir, "goal", "state.json");
  if (!fs.existsSync(file)) return null;
  const raw = readJson(file, null);
  if (!raw || typeof raw !== "object") return null;
  const status = String(raw.status || raw.state || "").trim();
  const objective = String(raw.objective || raw.goal || raw.title || raw.progress || "").trim();
  if (!status && !objective) return null;
  return {
    status: status || "active",
    objective: objective.slice(0, 240),
    tokensUsed: Number(raw.tokensUsed || raw.tokens_used || 0) || 0,
  };
}

function readLoops(sessionId) {
  const dir = findSessionDir(sessionId);
  if (!dir) return [];
  const loops = new Map();
  const file = path.join(dir, "updates.jsonl");
  if (fs.existsSync(file)) {
    let text = "";
    try {
      const st = fs.statSync(file);
      const len = Math.min(st.size, 400000);
      const buf = Buffer.alloc(len);
      const fd = fs.openSync(file, "r");
      try { fs.readSync(fd, buf, 0, len, Math.max(0, st.size - len)); }
      finally { fs.closeSync(fd); }
      text = buf.toString("utf8");
    } catch {
      text = "";
    }
    for (const line of text.split(/\n/)) {
      if (!/schedul|loop/i.test(line)) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      const u = row.params?.update || row.update || row;
      const kind = String(u.sessionUpdate || u.type || "");
      const id = String(u.id || u.task_id || u.taskId || "");
      if (!id) continue;
      if (/deleted|cancel/i.test(kind)) loops.delete(id);
      else if (/schedul|loop/i.test(kind) || u.nextFireAt || u.next_fire_at) {
        loops.set(id, {
          id,
          prompt: String(u.prompt || u.description || "").slice(0, 160),
          interval: String(u.interval || u.human || u.humanSchedule || ""),
          nextFireAt: u.nextFireAt || u.next_fire_at || "",
        });
      }
    }
  }
  for (const name of ["scheduler.json", "scheduled_tasks.json", "loops.json"]) {
    const snap = readJson(path.join(dir, name), null);
    const list = Array.isArray(snap) ? snap : Array.isArray(snap?.tasks) ? snap.tasks : [];
    for (const task of list) {
      const id = String(task.id || task.taskId || "");
      if (!id) continue;
      loops.set(id, {
        id,
        prompt: String(task.prompt || "").slice(0, 160),
        interval: String(task.interval || task.human || ""),
        nextFireAt: task.nextFireAt || task.next_fire_at || "",
      });
    }
  }
  return [...loops.values()];
}

function argText(args) {
  if (!args || typeof args !== "object") return "";
  return String(args.description || args.prompt || args.command || args.name || args.path || "").slice(0, 160);
}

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

function readHostWork(sessionId) {
  const tasks = [];
  const workflows = [];
  const dir = path.join(grokHome(), "agent-host", "sessions", sessionId);
  const dbPath = path.join(dir, "session.sqlite");
  if (!fs.existsSync(dbPath)) return { tasks, workflows };
  const meta = readJson(path.join(dir, "meta.json"), {});
  const blobId = String(meta.latestRootBlobIdHex || "");
  if (!/^[0-9a-f]{16,}$/i.test(blobId)) return { tasks, workflows };
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 200 });
    const rootRow = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?").get("agentKv:blob:" + blobId);
    const root = asBuf(rootRow && (rootRow.value ?? rootRow[0]));
    if (!root) return { tasks, workflows };
    const ids = rootChildIds(root);
    if (!ids.length) return { tasks, workflows };
    const stmt = db.prepare("SELECT value FROM cursorDiskKV WHERE key = ?");
    const done = new Set();
    const open = [];
    for (const id of ids) {
      const row = stmt.get("agentKv:blob:" + id);
      const buf = asBuf(row && (row.value ?? row[0]));
      if (!buf || buf.length < 12 || buf[0] !== 0x7b || buf.length > 8_000_000) continue;
      let o;
      try { o = JSON.parse(buf.toString("utf8")); } catch { continue; }
      if (o.role === "tool") {
        const part = Array.isArray(o.content) ? o.content[0] : null;
        const rid = String(o.id || part?.toolCallId || "");
        if (rid) done.add(rid);
        continue;
      }
      if (o.role !== "assistant" || !Array.isArray(o.content)) continue;
      for (const part of o.content) {
        if (!part || (part.type !== "tool-call" && part.type !== "tool_use")) continue;
        open.push({
          id: String(part.toolCallId || part.id || ""),
          name: String(part.toolName || part.name || ""),
          args: part.args || part.input || {},
        });
      }
    }
    for (const call of open) {
      if (call.id && done.has(call.id)) continue;
      if (/^execute$/i.test(call.name)) {
        workflows.push({
          id: call.id,
          title: argText(call.args) || "Workflow",
        });
      }
      const bg = call.args && (call.args.block_until_ms === 0 || call.args.blockUntilMs === 0 || call.args.background === true);
      if (bg && /shell|bash|terminal/i.test(call.name)) {
        tasks.push({
          id: call.id,
          title: argText(call.args) || "Background command",
        });
      }
    }
  } catch {
    /* live transcript is optional */
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  return { tasks: tasks.slice(-6), workflows: workflows.slice(-6) };
}

const workCache = new Map();

export function readSessionWork(sessionId) {
  const hit = workCache.get(sessionId);
  if (hit && Date.now() - hit.at < 2000) return hit.work;
  const subagents = readSubagentRows(sessionId);
  const running = subagents.filter((row) => row.running);
  const host = readHostWork(sessionId);
  const work = {
    ok: true,
    sessionId,
    subagents: running,
    subagentCount: running.length,
    tasks: host.tasks,
    workflows: host.workflows,
    loops: readLoops(sessionId),
    goal: readGoal(sessionId),
    worktree: readWorktree(sessionId),
  };
  workCache.set(sessionId, { at: Date.now(), work });
  while (workCache.size > 40) workCache.delete(workCache.keys().next().value);
  return work;
}

export function permissionGrantFiles(sessionId) {
  const dir = findSessionDir(sessionId);
  if (!dir) return [];
  const cwdDir = path.dirname(dir);
  const root = path.join(grokHome(), "sessions");
  const resolved = path.resolve(cwdDir);
  if (!resolved.toLowerCase().startsWith(path.resolve(root).toLowerCase())) return [];
  let names = [];
  try { names = fs.readdirSync(cwdDir); } catch { return []; }
  return names
    .filter((name) => /^permission.*\.toml$/i.test(name))
    .map((name) => path.join(cwdDir, name));
}

export function revokePermissionGrants(sessionId) {
  const files = permissionGrantFiles(sessionId);
  const removed = [];
  for (const file of files) {
    try {
      fs.unlinkSync(file);
      removed.push(path.basename(file));
    } catch {
      /* leave a file we cannot remove */
    }
  }
  return { ok: true, removed, hadGrants: files.length > 0 };
}

export function copyForkAttachments(fromId, toId) {
  if (!fromId || !toId || fromId === toId) return 0;
  let copied = 0;
  for (const folder of ["grok-prompt-attachments", "images"]) {
    const src = path.join(grokHome(), "agent-host", "sessions", fromId, folder);
    const dst = path.join(grokHome(), "agent-host", "sessions", toId, folder);
    if (!fs.existsSync(src)) continue;
    fs.mkdirSync(dst, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      const from = path.join(src, name);
      const to = path.join(dst, name);
      try {
        if (!fs.statSync(from).isFile() || fs.existsSync(to)) continue;
        fs.copyFileSync(from, to);
        copied++;
      } catch {
        /* skip a file that vanished */
      }
    }
  }
  return copied;
}
