// Agent turns: compose and mask the prompt, dispatch it, then fold server events into message parts.
import { api, maskText } from "./api.js";
import { S, emit, newDraft, saveThread, threadById, toast, uid, engineReady, ENGINES } from "./state.js";

// Part revisions tell the chat view which nodes to rebuild.
const revs = new WeakMap();
export const rev = (part) => revs.get(part) || 0;
export const touch = (part) => revs.set(part, rev(part) + 1);

export class SendBlocked extends Error {}

const SKILL_REF = /(?:^|\s)\/([a-z0-9][a-z0-9_-]*)/g;
const fence = (a) => `\n\n[${a.name}]\n\`\`\`\n${a.text}\n\`\`\``;

async function mask(text) {
  let res;
  try {
    res = await maskText(text, S.settings.redact_words || []);
  } catch (e) {
    throw new SendBlocked(`Not sent. Masking failed: ${e.message}`);
  }
  if (res.leaks.length) throw new SendBlocked(`Not sent. Masking left something behind: ${res.leaks[0]}.`);
  return res;
}

// Skills named with /id are sent in full, because not every engine can read the workspace files.
async function compose(text, attachments, masking) {
  const ids = new Set([...text.matchAll(SKILL_REF)].map((m) => m[1]));
  const skills = S.skills.filter((s) => ids.has(s.id)).map((s) => `\n\n<skill id="${s.id}">\n${s.markdown.trim()}\n</skill>`).join("");
  const open = text + skills + attachments.filter((a) => !a.masked).map(fence).join("");
  const closed = attachments.filter((a) => a.masked).map(fence).join("");
  if (!masking) return { sent: open + closed, masked: false, count: 0 };
  const res = await mask(open);
  return { sent: res.text + closed, masked: true, count: res.count };
}

// Text the current engine has not already seen is masked again before it leaves.
async function historyFor(thread, harness, masking) {
  const rows = thread.messages.map((m) => m.role === "user"
    ? { who: "User", text: m.sent || m.text, seen: m.masked }
    : { who: "Assistant", text: m.parts.filter((p) => p.type === "text").map((p) => p.text).join("\n\n"), seen: m.harness === harness });
  const raw = rows.filter((r) => masking && !r.seen && r.text);
  if (raw.length) {
    const sep = "\n\u241e\n";
    const clean = (await mask(raw.map((r) => r.text).join(sep))).text.split(sep);
    if (clean.length !== raw.length) throw new SendBlocked("Not sent. Earlier messages could not be masked.");
    raw.forEach((r, i) => { r.text = clean[i]; });
  }
  return rows.filter((r) => r.text).map((r) => `${r.who}: ${r.text}`).join("\n\n").slice(-16000);
}

const titleFrom = (text, attachments) => {
  const line = text.trim().split("\n")[0].replace(/(^|\s)\/([a-z0-9_-]+)/g, (all, sp, id) => sp + (S.skills.find((s) => s.id === id)?.name || all.trim())).trim();
  const t = line || attachments[0]?.name || "New chat";
  return t.length > 60 ? `${t.slice(0, 59).trimEnd()}…` : t;
};

export async function send(text, attachments = []) {
  const thread = S.thread;
  const harness = thread.harness;
  if (S.run) throw new SendBlocked("Another reply is still running.");
  if (!engineReady(harness)) throw new SendBlocked(harness === "custom" ? "Set a command for the custom agent in Settings first." : `${ENGINES[harness].name} is not installed on this machine.`);
  const masking = S.mask;
  const prompt = await compose(text, attachments, masking);
  const transcript = await historyFor(thread, harness, masking);
  if (S.run) throw new SendBlocked("Another reply is still running.");

  if (thread.draft) {
    delete thread.draft;
    thread.title = titleFrom(text, attachments);
    S.threads.unshift(thread);
    if (S.thread === thread) history.replaceState(null, "", `#${thread.id}`);
  }
  const user = { id: uid("m"), role: "user", text, attachments, at: Date.now(), masked: prompt.masked, count: prompt.count };
  if (prompt.sent !== text) user.sent = prompt.sent;
  const msg = { id: uid("m"), role: "assistant", harness, persona: thread.persona, at: Date.now(), parts: [] };
  thread.messages.push(user, msg);
  S.run = { threadId: thread.id, harness, startedAt: Date.now(), msg, note: "" };
  saveThread(thread, true);
  emit("thread", "threads", "run", "settings");

  const direct = harness === "direct";
  try {
    await api.chat({
      session_id: thread.id,
      harness,
      persona: thread.persona,
      message: prompt.sent,
      history: transcript,
      mask_locally: false, // already masked above; a second pass would remap every IP again
      redact_words: S.settings.redact_words || [],
      model: direct ? S.settings.direct_model : (harness === "omp" || harness === "opencode") ? S.settings.model : "",
      ...(direct ? { api_base: S.settings.api_base, api_key: S.settings.api_key } : {}),
    });
  } catch (e) {
    finish({ error: e.message });
  }
}

export async function retry(thread, msg) {
  const i = thread.messages.indexOf(msg);
  const user = thread.messages[i - 1];
  if (S.run || user?.role !== "user") return;
  const cut = thread.messages.splice(i - 1);
  try {
    await send(user.text, user.attachments || []);
  } catch (e) {
    thread.messages.push(...cut);
    emit("thread");
    toast(e.message, "bad");
  }
}

export async function stop() {
  if (!S.run || S.run.stopping) return;
  S.run.stopping = true;
  emit("run");
  try {
    const res = await api.cancel();
    if (!res.cancelled) finish({ cancelled: true });
  } catch (e) {
    if (S.run) S.run.stopping = false;
    emit("run");
    toast(`Could not stop. ${e.message}`, "bad");
  }
}

function finish({ error, cancelled, stopReason, usage, lost } = {}) {
  const run = S.run;
  if (!run) return;
  S.run = null;
  const { msg } = run;
  msg.endedAt = Date.now();
  if (error) msg.error = error;
  if (cancelled || stopReason === "cancelled") msg.stopped = "Stopped";
  else if (lost) msg.stopped = "Connection lost. This reply may be incomplete.";
  else if (stopReason === "max_tokens") msg.stopped = "Stopped at the model's output limit";
  else if (stopReason === "refusal") msg.stopped = "The model declined to answer";
  else if (!error && !msg.parts.length) msg.stopped = "The engine returned an empty reply";
  if (usage?.totalTokens) msg.tokens = usage.totalTokens;
  for (const p of msg.parts) {
    if (p.type === "tool" && (p.status === "pending" || p.status === "in_progress")) { p.status = "stopped"; p.ms = Date.now() - p.at; }
    touch(p);
  }
  const thread = threadById(run.threadId);
  if (thread) saveThread(thread, true);
  emit("thread", "threads", "run", "settings", "session");
  if (thread && thread !== S.thread) toast(error ? `"${thread.title}" failed` : `"${thread.title}" finished`, error ? "bad" : "", { label: "Open", run: () => openThread(thread.id) });
}

// ---- Folding events into parts ----

const blockText = (c) => (Array.isArray(c) ? c.map(blockText).join("") : c?.text ?? c?.resource?.text ?? "");

function pushText(type, text, messageId) {
  const { parts } = S.run.msg;
  let part = parts.at(-1);
  if (!part || part.type !== type || (messageId && part.mid && part.mid !== messageId)) {
    if (!text.trim()) return;
    part = { type, text: "", at: Date.now() };
    if (messageId) part.mid = messageId;
    const prev = parts.at(-1);
    if (prev?.type === "thought") { prev.ms ??= Date.now() - prev.at; touch(prev); }
    parts.push(part);
  }
  part.text += text;
  touch(part);
}

function toolPart(id, init = {}) {
  const { parts } = S.run.msg;
  let part = parts.find((p) => p.type === "tool" && p.id === id);
  if (!part) {
    const prev = parts.at(-1);
    if (prev?.type === "thought") { prev.ms ??= Date.now() - prev.at; touch(prev); }
    part = { type: "tool", id, name: "tool", status: "in_progress", at: Date.now(), ...init };
    parts.push(part);
  }
  touch(part);
  return part;
}

function foldTool(u) {
  const part = toolPart(u.toolCallId);
  const name = u.name || u.title;
  if (name && (part.name === "tool" || u.sessionUpdate === "tool_call")) part.name = name;
  else if (u.title && u.title !== part.name) part.title = u.title;
  if (u.kind) part.kind = u.kind;
  if (u.rawInput && typeof u.rawInput === "object" && Object.keys(u.rawInput).length) part.args = u.rawInput;
  const content = u.sessionUpdate === "tool_call_content_chunk" ? [...(part.content || []), u.content] : u.content;
  if (Array.isArray(content)) part.content = content.filter((c) => c.type === "diff" || c.type === "content");
  const out = (part.content || []).filter((c) => c.type === "content").map((c) => blockText(c.content)).join("\n");
  if (out) part.result = parseMaybe(out);
  else if (u.rawOutput !== undefined && u.rawOutput !== null) part.result = u.rawOutput?.output !== undefined ? parseMaybe(u.rawOutput.output) : u.rawOutput;
  if (u.status) part.status = u.status;
  if (/completed|failed/.test(part.status)) part.ms ??= Date.now() - part.at;
}

function parseMaybe(v) {
  if (typeof v !== "string" || !/^\s*[[{]/.test(v)) return v;
  try { return JSON.parse(v); } catch { return v; }
}

function foldAcp(u) {
  if (!S.run) return;
  S.run.note = "";
  switch (u.sessionUpdate) {
    case "agent_message_chunk": return pushText("text", blockText(u.content), u.messageId);
    case "agent_thought_chunk": return pushText("thought", blockText(u.content), u.messageId);
    case "agent_message":
    case "agent_thought": {
      const type = u.sessionUpdate === "agent_message" ? "text" : "thought";
      const part = S.run.msg.parts.find((p) => p.type === type && p.mid === u.messageId);
      if (!part) return pushText(type, blockText(u.content || []), u.messageId);
      if (u.content) part.text = blockText(u.content);
      return touch(part);
    }
    case "tool_call":
    case "tool_call_update":
    case "tool_call_content_chunk": return foldTool(u);
    case "plan":
    case "plan_update": {
      const entries = u.entries || u.plan?.entries;
      if (!entries) return;
      let part = S.run.msg.parts.find((p) => p.type === "plan");
      if (!part) S.run.msg.parts.push((part = { type: "plan" }));
      part.entries = entries.map((e) => ({ content: e.content, status: e.status }));
      return touch(part);
    }
    case "usage_update":
      S.usage[S.run.threadId] = { used: u.used, size: u.size };
      return emit("usage");
    case "notice": {
      const part = { type: "note", text: [u.title, u.description].filter(Boolean).join(". "), tone: u.severity };
      return S.run.msg.parts.push(part);
    }
    case "session_info_update": {
      // OpenCode reports provider retries here. Without this a dead model endpoint looks like a slow one.
      const r = u._meta?.["opencode/retry"];
      if (r) S.run.note = `${/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|connect/i.test(r.error?.message || "") ? "Model endpoint unreachable" : r.error?.message || "Model error"}. Retry ${r.attempt}`;
      else S.run.note = S.run.lastNote || "";
      S.run.lastNote = S.run.note;
      return;
    }
  }
}

function attachApproval(req, announce = true) {
  S.approvals.set(req.permissionId, req);
  const thread = threadById(req.session_id);
  const msg = S.run?.threadId === req.session_id ? S.run.msg : thread?.messages.findLast((m) => m.role === "assistant");
  if (!msg) return;
  if (!msg.parts.some((p) => p.type === "approval" && p.id === req.permissionId && p.state === "pending")) {
    msg.parts.push({ type: "approval", id: req.permissionId, req, state: "pending", at: Date.now() });
  }
  saveThread(thread, true);
  if (announce && thread !== S.thread) toast(`Approval needed in "${thread.title}"`, "warn", { label: "Review", run: () => openThread(thread.id) });
}

function resolveApproval(id, patch) {
  S.approvals.delete(id);
  for (const thread of new Set([S.thread, ...S.threads])) {
    const part = thread?.messages.flatMap((m) => m.parts || []).find((p) => p.type === "approval" && p.id === id && p.state === "pending");
    if (!part) continue;
    Object.assign(part, patch, { resolvedAt: Date.now() });
    touch(part);
    saveThread(thread, true);
  }
  emit("thread", "threads", "run");
}

export async function answer(id, approved) {
  const res = await api.approve(id, approved).catch((e) => ({ error: e.message }));
  if (res.error && /not found|already resolved/i.test(res.error)) resolveApproval(id, { state: "expired" });
  else if (res.error) throw new Error(res.error);
  else resolveApproval(id, { state: res.approved ? "approved" : "denied", result: res.result });
}

let streamFrame = 0;
function scheduleStreamEmit() {
  if (streamFrame) return;
  streamFrame = requestAnimationFrame(() => {
    streamFrame = 0;
    emit("stream");
  });
}

export function onServerEvent(name, d) {
  const mine = S.run && (d.sessionId === S.run.threadId || d.session_id === S.run.threadId);
  switch (name) {
    case "hello":
      S.harnesses = d.harnesses;
      emit("settings");
      if (S.connected) resync();
      S.connected = true;
      return;
    case "status":
      if (d.state === "connected") S.session = d;
      else if (S.session?.harness === d.harness) S.session = { ...S.session, state: "disconnected" };
      return emit("session", "settings", "run");
    case "log":
      S.log.push(...String(d.text).split("\n").map((l) => l.replace(/\u001b\[[0-9;]*m/g, "").trimEnd()).filter(Boolean));
      S.log = S.log.slice(-200);
      return emit("log");
    case "acp_update":
      if (d.sessionUpdate === "config_option_update" && S.session) { S.session.configOptions = d.configOptions; return emit("session", "settings"); }
      if (S.run?.harness === "direct") return;
      foldAcp(d);
      break;
    case "assistant_chunk":
      if (!mine) return;
      pushText("text", (S.run.msg.parts.at(-1)?.type === "text" ? "\n\n" : "") + d.text);
      break;
    case "tool_call":
      if (!mine) return;
      toolPart(d.id, { name: d.name, args: d.args });
      break;
    case "tool_result": {
      if (!mine) return;
      const part = toolPart(d.id, { name: d.name });
      Object.assign(part, { result: d.result, status: "completed", ms: Date.now() - part.at });
      break;
    }
    case "permission_request":
      attachApproval(d);
      emit("threads");
      break;
    case "approval_resolved":
      return resolveApproval(d.permission_id, { state: d.approved ? "approved" : "denied", result: d.result });
    case "acp_done":
      return mine ? finish({ stopReason: d.result?.stopReason, usage: d.result?.usage, error: d.result?.error?.message }) : undefined;
    case "direct_done":
      return mine ? finish({ cancelled: d.cancelled }) : undefined;
    case "error":
      return mine ? finish({ error: d.message }) : undefined;
    case "routine_run": {
      const i = S.routines.findIndex((r) => r.id === d.routine.id);
      if (i >= 0) S.routines[i] = d.routine;
      else S.routines.unshift(d.routine);
      return emit("routines");
    }
  }
  if (S.run) saveThread(threadById(S.run.threadId));
  scheduleStreamEmit();
}

export function applyState(st) {
  S.harnesses = st.harnesses;
  S.projects = st.projects;
  S.settings = st.settings;
  S.artifacts = st.artifacts;
  S.routines = st.routines;
  S.personas = st.personas;
  S.skills = st.skills;
  S.tools = st.mcpTools;
  S.approvals = new Map(st.pendingApprovals.map((a) => [a.permissionId, a]));
}

export async function refresh(...topics) {
  applyState(await api.state());
  emit(...topics);
}

// After the event stream drops, the server decides whether the turn is still alive.
async function resync() {
  const { run } = S; // a turn started while this request is in flight is not lost
  const st = await api.state().catch(() => null);
  if (!st) return;
  applyState(st);
  if (run && S.run === run && st.activeRun?.session_id !== run.threadId) finish({ lost: true });
  emit("settings", "devices", "routines", "artifacts", "skills", "threads");
}

export function adoptThreads(st, openId) {
  S.threads = st.threads.filter((t) => t && t.id && Array.isArray(t.messages));
  for (const t of S.threads) {
    const last = t.messages.at(-1);
    if (last?.role === "assistant" && !last.endedAt) {
      if (st.activeRun?.session_id === t.id) S.run = { threadId: t.id, harness: last.harness, startedAt: last.at, msg: last, note: "" };
      else Object.assign(last, { endedAt: last.at, stopped: "Interrupted. This reply may be incomplete." });
    }
    for (const p of t.messages.flatMap((m) => m.parts || [])) if (p.type === "approval" && p.state === "pending" && !S.approvals.has(p.id)) p.state = "expired";
  }
  S.thread = S.threads.find((t) => t.id === openId) || newDraft();
  for (const req of S.approvals.values()) attachApproval(req, false); // the chat list already marks these
}

export function openThread(id) {
  const next = threadById(id);
  if (!next || next === S.thread) return;
  S.thread = next;
  S.mask = S.settings.mask_locally !== false;
  history.replaceState(null, "", `#${next.id}`);
  emit("open", "thread", "threads", "settings", "usage");
}

export function newChat() {
  if (!S.thread?.draft || S.thread.messages.length) {
    S.thread = newDraft();
    history.replaceState(null, "", location.pathname);
  }
  emit("open", "thread", "threads", "settings", "usage");
}

export async function deleteThread(id) {
  const thread = threadById(id);
  if (!thread) return;
  if (S.run?.threadId === id) await stop();
  try {
    await api.deleteThread(id);
  } catch (e) {
    return toast(`Chat not deleted. ${e.message}`, "bad");
  }
  thread.deleted = true;
  S.threads = S.threads.filter((t) => t.id !== id);
  if (S.thread === thread) newChat();
  else emit("threads");
}
