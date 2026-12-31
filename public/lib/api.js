// Thin client for the server.mjs contract.

async function call(method, path, body) {
  let res;
  try {
    res = await fetch(path, body === undefined ? { method } : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new Error("Studio server is not reachable.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `Server returned HTTP ${res.status}.`);
  if (data === null) throw new Error("Server sent an unreadable reply.");
  return data;
}

const id = encodeURIComponent;

export const api = {
  state: () => call("GET", "/api/state"),
  saveSettings: (patch) => call("POST", "/api/settings", patch),
  threads: () => call("GET", "/api/threads"),
  saveThread: (thread) => call("POST", "/api/threads", thread),
  deleteThread: (tid) => call("DELETE", `/api/threads/${id(tid)}`),
  saveArtifact: (artifact) => call("POST", "/api/artifacts", artifact),
  deleteArtifact: (aid) => call("DELETE", `/api/artifacts/${id(aid)}`),
  saveRoutine: (routine) => call("POST", "/api/routines", routine),
  runRoutine: (rid) => call("POST", `/api/routines/${id(rid)}/run`, {}),
  deleteRoutine: (rid) => call("DELETE", `/api/routines/${id(rid)}`),
  projects: (body) => call("POST", "/api/projects", body),
  testDevice: (device_id) => call("POST", "/api/devices/test", { device_id }),
  saveSkill: (skill) => call("POST", "/api/skills", skill),
  deleteSkill: (sid) => call("DELETE", `/api/skills/${id(sid)}`),
  mcpCall: (tool, args) => call("POST", "/api/mcp/call", { tool, args }),
  anonymize: (text, redact_words) => call("POST", "/api/anonymize", { text, redact_words }),
  chat: (body) => call("POST", "/api/chat", body),
  cancel: () => call("POST", "/api/cancel", {}),
  approve: (permission_id, approved) =>
    window.fortiagentDesktop?.approve
      ? window.fortiagentDesktop.approve(permission_id, approved)
      : call("POST", "/api/approve", { permission_id, approved }),
  saveSecret: (key, value) =>
    window.fortiagentDesktop?.saveSecret
      ? window.fortiagentDesktop.saveSecret(key, value)
      : Promise.reject(new Error("OS Keychain requires the FortiAgent Studio Desktop app.")),
  deleteSecret: (key) =>
    window.fortiagentDesktop?.deleteSecret
      ? window.fortiagentDesktop.deleteSecret(key)
      : Promise.reject(new Error("OS Keychain requires the FortiAgent Studio Desktop app.")),
};

const EVENTS = ["hello", "status", "log", "acp_update", "assistant_chunk", "tool_call", "tool_result", "permission_request", "approval_resolved", "acp_done", "direct_done", "routine_run"];

export function connectEvents(onEvent, onOnline) {
  const source = new EventSource("/api/events");
  for (const name of EVENTS) source.addEventListener(name, (e) => onEvent(name, JSON.parse(e.data)));
  // "error" is both a server event (has data) and the native connection error (has none).
  source.addEventListener("error", (e) => {
    if (e.data) onEvent("error", JSON.parse(e.data));
    else onOnline(false);
  });
  source.addEventListener("open", () => onOnline(true));
}

// Local masking that fails closed: any problem throws, so the caller never falls back to raw text.
export async function maskText(text, redactWords = []) {
  const res = await api.anonymize(text, redactWords);
  if (res.error || typeof res.scrubbed !== "string") throw new Error(res.error || "Masking returned no text.");
  const count = Object.values(res.report?.stats || {}).reduce((a, b) => a + b, 0);
  return { text: res.scrubbed, leaks: res.leaks || [], count, stats: res.report?.stats || {} };
}

const strip = (args, key) => {
  const next = { ...args };
  delete next[key];
  return next;
};

// The Lab and Routines never apply changes: mutating tools are pinned to their preview mode.
export function guardArgs(tool, args) {
  if (!tool || tool.read_only) return args;
  const props = tool.input_schema?.properties || {};
  const safe = strip(args, "confirm_token");
  if ("dry_run" in props) safe.dry_run = true;
  if ("preview_only" in props) safe.preview_only = true;
  return safe;
}
export const isPreviewTool = (tool) => Boolean(tool && !tool.read_only && ("dry_run" in (tool.input_schema?.properties || {}) || "preview_only" in (tool.input_schema?.properties || {})));
