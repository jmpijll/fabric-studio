// Centre pane: top bar, empty state and message stream.
import { h, icon, iconButton, button, copyText, copyButton } from "./dom.js";
import { markdown } from "./markdown.js";
import { diffLines } from "./highlight.js";
import { S, on, emit, toast, saveThread, persona, devices, modelLabel, engineStatus, engineReady, toolDef, ENGINES, PERSONA_SHORT, secs, ago, compact, uid, threadById } from "./state.js";
import { api, isPreviewTool } from "./api.js";
import { openMenu, dot, dataBlock, rawFold, resultView, resultError, errorLine } from "./ui.js";
import { rev, answer, retry, send, newChat } from "./run.js";
import { openPane, toggleRail, toggleSide, openArtifact, openSettings, addDevice } from "./nav.js";

export const cleanName = (name) => String(name || "tool").replace(/^mcp__/, "").replace(/^fortinet[-_]fabric[-_.:]+/i, "").trim();

// ---- Top bar ----

// Applies to the open chat only. Settings owns the default for new chats.
export function setHarness(id) {
  if (id === "custom" && !engineReady("custom")) return openSettings("custom");
  S.thread.harness = id;
  saveThread(S.thread);
  emit("settings", "session", "usage");
}

export function engineHint(id) {
  if (!engineReady(id)) return id === "custom" ? "Not set up" : "Not installed";
  return id === "direct" ? modelLabel("direct") : S.harnesses[id]?.version?.replace(/^(opencode v|omp\/)/, "v") || S.settings.custom_acp_cmd;
}

export function setPersona(id) {
  S.thread.persona = id;
  saveThread(S.thread);
  emit("settings");
}

export function engineMenu(anchor, opts) {
  openMenu(anchor, [
    { heading: "Engine for this chat" },
    ...Object.entries(ENGINES).map(([id, e]) => ({
      label: e.name,
      hint: engineHint(id),
      checked: S.thread.harness === id,
      disabled: id !== "custom" && !engineReady(id),
      onselect: () => setHarness(id),
    })),
    { rule: true },
    { label: "Default for new chats", icon: "gear", onselect: () => openSettings() },
  ], opts);
}

const personaMenu = (anchor) => openMenu(anchor, S.personas.map((p) => ({ label: p.name, checked: S.thread.persona === p.id, onselect: () => setPersona(p.id) })), { align: "end", wide: true });

function topbar() {
  const title = h("h1", { class: "bar-title" });
  const personaBtn = h("button", { type: "button", class: "pill", "aria-haspopup": "menu", "aria-expanded": "false", onclick: () => personaMenu(personaBtn) });
  const engineBtn = h("button", { type: "button", class: "pill", "aria-haspopup": "menu", "aria-expanded": "false", onclick: () => engineMenu(engineBtn, { align: "end" }) });
  const railBtn = iconButton("rail", "Show sidebar (Ctrl+B)", toggleRail, { class: "rail-open" });
  const sideBtn = iconButton("side", "Toggle workbench (Ctrl+J)", toggleSide, { id: "side-toggle" });
  const draw = () => {
    const t = S.thread;
    title.textContent = t.title;
    title.title = t.title;
    const p = persona(t.persona);
    personaBtn.replaceChildren(h("span", { class: "pill-text" }, PERSONA_SHORT[p.id] || p.badge), icon("chev", "ico-sm flip"));
    personaBtn.title = `Persona: ${p.name}`;
    personaBtn.setAttribute("aria-label", `Persona: ${p.name}`);
    const st = engineStatus(t.harness);
    const model = modelLabel(t.harness);
    engineBtn.replaceChildren(dot(st.tone), h("span", { class: "pill-text pill-engine" }, ENGINES[t.harness].name), h("span", { class: "pill-text pill-short" }, ENGINES[t.harness].short), model && h("span", { class: "pill-sub" }, model), icon("chev", "ico-sm flip"));
    engineBtn.title = `Engine: ${ENGINES[t.harness].name}. ${st.text}${model ? `. Model: ${model}` : ""}`;
    engineBtn.setAttribute("aria-label", engineBtn.title);
    document.title = `${t.title === "New chat" ? "" : `${t.title} · `}FortiAgent Studio`;
  };
  on("thread settings session run", draw);
  on("ui", () => {
    sideBtn.setAttribute("aria-pressed", String(S.ui.side));
    railBtn.hidden = S.ui.rail;
  });
  return h("header", { class: "bar chat-bar" }, railBtn, title, h("div", { class: "bar-end" }, personaBtn, engineBtn, sideBtn));
}

// ---- Empty state ----

const STARTERS = [
  { label: "CIS hardening audit", needs: "fortigate", persona: "policy_audit", prompt: (d) => `/cis-hardening-audit Run a CIS and 7.6/8.0 hardening audit on @${d}. Rank findings by severity with safe remediation CLI.` },
  { label: "SD-WAN SLA check", needs: "fortigate", persona: "troubleshoot", prompt: (d) => `/sdwan-advpn-troubleshoot Check SD-WAN SLA health on @${d}: latency, jitter and loss per member, and any rule out of SLA.` },
  { label: "FMG install preview", needs: "fortimanager", persona: "provisioning", prompt: (d) => `/fmg-safe-policy-deploy Generate an Install Preview for the pending policy package on @${d}. Preview only, and show me the CLI diff.` },
  { label: "Log root cause", needs: "fortianalyzer", persona: "troubleshoot", prompt: (d) => `/faz-incident-investigate Search @${d} for denied traffic and high-severity alerts in the last 24 hours and find the most likely root cause.` },
];

export const starters = () => STARTERS.map((s) => ({ ...s, device: devices().find((d) => d.product === s.needs) }));

export async function runStarter(s) {
  if (!s.device) return addDevice(s.needs);
  if (S.run) return toast("Another reply is still running.");
  if (S.thread.messages.length) newChat();
  S.thread.persona = s.persona;
  await send(s.prompt(s.device.id)).catch((e) => toast(e.message, "bad"));
}

export function starterRow() {
  const row = h("div", { class: "starters" });
  const draw = () => row.replaceChildren(...starters().map((s) => h("button", {
    type: "button", class: "chip", onclick: () => runStarter(s),
    title: s.device ? s.prompt(s.device.id) : `Add a ${s.needs === "fortigate" ? "FortiGate" : s.needs === "fortimanager" ? "FortiManager" : "FortiAnalyzer"} first`,
  }, s.label)));
  on("devices", draw);
  return row;
}

// ---- Message parts ----

const argSummary = (args) => {
  if (!args || typeof args !== "object") return "";
  const a = args.arguments && typeof args.arguments === "object" ? args.arguments : args;
  const where = a.path && a.name ? `${a.path}/${a.name}` : a.url || a.endpoint || a.command || a.filePath || a.query_type || a.logtype || a.pattern || "";
  return [a.device_id || (Array.isArray(a.device_ids) ? a.device_ids.join(", ") : ""), Array.isArray(a.commands) ? a.commands[0] : where].filter(Boolean).join("  ");
};

const openRows = new WeakSet(); // rows the user expanded stay open while they update
function fold(part, cls, summary, body) {
  const el = h("details", { class: cls, open: openRows.has(part) }, h("summary", {}, summary, icon("chev", "ico-sm flip-open")));
  const fill = () => { if (el.childElementCount === 1) el.append(h("div", { class: "fold-body" }, body())); };
  if (openRows.has(part)) fill();
  el.addEventListener("toggle", () => {
    if (el.open) { openRows.add(part); fill(); } else openRows.delete(part);
  });
  return el;
}

function toolRow(part) {
  const err = part.status === "failed" ? resultError(part.result) || (typeof part.result === "string" ? part.result : "Failed") : resultError(part.result);
  const tone = part.status === "pending" || part.status === "in_progress" ? "busy" : part.status === "stopped" ? "idle" : err ? "bad" : "ok";
  const label = { busy: "Running", idle: "Stopped", bad: "Failed", ok: "Done" }[tone];
  return fold(part, "tool", [
    dot(tone, label),
    h("span", { class: "tool-name" }, cleanName(part.name)),
    h("span", { class: `tool-note ${err ? "t-bad" : ""}` }, err ? err.split("\n")[0] : argSummary(part.args) || part.title),
    part.ms > 5 && h("span", { class: "tool-time" }, secs(part.ms)), // Direct mode delivers call and result together: nothing was measured
  ], () => [
    part.args && Object.keys(part.args).length > 0 && dataBlock("Arguments", part.args),
    (part.content || []).filter((c) => c.type === "diff").map((c) => h("div", { class: "data-block" }, h("div", { class: "data-head" }, h("span", {}, c.path || "Diff")), h("pre", { tabindex: "0" }, h("code", {}, diffLines([...(c.oldText ? c.oldText.split("\n").map((l) => `-${l}`) : []), ...String(c.newText || "").split("\n").map((l) => `+${l}`)]))))),
    part.result !== undefined && part.result !== null
      ? (() => {
          const rv = resultView(part.result);
          return rv ? [rv, rawFold(part.result)] : dataBlock("Result", part.result);
        })()
      : h("p", { class: "hint" }, tone === "busy" ? "Waiting for the result." : "No result was returned."),
  ]);
}

const thoughtRow = (part) => fold(part, "tool", [dot("idle"), h("span", { class: "tool-name plain" }, "Thinking"), h("span", { class: "tool-note" }, part.text.replace(/[*_#`]/g, "").trim().split("\n").at(-1)), part.ms !== undefined && h("span", { class: "tool-time" }, secs(part.ms))], () => markdown(part.text));

const planBlock = (part) => h("ul", { class: "plan", "aria-label": "Plan" }, part.entries.map((e) => h("li", { class: e.status === "completed" ? "done" : "" }, dot(e.status === "completed" ? "ok" : e.status === "in_progress" ? "busy" : "idle", e.status?.replace("_", " ")), e.content)));

// ---- Approval card ----

const ARMED_MS = 8000;
const DOUBLE_CLICK_MS = 500;
const show = (v) => (typeof v === "string" ? v : JSON.stringify(v));

// Why there is nothing to compare with. Only says a read failed when one was tried.
function whyNoDiff({ name, input, preview, readFailed, installError }) {
  if (installError) return `The install preview failed: ${installError}`;
  if (name.startsWith("fmg_")) return "FortiManager preview does not fetch the live object baseline.";
  if (readFailed) return "Live object could not be read.";
  if (!input.mkey) return "No object key (mkey) to diff against.";
  if (!preview) return "The agent sent no preview with this request.";
  return "The live read returned no object.";
}

function changeOf(req) {
  const call = req.toolCall || {};
  const outer = call.rawInput || {};
  const input = outer.arguments && typeof outer.arguments === "object" ? outer.arguments : outer;
  const preview = call.diff;
  const direct = req.mode === "direct_mcp";
  const title = String(call.name || call.title || req.title || "Agent action");
  const tool = cleanName(title.split(" (")[0]);
  const name = direct || toolDef(tool) ? tool : cleanName(title);
  const live = direct || input.dry_run === false || input.preview_only === false;
  // Only our own tools are trusted to honour a preview flag. Anything else may do whatever it likes.
  const previewed = !live && isPreviewTool(toolDef(name));
  const unknown = !live && !previewed;
  const rel = !unknown && input.path && input.name ? `${String(input.path).replace(/^\/|\/$/g, "")}/${input.name}` : "";
  const verb = input.action || input.method || (name === "fmg_install_preview_and_push" ? "install" : "");
  const target = unknown ? "" : rel ? `/api/v2/cmdb/${rel}${input.mkey ? `/${input.mkey}` : ""}` : input.url || (input.pkg ? `package ${input.pkg}` : "");
  const risky = preview?.high_risk ?? (verb === "delete" || /^(system\/(interface|admin|ha|global|vdom)|router\/)/.test(rel));

  const payload = input.payload || input.data;
  const state = preview?.current_state;
  const before = Array.isArray(state?.results) ? state.results[0] : state?.results; // singletons come back as one object
  const creates = /^(create|add)$/.test(verb);
  // Nothing at that key yet is what a create expects. For anything else it is a failed read.
  const readFailed = !before && Boolean(state?.note || state?.error || state?.status === "error") && !(creates && state.http_status === 404);
  const installError = resultError(preview?.fmg_response);
  const badMove = verb === "move" && !(input.mkey && input.move_position && input.move_target_mkey);
  // Live, and nothing shows what would be replaced. Creating an object replaces nothing.
  const blind = live && (badMove || (!before && (readFailed || Boolean(installError) || (!preview?.fmg_response && !creates))));
  const lines = [];
  if (unknown) {
    // An unfamiliar tool: its fields mean nothing here, so the card shows the exact request instead.
  } else if (verb === "delete") {
    if (before) for (const [k, v] of Object.entries(before)) lines.push(`- ${k}: ${show(v)}`);
    if (!lines.length) lines.push(`- ${target}`);
  } else if (verb === "move") {
    lines.push(`~ move ${input.mkey || "?"} ${input.move_position || "?"} ${input.move_target_mkey || "?"}`);
  } else if (payload && typeof payload === "object") {
    for (const [k, v] of Object.entries(payload)) {
      if (before && k in before) {
        if (show(before[k]) === show(v)) continue;
        lines.push(`- ${k}: ${show(before[k])}`);
      }
      lines.push(`+ ${k}: ${show(v)}`);
    }
  }
  const noop = Boolean(before) && !lines.length;
  const why = badMove ? "The move has no key, position or target." : whyNoDiff({ name, input, preview, readFailed, installError });
  // Proposed values with nothing to hold them against. The warning on a live card already gives the reason.
  const baseline = before || !lines.some((l) => l.startsWith("+")) ? "" : creates && !readFailed ? "New object, so there are no current values" : `Current values not available${blind ? "" : `. ${why}`}`;
  const steps = preview?.planned_steps;
  const command = input.command || (Array.isArray(input.commands) ? input.commands.join("\n") : "");
  const edits = (call.content || []).filter((c) => c.type === "diff");
  return {
    input, preview, name, live, previewed, unknown, verb, target, risky, lines, steps, command, edits,
    failed: direct ? resultError(preview) : "",
    blind, noop, why, baseline,
    exact: Object.keys(outer).length ? outer : call,
    emptyUpdate: noop && !Object.keys(payload || {}).length,
    linesLabel: verb === "move" ? "New order" : verb === "delete" ? (before ? "Values that will be deleted" : "Deleted object") : before ? "Changes" : "Proposed values",
    impact: input.impact_summary || preview?.impact_summary || req.description || "",
    device: input.device_id || "",
    scope: input.vdom || input.adom || "",
  };
}

const diffBlock = (label, lines) => h("div", { class: "data-block" }, h("div", { class: "data-head" }, h("span", {}, label), copyButton(() => lines.join("\n"), "Copy diff")), h("pre", { tabindex: "0" }, h("code", {}, diffLines(lines))));

function approvalCard(part) {
  const c = changeOf(part.req);
  const heading = c.unknown ? c.name : [c.verb && c.verb[0].toUpperCase() + c.verb.slice(1), c.target || c.name].filter(Boolean).join(" ");
  const detail = () => [
    c.baseline && h("p", { class: "hint baseline" }, c.baseline),
    c.lines.length > 0 && diffBlock(c.linesLabel, c.lines),
    c.steps && dataBlock("Steps", c.steps.join("\n")),
    c.command && dataBlock("Command", c.command),
    c.edits.map((e) => diffBlock(e.path || "File", [...(e.oldText ? e.oldText.split("\n").map((l) => `- ${l}`) : []), ...String(e.newText || "").split("\n").map((l) => `+ ${l}`)])),
    c.preview?.fmg_response && dataBlock("Install Preview", c.preview.fmg_response),
    c.unknown ? dataBlock("Exact request", c.exact) : fold(part.req, "tool payload", [h("span", { class: "tool-name plain" }, "Exact request"), h("span", { class: "tool-note" }, c.name)], () => dataBlock("Payload", c.exact)),
  ];

  if (part.state !== "pending") {
    const failed = part.state === "approved" ? resultError(part.result) : "";
    const verdict = { denied: "Denied", expired: "Expired, not applied" }[part.state] || (failed ? "Approved, but not applied" : c.live ? "Applied" : "Approved");
    const tone = part.state === "approved" ? (failed ? "bad" : "ok") : "idle";
    return fold(part, "tool resolved", [dot(tone), h("span", { class: "tool-name plain" }, verdict), h("span", { class: `tool-note ${failed ? "t-bad" : ""}` }, failed || [heading, c.device].filter(Boolean).join("  "))], () => [detail(), part.result && dataBlock("Result", part.result)]);
  }

  const label = c.live ? "Approve & Apply" : "Approve";
  const twice = c.live && (c.blind || c.noop);
  const resting = c.failed ? "" : c.unknown ? "Review the exact request below before approving."
    : c.live ? (c.noop ? "Approving sends the request, but changes no fields." : "Approving changes the device.") : "Preview only. No device changes.";
  const asking = c.noop ? "Confirm to send a request that changes nothing." : "Confirm to change the device without a diff.";
  const effect = h("span", { class: "approval-effect", role: "status" });
  const problem = h("div", {});
  let armedAt = 0;
  let sending = false;
  let timer;
  const arm = (on) => {
    clearTimeout(timer);
    armedAt = on ? Date.now() : 0;
    approve.classList.toggle("is-armed", on);
    approve.replaceChildren(on ? (c.noop ? "Apply anyway" : "Apply without diff") : label);
    effect.textContent = on ? asking : resting;
    if (on) timer = setTimeout(() => { if (!sending) arm(false); }, ARMED_MS);
  };
  const act = async (approved) => {
    sending = true;
    approve.disabled = deny.disabled = true;
    try {
      await answer(part.id, approved);
    } catch (e) {
      approve.disabled = deny.disabled = false;
      arm(false);
      problem.replaceChildren(errorLine(`Not sent. ${e.message}`));
    }
    sending = false;
  };
  const deny = button("Deny", () => act(false), { class: "btn-line" });
  // Without a diff, or with an empty one, approving takes two separate clicks. A double-click or a held key counts as one.
  const approve = button(label, () => {
    if (twice && !armedAt) return arm(true);
    if (twice && Date.now() - armedAt < DOUBLE_CLICK_MS) return;
    act(true);
  }, { class: twice || c.unknown ? "btn-line" : "btn-solid", disabled: Boolean(c.failed), data: { approve: "" } });
  approve.addEventListener("keydown", (e) => {
    if (e.repeat && (e.key === "Enter" || e.key === " ")) e.preventDefault();
    if (e.key === "Escape" && armedAt) { e.preventDefault(); arm(false); }
  });
  approve.addEventListener("blur", () => { if (armedAt && !sending) arm(false); });
  arm(false);
  const warning = c.blind ? ["No diff available.", c.why] : c.noop ? ["No field changes detected.", c.emptyUpdate ? "The request sets no fields." : "The live object already has these values."] : null;
  const card = h("section", { class: `approval ${c.risky ? "risky" : ""}`, "aria-label": "Approval needed", data: { approval: part.id } },
    h("div", { class: "approval-head" },
      icon("shield"),
      h("strong", {}, "Approval needed"),
      h("span", { class: "badges" },
        c.unknown && h("span", { class: "badge badge-warn" }, "Effect unknown"),
        c.previewed && h("span", { class: "badge" }, "Preview"),
        c.live && h("span", { class: "badge badge-warn" }, "Live change"),
        c.risky && h("span", { class: "badge badge-bad" }, "High risk"))),
    h("p", { class: "approval-what" }, h("code", {}, heading)),
    h("p", { class: "approval-where" }, [c.device && `on ${c.device}`, c.scope && `${c.input.adom ? "ADOM" : "VDOM"} ${c.scope}`].filter(Boolean).join(", "), c.impact && `${c.device ? ". " : ""}${c.impact}`),
    c.unknown && effect,
    detail(),
    problem,
    c.failed ? errorLine(`Preview failed: ${c.failed} Nothing to approve until a preview works.`) : warning && h("div", { class: "notice", role: "note" }, icon("alert"), h("span", { class: "notice-text" }, h("strong", {}, warning[0]), ` ${warning[1]}`)),
    h("div", { class: "approval-actions" }, !c.unknown && effect, deny, approve));
  return card;
}

const renderPart = (part) => {
  if (part.type === "text") return markdown(part.text);
  if (part.type === "thought") return thoughtRow(part);
  if (part.type === "tool") return toolRow(part);
  if (part.type === "plan") return planBlock(part);
  if (part.type === "approval") return approvalCard(part);
  return h("p", { class: "note" }, dot(part.tone === "error" ? "bad" : "warn"), part.text);
};

// ---- Turns ----

function userTurn(m) {
  const body = h("div", { class: "bubble" });
  const bits = m.text.split(/((?:^|\s)[/@][a-z0-9][\w-]*)/i).map((s) => {
    const token = s.trim().slice(1);
    const known = /^\s*[/@]/.test(s) && (S.skills.some((k) => k.id === token) || devices().some((d) => d.id === token));
    return known ? [s.match(/^\s*/)[0], h("span", { class: "ref" }, s.trim())] : s;
  });
  body.append(h("div", { class: "bubble-text" }, bits),
    ...(m.attachments || []).map((a) => h("details", { class: "attached" }, h("summary", {}, icon(a.masked ? "shield-check" : "doc", "ico-sm"), a.name), h("pre", { tabindex: "0" }, a.text))));
  const sent = h("div", { class: "sent-as", hidden: true }, dataBlock("Sent to the engine", m.sent || ""));
  const maskNote = m.masked && h("button", {
    type: "button", class: "meta-btn", "aria-expanded": "false", disabled: !m.sent, title: m.sent ? "Show exactly what was sent" : "Checked on this machine. The text was sent as typed.",
    onclick: (e) => { sent.hidden = !sent.hidden; e.currentTarget.setAttribute("aria-expanded", String(!sent.hidden)); },
  }, icon("shield-check", "ico-sm"), m.count ? `${m.count} masked` : "Nothing to mask");
  return h("article", { class: "turn user", "aria-label": "You" }, body, sent,
    h("div", { class: "meta" }, h("time", { class: "quiet", title: new Date(m.at).toLocaleString() }, ago(m.at)), copyButton(() => m.text, "Copy message"), maskNote));
}

export const messageText = (m) => m.parts.filter((p) => p.type === "text").map((p) => p.text).join("\n\n");

const artifactCard = (a) => h("button", { type: "button", class: "artifact-card", onclick: () => openArtifact(a.id) },
  icon("doc"), h("span", { class: "artifact-card-text" }, h("strong", {}, a.title), h("span", {}, `Version ${a.versions?.length || 1}`)), icon("chev", "ico-sm"));

// Saving again from the same chat under the same title adds a version instead of a copy.
export async function saveAsArtifact(content, fallbackTitle, source = {}) {
  const heading = content.match(/^#{1,3}\s+(.+)$/m)?.[1]?.replace(/[*_`]/g, "").trim();
  const title = (heading || fallbackTitle || "Untitled").slice(0, 80);
  const old = source.threadId && S.artifacts.find((a) => a.threadId === source.threadId && a.title === title);
  const version = { content, at: Date.now() };
  const artifact = old ? { ...old, content, versions: [...(old.versions || []), version] } : { id: uid("a"), title, content, versions: [version], createdAt: Date.now(), ...source };
  try {
    await api.saveArtifact(artifact);
  } catch (e) {
    toast(`Artifact not saved. ${e.message}`, "bad");
    return null;
  }
  artifact.updatedAt = Date.now();
  S.artifacts = [artifact, ...S.artifacts.filter((a) => a.id !== artifact.id)];
  emit("artifacts");
  return artifact;
}

const TOOL_GROUP = 5;

class AssistantTurn {
  constructor(m, thread) {
    this.m = m;
    this.thread = thread;
    this.nodes = new Map();
    this.body = h("div", { class: "parts" });
    this.foot = h("div", { class: "turn-foot" });
    this.el = h("article", { class: "turn agent", "aria-label": "Agent" }, this.body, this.foot);
  }

  sync() {
    const { m } = this;
    const running = S.run?.msg === m;
    let after = null;
    for (const part of m.parts) {
      const seen = this.nodes.get(part);
      let node = seen?.node;
      if (!seen || seen.rev !== rev(part)) {
        node = renderPart(part);
        if (seen) seen.node.replaceWith(node);
        else if (after) after.after(node);
        else this.body.prepend(node);
        this.nodes.set(part, { node, rev: rev(part) });
      }
      after = node;
    }
    if (!running) this.group();
    const key = [running, m.endedAt, m.error, (m.artifacts || []).map((id) => S.artifacts.find((a) => a.id === id)?.versions?.length), this.thread.messages.at(-1) === m].join("|");
    if (key !== this.key) {
      this.key = key;
      this.foot.replaceChildren(...this.footer(running));
    }
  }

  // Long tool runs fold into one row once the turn is over.
  group() {
    if (this.grouped) return;
    this.grouped = true;
    let bucket = [];
    const flush = () => {
      if (bucket.length > TOOL_GROUP) {
        const failed = bucket.filter((n) => n.querySelector(":scope > summary > .dot-bad")).length;
        const wrap = h("details", { class: "tool tool-group" }, h("summary", {}, dot(failed ? "bad" : "ok"), h("span", { class: "tool-name plain" }, `${bucket.length} tool calls`), h("span", { class: "tool-note" }, failed ? `${failed} failed` : ""), icon("chev", "ico-sm flip-open")), h("div", { class: "fold-group" }));
        bucket[0].before(wrap);
        wrap.lastChild.append(...bucket);
      }
      bucket = [];
    };
    for (const part of this.m.parts) {
      if (part.type === "tool" || part.type === "thought") bucket.push(this.nodes.get(part).node);
      else flush();
    }
    flush();
  }

  footer(running) {
    const { m, thread } = this;
    if (running) return [];
    const text = messageText(m);
    const cards = (m.artifacts || []).map((id) => S.artifacts.find((a) => a.id === id)).filter(Boolean).map(artifactCard);
    const last = thread.messages.at(-1) === m;
    const save = iconButton("doc", "Save as artifact", async () => {
      const a = await saveAsArtifact(text, thread.title, { threadId: thread.id });
      if (!a) return;
      m.artifacts = [...new Set([...(m.artifacts || []), a.id])];
      saveThread(thread, true);
      emit("thread");
      openArtifact(a.id);
    });
    return [
      m.error && h("div", { class: "turn-error", role: "alert" }, icon("alert"), h("span", {}, m.error), last && button("Retry", () => retry(thread, m), { class: "btn-sm btn-line" })),
      m.stopped && h("p", { class: "note" }, m.stopped),
      ...cards,
      h("div", { class: `meta ${last ? "meta-on" : ""}` },
        text && copyButton(() => text, "Copy reply"), text && save,
        last && !m.error && iconButton("retry", "Run again", () => retry(thread, m)),
        h("span", { class: "quiet" }, [ENGINES[m.harness]?.name, m.endedAt && secs(m.endedAt - m.at), m.tokens && `${compact(m.tokens)} tokens`].filter(Boolean).join(", "))),
    ].filter(Boolean);
  }
}

// ---- Stream ----

export function chatPane(composer) {
  const headline = h("p", { class: "headline" });
  const list = h("div", { class: "stream" });
  const working = h("div", { class: "working", role: "status", hidden: true }, dot("busy"), h("span", { class: "working-text" }), h("span", { class: "working-time" }));
  const orphans = h("div", { class: "stream orphans" });
  const scroller = h("div", { class: "scroller", tabindex: "-1" }, list, orphans, working);
  const jump = h("button", { type: "button", class: "jump", hidden: true, onclick: () => jumpTo() });
  let jumpTo = () => {};
  const hero = h("div", { class: "hero" }, headline);
  const body = h("div", { class: "chat-body" }, scroller, hero, h("div", { class: "dock" }, h("div", { class: "dock-column" }, jump, composer, starterRow())));
  const root = h("main", { class: "pane chat", id: "chat" }, topbar(), body);

  let turns = new Map();
  let stuck = true;
  const bottom = (smooth) => {
    stuck = true;
    scroller.scrollTo({ top: scroller.scrollHeight, behavior: smooth ? "smooth" : "instant" });
  };
  const drawJump = () => {
    // When no open approval is in view, point to the nearest one, in the direction it is in.
    const box = scroller.getBoundingClientRect();
    const open = [...scroller.querySelectorAll(".approval")].map((card) => {
      const r = card.getBoundingClientRect();
      return { card, away: r.bottom < box.top + r.height / 2 ? -1 : r.top > box.bottom - r.height / 2 ? 1 : 0, gap: Math.max(box.top - r.bottom, r.top - box.bottom) };
    }).sort((a, b) => a.gap - b.gap);
    const { card, away } = (!open.some((a) => !a.away) && open[0]) || {};
    jump.hidden = !S.thread.messages.length || (stuck && !away);
    const look = String(away || 0);
    if (jump.dataset.away !== look) {
      jump.dataset.away = look;
      jump.className = away ? "jump jump-approval" : "jump";
      jump.title = away ? "Go to the approval" : "Jump to latest";
      jump.setAttribute("aria-label", away ? "Approval needed. Go to it" : "Jump to latest");
      jump.replaceChildren(icon("down", `ico-sm ${away < 0 ? "up" : ""}`), ...(away ? ["Approval needed"] : []));
    }
    jumpTo = away ? () => { stuck = false; card.scrollIntoView({ block: "center", behavior: "smooth" }); } : () => bottom(true);
  };
  scroller.addEventListener("scroll", () => {
    stuck = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
    drawJump();
  }, { passive: true });
  new ResizeObserver(() => {
    // The dock follows the scroller's gutters, so text and composer share their edges.
    const lane = scroller.offsetWidth - scroller.clientWidth;
    const start = getComputedStyle(scroller).scrollbarGutter.includes("both-edges") ? lane / 2 : 0;
    body.style.setProperty("--gutter-start", `${start}px`);
    body.style.setProperty("--gutter-end", `${lane - start}px`);
    if (stuck) bottom();
  }).observe(scroller);

  const sync = () => {
    const thread = S.thread;
    const isEmpty = !thread.messages.length;
    body.classList.toggle("is-empty", isEmpty && !orphans.childElementCount);
    headline.textContent = `What should we check in ${S.projects.active_project || "this project"}?`;
    for (const [m, turn] of turns) {
      if (thread.messages.includes(m)) continue;
      (turn.el || turn).remove();
      turns.delete(m);
    }
    for (const m of thread.messages) {
      let turn = turns.get(m);
      if (!turn) {
        turn = m.role === "user" ? userTurn(m) : new AssistantTurn(m, thread);
        turns.set(m, turn);
        list.append(turn.el || turn);
      }
      turn.sync?.();
    }
    const lost = [...S.approvals.values()].filter((a) => !threadById(a.session_id));
    orphans.replaceChildren(...lost.map((req) => approvalCard({ type: "approval", id: req.permissionId, req, state: "pending" })));
    tick();
    if (stuck) bottom();
    drawJump();
  };

  const tick = () => {
    const mine = S.run?.threadId === S.thread.id;
    working.hidden = !mine;
    if (!mine) return;
    const { run } = S;
    const waiting = run.msg.parts.some((p) => p.type === "approval" && p.state === "pending") && run.harness !== "direct";
    const first = !run.msg.parts.length && run.harness !== "direct" && S.session?.harness !== run.harness;
    working.children[1].textContent = run.stopping ? "Stopping" : waiting ? "Waiting for your approval" : run.note || (first ? `Starting ${ENGINES[run.harness].name}` : "Working");
    working.children[2].textContent = secs(Math.floor((Date.now() - run.startedAt) / 1000) * 1000).replace(".0", "").replace("0 ms", "0 s");
  };
  setInterval(() => { if (S.run) tick(); }, 1000);

  let queued = false;
  on("stream", () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; sync(); });
  });
  on("open", () => {
    turns = new Map();
    list.replaceChildren();
    stuck = true;
  });
  on("thread run artifacts", sync);
  return root;
}
