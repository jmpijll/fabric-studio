// Workbench tab: devices first, then context use and the engine session.
import { h, icon, iconButton, button, confirmButton, copyButton, copyText } from "./dom.js";
import { S, on, emit, toast, devices, contextUse, compact, engineStatus, modelLabel, PRODUCTS, secs, plural } from "./state.js";
import { api } from "./api.js";
import { dot, field, select, errorLine, empty } from "./ui.js";
import { insert, provide, openPane } from "./nav.js";

const host = (url) => String(url || "").replace(/^https?:\/\//, "").replace(/\/$/, "");
// Long variable names may wrap after an underscore, not in the middle of a word.
const wrappable = (name) => String(name || "").split(/(?<=_)/).flatMap((part, i) => (i ? [h("wbr"), part] : [part]));
const TOKEN_HINT = { fortigate: "FGT", fortimanager: "FMG", fortianalyzer: "FAZ", fortiswitch: "FSW", fortiap: "FAP", fortiextender: "FEX" };

export function fabricTab() {
  let editing = null; // device id, "" for a new one, null when closed
  const context = h("section", { class: "section", "aria-label": "Context" });
  const session = h("details", { class: "section session" });
  const missing = h("div", {});
  const list = h("div", { class: "device-list" });
  const formHost = h("div", {});
  const testAll = button("Test all", async (e) => {
    e.currentTarget.disabled = true;
    for (const d of devices()) await test(d.id);
    e.target.disabled = false;
  }, { class: "btn-sm" });
  const deviceSection = h("section", { class: "section device-section", "aria-label": "Devices" },
    h("div", { class: "section-head" }, h("h2", {}, "Devices"), testAll, iconButton("plus", "Add device", () => edit(""), { id: "add-device" })), missing, formHost, list);

  // ---- Context ----
  const drawContext = () => {
    const u = contextUse();
    const base = u.size || u.you + u.agent + u.tools || 1;
    const share = u.size && u.live ? [["used", u.total]] : [["you", u.you], ["agent", u.agent], ["tools", u.tools]];
    context.replaceChildren(
      h("div", { class: "section-head" }, h("h2", {}, "Context"), h("span", { class: "section-value" }, u.size ? `${compact(u.total)} of ${compact(u.size)}` : `${u.live || !u.total ? "" : "~"}${compact(u.total)} tokens`)),
      h("div", { class: "meter", role: "img", "aria-label": `Context: ${u.total} tokens` }, share.map(([k, v]) => h("span", { class: `meter-${k}`, vars: { "--share": `${Math.min(100, (v / base) * 100)}%` } }))),
      h("div", { class: "legend" }, [["you", "You", u.you], ["agent", "Agent", u.agent], ["tools", "Tools", u.tools]].map(([k, label, v]) => h("span", {}, h("i", { class: `key meter-${k}` }), label, h("b", {}, compact(v))))));
  };

  // ---- Session ----
  const drawSession = () => {
    const id = S.thread.harness;
    const st = engineStatus(id);
    const direct = id === "direct";
    const live = !direct && S.session?.harness === id && S.session.state === "connected" ? S.session : null;
    const row = (label, value, mono, copy) => value && h("div", { class: "kv" }, h("dt", {}, label), h("dd", { class: mono ? "mono" : "", title: String(value) }, value), copy && copyButton(() => String(value), `Copy ${label.toLowerCase()}`));
    const wasOpen = session.querySelector("details")?.open;
    // One line. The engine name is already in the top bar and the sidebar.
    session.replaceChildren(
      h("summary", { class: "section-head" }, h("h2", {}, "Session"), h("span", { class: "section-value" }, dot(st.tone), st.text), icon("chev", "ico-sm flip-open")),
      h("dl", { class: "kvs" },
        live?.agentInfo?.version && row("Version", live.agentInfo.version),
        row("Transport", direct ? "OpenAI-compatible API" : live ? `ACP v${live.protocolVersion} (effect-acp)` : "ACP (effect-acp)"),
        row("Model", modelLabel(id) || (live ? null : "Set by the engine")),
        direct && row("Endpoint", host(S.settings.api_base), true),
        row("Tools", `fortinet-fabric, ${S.tools.length} tools`),
        live && row("Session", live.sessionId, true, true)),
      S.log.length > 0 && !direct ? h("details", { class: "log", open: wasOpen }, h("summary", {}, `Engine log, ${S.log.length} lines`, icon("chev", "ico-sm flip-open")), h("pre", { tabindex: "0" }, S.log.slice(-60).join("\n"))) : "");
  };

  // ---- Devices ----
  async function test(id) {
    S.tests[id] = { busy: true };
    drawDevices();
    try {
      S.tests[id] = await api.testDevice(id);
    } catch (e) {
      S.tests[id] = { ok: false, error: e.message };
    }
    drawDevices();
  }

  const noToken = (d) => S.tests[d.id]?.token_configured === false;
  const outcome = (d) => {
    const t = S.tests[d.id];
    if (!t || t.busy || noToken(d)) return null; // the banner and the chip cover a missing token
    if (t.ok) return h("p", { class: "test-line t-ok" }, icon("check", "ico-sm"), h("span", {}, `Reachable, HTTP ${t.http_status}`), h("span", { class: "num" }, secs(t.latency_ms)));
    return h("p", { class: "test-line t-bad" }, icon("alert", "ico-sm"), h("span", {}, String(t.error).slice(0, 240)), t.latency_ms !== undefined && h("span", { class: "num" }, secs(t.latency_ms)));
  };
  // What we know about a token comes from a test, never from a guess.
  const flags = (d) => [
    d.verify_ssl === false && h("span", { class: "badge badge-warn", title: "The studio connects without checking this device's certificate. Edit the device to turn checking on." }, icon("shield-off", "ico-sm"), "TLS not verified"),
    noToken(d) && h("span", { class: "badge badge-warn", title: `${d.token_env} is not set on the server` }, "Token missing"),
  ].filter(Boolean);

  // One message for every missing token, with the names ready to paste.
  function drawMissing() {
    const names = [...new Set(devices().filter(noToken).map((d) => d.token_env))];
    const copy = button(names.length === 1 ? "Copy variable name" : "Copy variable names", () => copyText(names.join(", "), copy), { class: "btn-sm btn-line", title: names.join(", ") });
    missing.replaceChildren(...(names.length ? [h("div", { class: "notice", role: "status" }, icon("alert"),
      h("span", { class: "notice-text" }, `${plural(names.length, "token")} missing. Set ${names.length === 1 ? "it" : "them"} and restart the studio.`), copy)] : []));
  }

  function drawDevices() {
    const all = devices();
    testAll.hidden = !all.length;
    drawMissing();
    list.replaceChildren(...(all.length ? all.map((d) => h("article", { class: "device", data: { device: d.id } },
      h("div", { class: "device-head" },
        h("strong", {}, d.id),
        h("span", { class: "device-actions" },
          iconButton("pencil", `Edit ${d.id}`, () => edit(d.id), { class: "icon-btn-sm on-hover" }),
          confirmButton("trash", `Delete ${d.id}`, () => remove(d.id), { class: "icon-btn-sm on-hover" }),
          iconButton("at", `Mention ${d.id} in chat`, () => insert(`@${d.id} `), { class: "icon-btn-sm" }),
          button(S.tests[d.id]?.busy ? "Testing" : "Test", () => test(d.id), { class: "btn-sm btn-line", disabled: S.tests[d.id]?.busy, "aria-label": `Test ${d.id}` }))),
      h("div", { class: "device-meta" }, h("span", {}, `${PRODUCTS[d.product] || d.product} ${d.version}`), h("span", {}, host(d.host)), h("span", { class: "token" }, wrappable(d.token_env))),
      flags(d).length > 0 && h("div", { class: "device-flags" }, flags(d)),
      outcome(d))) : editing === null ? [empty("No devices in this project yet.", button("Add device", () => edit(""), { class: "btn-line" }))] : []));
  }

  async function remove(id) {
    try {
      const res = await api.projects({ action: "delete_device", device_id: id });
      S.projects = res.projects;
      delete S.tests[id];
      emit("devices");
    } catch (e) {
      toast(`Device not deleted. ${e.message}`, "bad");
    }
  }

  function edit(id, product = "fortigate") {
    editing = id;
    const d = devices().find((x) => x.id === id) || { product, version: "7.6.9", vdom: "root", adom: "root", host: "", verify_ssl: true };
    const f = {
      id: h("input", { class: "input", value: id, required: true, pattern: "[A-Za-z0-9_\\-]+", placeholder: "fgt-branch-01", readonly: Boolean(id), title: "Letters, numbers, - and _" }),
      product: select(Object.entries(PRODUCTS).map(([value, label]) => ({ value, label })), d.product),
      version: h("input", { class: "input", value: d.version, required: true, pattern: "(7\\.6|8\\.0)(\\.\\d+)?", title: "7.6.x or 8.0.x" }),
      host: h("input", { class: "input", value: d.host, required: true, type: "url", placeholder: "https://10.0.0.1" }),
      token: h("input", { class: "input", value: d.token_env || "", pattern: "[A-Za-z_][A-Za-z0-9_]*", placeholder: "FGT_BRANCH_01_TOKEN", title: "Name of an environment variable" }),
      scope: h("input", { class: "input", value: (/manager|analyzer/.test(d.product) ? d.adom : d.vdom) || "root" }),
      role: h("input", { class: "input", value: d.role || "", placeholder: "branch-firewall" }),
      ssl: h("input", { type: "checkbox" }),
    };
    f.ssl.checked = d.verify_ssl !== false; // unset means on, the same as in the MCP server
    const suggestToken = () => { f.token.placeholder = `${(f.id.value || `${TOKEN_HINT[f.product.value]}_01`).toUpperCase().replace(/[^A-Z0-9]/g, "_")}_TOKEN`; };
    f.id.addEventListener("input", suggestToken);
    f.product.addEventListener("change", suggestToken);
    suggestToken();
    const problem = h("div", {});
    const form = h("form", { class: "form card", onsubmit: async (e) => {
      e.preventDefault();
      const central = /manager|analyzer/.test(f.product.value);
      if (!id && devices().some((x) => x.id === f.id.value)) return problem.replaceChildren(errorLine(`${f.id.value} already exists in this project.`));
      try {
        const res = await api.projects({
          action: "upsert_device", device_id: f.id.value, product: f.product.value, version: f.version.value, host: f.host.value.replace(/\/$/, ""),
          token_env: f.token.value || f.token.placeholder, vdom: central ? "root" : f.scope.value, adom: central ? f.scope.value : "root", role: f.role.value, verify_ssl: f.ssl.checked,
        });
        S.projects = res.projects;
        delete S.tests[f.id.value];
        close();
        emit("devices");
      } catch (err) {
        problem.replaceChildren(errorLine(err.message));
      }
    } },
    h("div", { class: "form-grid" },
      field("Name", f.id), field("Product", f.product),
      field("Address", f.host), field("Version", f.version),
      field("Token variable", f.token), field("VDOM or ADOM", f.scope),
      field("Role", f.role), h("label", { class: "check" }, f.ssl, "Verify TLS certificate")),
    problem,
    h("div", { class: "form-actions" }, button("Cancel", close, {}), h("button", { type: "submit", class: "btn btn-solid" }, id ? "Save" : "Add device")));
    form.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } });
    formHost.replaceChildren(form);
    drawDevices();
    (id ? f.host : f.id).focus();
    form.scrollIntoView({ block: "nearest" });
  }
  function close() {
    editing = null;
    formHost.replaceChildren();
    drawDevices();
  }

  provide({ addDevice: (product) => { openPane("fabric"); edit("", product); } });
  on("stream usage thread open", drawContext);
  on("session settings run thread log", drawSession);
  on("devices", drawDevices);
  const root = h("div", { class: "tab-body" }, deviceSection, context, session);
  root.show = (what) => { if (what === "context") context.scrollIntoView({ block: "nearest" }); };
  return root;
}
