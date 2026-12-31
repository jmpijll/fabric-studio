// Workbench tabs: Routines (server-side scheduler) and Lab (MCP runner, privacy masker).
import { h, icon, iconButton, button, confirmButton, copyButton } from "./dom.js";
import { S, on, emit, toast, ago, devices, secs, plural, saveUi, toolDef } from "./state.js";
import { api, guardArgs, isPreviewTool, maskText } from "./api.js";
import { dot, field, select, toggle, errorLine, empty, dataBlock, resultView, resultError, rawFold, segmented } from "./ui.js";
import { attach, openArtifact } from "./nav.js";
import { saveAsArtifact } from "./chat.js";

const SCHEDULES = [[0, "Manual"], [15, "Every 15 min"], [60, "Hourly"], [360, "Every 6 hours"], [1440, "Daily"]];
const scheduleOptions = (current) => (SCHEDULES.some(([v]) => v === current) ? SCHEDULES : [...SCHEDULES, [current, `Every ${current} min`]]).map(([v, label]) => ({ value: String(v), label }));

const toolOptions = () => Object.entries(Object.groupBy(S.tools, (t) => t.category)).map(([group, list]) => ({ group: group[0].toUpperCase() + group.slice(1), options: list.map((t) => ({ value: t.name, label: t.name })) }));

// Required fields only: the MCP server rejects some optional fields that its schema lists.
export function templateArgs(tool) {
  const props = tool.input_schema?.properties || {};
  const pick = (product) => devices().find((d) => d.product === product)?.id || devices()[0]?.id || "";
  const product = { fortimanager: "fortimanager", fortianalyzer: "fortianalyzer", fortiswitch: "fortiswitch" }[tool.category] || "fortigate";
  const stamp = (h_) => new Date(Date.now() - h_ * 3_600_000 - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 19).replace("T", " ");
  const SAMPLE = {
    path: tool.name.includes("monitor") ? "system" : "firewall", name: tool.name.includes("monitor") ? "status" : "policy", endpoint: "firewall/policy", version: "7.6.9",
    commands: ["get system status"], url: tool.name.includes("mutate") ? "/pm/config/adom/root/obj/firewall/address" : "/dvmdb/adom/root/device",
    reason: "Pre-change checkpoint", impact_summary: "Describe the change", adom: "root", operation: "monitor_get",
  };
  const one = (key, p) => {
    if (key === "device_id") return pick(product);
    if (key === "device_ids") return [pick("fortigate")].filter(Boolean);
    if (key === "time_range") return { start: stamp(24), end: stamp(0) };
    if (key === "scope" && p.type === "array") return [{ name: pick("fortigate"), vdom: "root" }];
    if (key in SAMPLE) return SAMPLE[key];
    if (p.default !== undefined) return p.default;
    if (p.enum) return p.enum[0];
    if (p.type === "array") return p.items?.enum ? [p.items.enum[0]] : [];
    return p.type === "object" ? {} : p.type === "boolean" ? false : p.type === "integer" ? 0 : "";
  };
  const args = Object.fromEntries((tool.input_schema?.required || []).map((k) => [k, one(k, props[k] || {})]));
  if (tool.name === "fortiswitch_api") Object.assign(args, { path: "system", name: "status" });
  if (tool.name === "fortigate_cmdb_mutate") Object.assign(args, { action: "create", name: "address", payload: { name: "lab-host", subnet: "10.0.0.10 255.255.255.255" } });
  if (tool.name === "fmg_jsonrpc_mutate") args.data = { name: "lab-host", subnet: ["10.0.0.10", "255.255.255.255"] };
  return guardArgs(tool, args);
}

const pretty = (v) => JSON.stringify(v, null, 2);
const parseArgs = (text) => {
  let v;
  try { v = text.trim() ? JSON.parse(text) : {}; } catch (e) { throw new Error(`Arguments are not valid JSON. ${e.message}`); }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("Arguments must be a JSON object.");
  return v;
};
const modeBadge = (tool) => h("span", { class: "badge" }, tool.read_only ? "Read-only" : isPreviewTool(tool) ? "Preview only" : "Writes a backup");

// ---- Routines ----

export function routinesTab() {
  const root = h("div", { class: "tab-body" });
  const busy = new Set();
  const openResults = new Set();
  let editing = null; // routine id, "" for new

  const save = async (r) => {
    try {
      const res = await api.saveRoutine(r);
      S.routines = res.routines;
      emit("routines");
      return true;
    } catch (e) {
      toast(`Routine not saved. ${e.message}`, "bad");
      return false;
    }
  };

  const run = async (r) => {
    busy.add(r.id);
    draw();
    try {
      const res = await api.runRoutine(r.id);
      S.routines = S.routines.map((x) => (x.id === r.id ? res.routine : x));
      openResults.add(r.id);
    } catch (e) {
      toast(`Routine did not run. ${e.message}`, "bad");
    }
    busy.delete(r.id);
    emit("routines");
  };

  const form = (r) => {
    let tool = toolDef(r.tool) || S.tools[0];
    const name = h("input", { class: "input", value: r.name || "", required: true, maxlength: "60", placeholder: "Nightly fabric check" });
    const schedule = select(scheduleOptions(r.schedule_minutes || 0), String(r.schedule_minutes || 0));
    const args = h("textarea", { class: "input code-area code-area-sm", spellcheck: "false", "aria-label": "Arguments", value: pretty(r.args || templateArgs(tool)) });
    const badge = h("span", {}, modeBadge(tool));
    const pick = select(toolOptions(), tool.name, { onchange: () => { tool = toolDef(pick.value); args.value = pretty(templateArgs(tool)); badge.replaceChildren(modeBadge(tool)); } });
    const problem = h("div", {});
    const el = h("form", { class: "form card", onsubmit: async (e) => {
      e.preventDefault();
      let parsed;
      try { parsed = guardArgs(tool, parseArgs(args.value)); } catch (err) { return problem.replaceChildren(errorLine(err.message)); }
      const minutes = Number(schedule.value);
      const id = r.id || name.value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
      if (!r.id && S.routines.some((x) => x.id === id)) return problem.replaceChildren(errorLine("A routine with this name already exists."));
      // The server clears run history that is not sent back.
      const ok = await save({ ...r, id, name: name.value.trim(), tool: tool.name, args: parsed, schedule_minutes: minutes, enabled: minutes > 0 && (r.schedule_minutes ? Boolean(r.enabled) : true) });
      if (ok) { editing = null; draw(); }
    } },
    field("Name", name), h("div", { class: "form-grid" }, field("Tool", pick), field("Schedule", schedule)),
    h("div", { class: "field" }, h("span", { class: "field-label split" }, "Arguments", badge), args), problem,
    h("div", { class: "form-actions" }, button("Cancel", () => { editing = null; draw(); }), h("button", { type: "submit", class: "btn btn-solid" }, "Save")));
    queueMicrotask(() => name.focus());
    return el;
  };

  const card = (r) => {
    if (editing === r.id) return form(r);
    const running = busy.has(r.id);
    const timed = r.schedule_minutes > 0;
    const next = timed && r.enabled ? (r.last_run_at ? Date.parse(r.last_run_at) + r.schedule_minutes * 60_000 : Date.now()) : 0;
    const due = next - Date.now();
    const status = running ? "Running" : r.last_run_at ? r.last_summary || r.last_status : "Never run";
    return h("article", { class: "routine", data: { routine: r.id } },
      h("div", { class: "routine-head" },
        h("strong", { title: r.name }, r.name),
        h("span", { class: "device-actions" },
          iconButton("pencil", `Edit ${r.name}`, () => { editing = r.id; draw(); }, { class: "icon-btn-sm on-hover" }),
          confirmButton("trash", `Delete ${r.name}`, async () => {
            try { await api.deleteRoutine(r.id); } catch (e) { return toast(`Routine not deleted. ${e.message}`, "bad"); }
            S.routines = S.routines.filter((x) => x.id !== r.id);
            emit("routines");
          }, { class: "icon-btn-sm on-hover" }),
          button(running ? "Running" : "Run now", () => run(r), { class: "btn-sm btn-line", disabled: running, "aria-label": `Run ${r.name} now` }))),
      h("p", { class: "routine-tool" }, r.tool),
      h("div", { class: "routine-status" }, dot(running ? "busy" : r.last_status === "ok" ? "ok" : r.last_status ? "bad" : "idle"),
        h("span", { class: `routine-summary ${!running && r.last_status === "error" ? "t-bad" : ""}`, title: status }, status),
        r.last_run_at && h("time", {}, ago(Date.parse(r.last_run_at)))),
      h("div", { class: "routine-foot" },
        toggle(`Schedule ${r.name}`, timed && r.enabled, (v) => save({ ...r, enabled: v }), { disabled: !timed, title: timed ? "Run on schedule" : "Pick a schedule to turn this on" }),
        select(scheduleOptions(r.schedule_minutes || 0), String(r.schedule_minutes || 0), { class: "input select select-sm", "aria-label": `Schedule for ${r.name}`, onchange: (e) => save({ ...r, schedule_minutes: Number(e.target.value), enabled: Number(e.target.value) > 0 }) }),
        next > 0 && h("span", { class: "hint" }, due <= 60_000 ? "Next run within a minute" : `Next in ${due < 3_600_000 ? `${Math.round(due / 60_000)} min` : `${Math.round(due / 3_600_000)} h`}`),
        h("span", { class: "grow" }),
        r.last_result && h("button", { type: "button", class: "meta-btn", "aria-expanded": String(openResults.has(r.id)), onclick: () => { if (!openResults.delete(r.id)) openResults.add(r.id); draw(); } }, "Result", icon("chev", `ico-sm ${openResults.has(r.id) ? "is-open" : ""}`))),
      openResults.has(r.id) && r.last_result && (() => {
        const rv = resultView(r.last_result);
        return h("div", { class: "routine-result" }, rv || dataBlock("Result", r.last_result), rv && rawFold(r.last_result));
      })());
  };

  const draw = () => {
    if (editing !== null && root.querySelector("form")?.contains(document.activeElement) && root.dataset.editing === String(editing)) return;
    root.dataset.editing = String(editing);
    root.replaceChildren(
      h("div", { class: "section-head pad" }, h("h2", {}, "Routines"), iconButton("plus", "New routine", () => { editing = ""; draw(); }, { id: "new-routine" })),
      editing === "" ? h("div", { class: "pad" }, form({ tool: "fortinet_inventory_list" })) : "",
      S.routines.length ? h("div", { class: "cards" }, S.routines.map(card)) : editing === "" ? "" : empty("Run any read-only check on a schedule, even with this window closed.", button("New routine", () => { editing = ""; draw(); }, { class: "btn-line" })));
  };
  on("routines", draw);
  return root;
}

// ---- Lab ----

export function labTab() {
  const tools = h("div", { class: "lab" });
  const mask = h("div", { class: "lab" });
  const tabs = segmented("Lab", [{ value: "tools", label: "MCP tools" }, { value: "mask", label: "Privacy mask" }], S.ui.lab, (v) => show(v));
  const show = (v) => {
    S.ui.lab = v;
    saveUi();
    tabs.set(v);
    tools.hidden = v !== "tools";
    mask.hidden = v !== "mask";
  };

  // MCP runner
  const buildTools = () => {
    let tool = S.tools[0];
    if (!tool) return tools.replaceChildren(empty("The MCP contract has no tools."));
    const about = h("p", { class: "hint about" });
    const badge = h("span", {});
    const args = h("textarea", { class: "input code-area code-area-sm", spellcheck: "false", "aria-label": "Tool arguments" });
    const out = h("div", { class: "lab-out", "aria-live": "polite" });
    const load = () => {
      tool = toolDef(pick.value);
      about.textContent = about.title = tool.description;
      badge.replaceChildren(modeBadge(tool));
      args.value = pretty(templateArgs(tool));
      out.replaceChildren();
    };
    const pick = select(toolOptions(), tool.name, { id: "lab-tool", "aria-label": "MCP tool", onchange: load });
    const runBtn = button("Run", () => run(), { class: "btn-solid", id: "lab-run", title: "Run (Ctrl+Enter)" });
    async function run() {
      let parsed;
      try { parsed = parseArgs(args.value); } catch (e) { return out.replaceChildren(errorLine(e.message)); }
      const safe = guardArgs(tool, parsed);
      const forced = pretty(safe) !== pretty(parsed);
      if (forced) args.value = pretty(safe);
      runBtn.disabled = true;
      const { name } = tool;
      const t0 = performance.now();
      let result;
      try { result = await api.mcpCall(name, safe); } catch (e) { result = { error: e.message }; }
      runBtn.disabled = false;
      const ms = performance.now() - t0;
      const err = resultError(result);
      const text = pretty(result);
      const view = resultView(result);
      out.replaceChildren(
        h("div", { class: "lab-status" }, dot(err ? "bad" : "ok"), h("strong", {}, err ? "Failed" : safe.dry_run || safe.preview_only ? "Preview ready" : "Done"), h("span", { class: "num" }, secs(ms)), h("span", { class: "grow" }),
          button("Add to chat", () => attach({ name: `${name} result`, text }), { class: "btn-sm" }),
          iconButton("doc", "Save as artifact", async () => { const a = await saveAsArtifact(`# ${name}\n\n\`\`\`json\n${text}\n\`\`\`\n`, name); if (a) openArtifact(a.id); })),
        forced ? h("p", { class: "hint" }, "Set back to preview mode. The Lab never applies changes.") : "",
        err ? errorLine(err) : "", view || "", view ? rawFold(result) : dataBlock("Response", result));
    }
    args.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); run(); } });
    tools.replaceChildren(
      h("div", { class: "lab-pick" }, pick, badge), about,
      h("div", { class: "field" }, h("span", { class: "field-label split" }, "Arguments", button("Reset", load, { class: "btn-sm" })), args),
      h("div", { class: "form-actions" }, runBtn), out);
    load();
  };

  // Privacy masker
  const input = h("textarea", { class: "input code-area", spellcheck: "false", "aria-label": "Text to mask", placeholder: "Paste a FortiGate or FortiManager config" });
  const output = h("pre", { class: "input code-area mask-out", tabindex: "0", "aria-label": "Masked text" });
  const verdict = h("div", { class: "lab-status", "aria-live": "polite" });
  let masked = null;
  const maskBtn = button("Mask", () => runMask(), { class: "btn-solid", id: "lab-mask", title: "Mask (Ctrl+Enter)" });
  const useBtn = button("Add to chat", () => attach({ name: `Masked config, ${plural(masked.split("\n").length, "line")}`, text: masked, masked: true }), { class: "btn-line", id: "lab-mask-use" });
  const copyBtn = copyButton(() => masked || "", "Copy masked text");
  const setMasked = (text) => { masked = text; output.textContent = text || ""; useBtn.disabled = copyBtn.disabled = !text; };
  async function runMask() {
    if (!input.value.trim()) return input.focus();
    maskBtn.disabled = true;
    setMasked(null);
    try {
      const res = await maskText(input.value, S.settings.redact_words || []);
      const clean = !res.leaks.length;
      if (clean) setMasked(res.text);
      else output.textContent = res.text;
      verdict.replaceChildren(h("span", { class: `badge ${clean ? "badge-ok" : "badge-bad"}` }, plural(res.leaks.length, "leak")), h("span", { class: "hint" }, !clean ? res.leaks[0] : res.count ? `${plural(res.count, "value")} replaced` : "Nothing to mask"));
    } catch (e) {
      verdict.replaceChildren(errorLine(`Masking failed: ${e.message}`));
    }
    maskBtn.disabled = false;
  }
  input.addEventListener("input", () => { if (masked !== null) { setMasked(null); verdict.replaceChildren(); } });
  input.addEventListener("keydown", (e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); runMask(); } });
  setMasked(null);
  mask.append(
    h("div", { class: "mask-pair" },
      h("div", { class: "field" }, h("span", { class: "field-label split" }, "Original"), input),
      h("div", { class: "field" }, h("span", { class: "field-label split" }, "Masked", copyBtn), output)),
    h("div", { class: "form-actions" }, verdict, h("span", { class: "grow" }), useBtn, maskBtn));

  let known = "";
  on("skills devices", () => {
    const key = S.tools.length + devices().map((d) => d.id).join();
    if (key !== known) { known = key; buildTools(); }
  });
  const root = h("div", { class: "tab-body" }, h("div", { class: "section-head pad" }, tabs), tools, mask);
  root.show = (v) => { show(v); if (v === "mask") input.focus(); };
  show(S.ui.lab);
  return root;
}
