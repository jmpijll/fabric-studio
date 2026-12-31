// App state, a tiny event bus, and helpers shared by every view.
import { api } from "./api.js";

export const S = {
  harnesses: {},
  projects: { active_project: "", projects: {} },
  settings: {},
  threads: [],
  artifacts: [],
  routines: [],
  personas: [],
  skills: [],
  tools: [],
  approvals: new Map(),
  tests: {},
  thread: null, // open thread; `draft: true` until its first message
  run: null, // { threadId, harness, startedAt, msg, note, stopping }
  session: null, // last ACP session_ready payload
  usage: {}, // threadId -> { used, size }
  log: [],
  online: true,
  mask: true,
  ui: { rail: true, side: true, tab: "fabric", railW: 0, sideW: 0, lab: "tools", artifact: null, skill: null, routine: null },
};

const subs = new Map();
export const on = (topics, fn) => {
  for (const t of topics.split(" ")) subs.set(t, [...(subs.get(t) || []), fn]);
};
export const emit = (...topics) => {
  const fns = new Set(topics.flatMap((t) => subs.get(t) || []));
  for (const fn of fns) fn();
};

const UI_KEY = "fortiagent.ui";
export function loadUi() {
  try {
    const saved = JSON.parse(localStorage.getItem(UI_KEY) || "{}");
    for (const k of ["rail", "side", "tab", "railW", "sideW", "lab"]) if (typeof saved[k] === typeof S.ui[k]) S.ui[k] = saved[k];
  } catch {}
}
export function saveUi() {
  const { rail, side, tab, railW, sideW, lab } = S.ui;
  try {
    localStorage.setItem(UI_KEY, JSON.stringify({ rail, side, tab, railW, sideW, lab }));
  } catch {}
}

export const PRODUCTS = {
  fortigate: "FortiGate",
  fortimanager: "FortiManager",
  fortianalyzer: "FortiAnalyzer",
  fortiswitch: "FortiSwitch",
  fortiap: "FortiAP",
  fortiextender: "FortiExtender",
};
export const ENGINES = {
  opencode: { name: "OpenCode", short: "OC", via: "ACP" },
  omp: { name: "Oh My Pi", short: "OMP", via: "ACP" },
  direct: { name: "Direct GX10", short: "GX10", via: "OpenAI API" },
  custom: { name: "Custom ACP", short: "ACP", via: "ACP" },
};

// Short names for the top bar. The full names stay in the menu.
export const PERSONA_SHORT = { general: "General", device_mgmt: "Device ops", policy_audit: "Policy audit", cli_script: "CLI scripts", provisioning: "Provisioning", troubleshoot: "Troubleshoot" };

export const uid = (p) => `${p}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
export const project = () => S.projects.projects?.[S.projects.active_project] || { devices: {} };
export const devices = () => Object.entries(project().devices || {}).map(([id, d]) => ({ id, ...d }));
export const persona = (id) => S.personas.find((p) => p.id === id) || S.personas[0] || { id: "general", name: "General", badge: "Fabric" };
export const toolDef = (name) => S.tools.find((t) => t.name === name);

export function engineReady(id) {
  if (id === "custom") return Boolean(S.settings.custom_acp_cmd);
  return Boolean(S.harnesses[id]?.available);
}

export function modelLabel(harness = S.thread?.harness) {
  if (harness === "direct") return (S.settings.direct_model || "").split("/").pop();
  if (S.session?.harness === harness) {
    const opt = S.session.configOptions?.find((o) => o.category === "model" || o.id === "model");
    if (opt?.currentValue) return String(opt.currentValue).split("/").pop();
  }
  if ((harness === "omp" || harness === "opencode") && S.settings.model) return S.settings.model.split("/").pop();
  return "";
}

// One place decides what the engine dot says.
export function engineStatus(harness = S.thread?.harness || S.settings.harness) {
  if (!S.online) return { tone: "bad", text: "Server offline" };
  if (S.run && S.run.harness === harness) return { tone: "busy", text: "Running" };
  if (!engineReady(harness)) return { tone: "warn", text: harness === "custom" ? "Not set up" : "Not installed" };
  if (harness !== "direct" && S.session?.harness === harness && S.session.state === "connected") return { tone: "ok", text: "Connected" };
  return { tone: "idle", text: "Ready" };
}

export function newDraft() {
  S.mask = S.settings.mask_locally !== false;
  return { id: uid("t"), title: "New chat", persona: "general", harness: S.settings.harness || "opencode", messages: [], createdAt: Date.now(), draft: true };
}

export const threadById = (id) => (S.thread?.id === id ? S.thread : S.threads.find((t) => t.id === id));

// Saves are throttled per thread, so streaming does not write on every chunk.
const timers = new Map();
export function saveThread(thread, now = false) {
  if (thread.draft || thread.deleted) return;
  thread.updatedAt = Date.now();
  clearTimeout(timers.get(thread.id)?.t);
  const write = () => {
    timers.delete(thread.id);
    if (thread.deleted) return;
    api.saveThread(slim(thread)).catch((e) => toast(`Chat not saved. ${e.message}`, "bad"));
  };
  if (now) return write();
  const since = timers.get(thread.id)?.since || Date.now();
  timers.set(thread.id, { since, t: setTimeout(write, Math.max(0, 1200 - (Date.now() - since))) });
}

const CAP = 24_000;
const clip = (v) => {
  if (v === undefined || v === null) return v;
  const s = typeof v === "string" ? v : JSON.stringify(v);
  return s.length <= CAP ? v : `${s.slice(0, CAP)}\n… ${s.length - CAP} more characters not stored`;
};
const slim = (thread) => ({
  ...thread,
  messages: thread.messages.map((m) => (m.parts ? { ...m, parts: m.parts.map((p) => (p.type === "tool" ? { ...p, result: clip(p.result) } : p)) } : m)),
});

let toastFn = () => {};
export const setToast = (fn) => { toastFn = fn; };
export const toast = (text, tone, action) => toastFn(text, tone, action);

// Text helpers
export const tokens = (chars) => Math.round(chars / 4);
export const compact = (n) => (n < 1000 ? String(n) : n < 100_000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`);
export const secs = (ms) => (ms < 1000 ? `${Math.max(0, Math.round(ms))} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`);
export function ago(ts) {
  const s = Math.max(0, (Date.now() - ts) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  if (s < 86400 * 7) return `${Math.floor(s / 86400)}d`;
  return new Date(ts).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
export const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

export function contextUse(thread = S.thread) {
  const sum = { you: 0, agent: 0, tools: 0 };
  for (const m of thread?.messages || []) {
    if (m.role === "user") sum.you += (m.sent || m.text).length;
    else for (const p of m.parts) {
      if (p.type === "text" || p.type === "thought") sum.agent += p.text.length;
      else if (p.type === "tool") sum.tools += JSON.stringify(p.args || {}).length + (typeof p.result === "string" ? p.result.length : JSON.stringify(p.result ?? "").length);
    }
  }
  const est = { you: tokens(sum.you), agent: tokens(sum.agent), tools: tokens(sum.tools) };
  const live = S.usage[thread?.id];
  return { ...est, total: live?.used ?? est.you + est.agent + est.tools, size: live?.size || 0, live: Boolean(live) };
}
