// Menus, toasts and small shared widgets.
import { h, icon, button } from "./dom.js";
import { setToast, PRODUCTS } from "./state.js";
import { jsonNodes } from "./highlight.js";
import { copyButton } from "./dom.js";

// items: { label, hint, icon, checked, disabled, onselect } | { heading } | { rule } | { node }
export function openMenu(anchor, items, { align = "start", wide = false, side = "bottom" } = {}) {
  if (anchor.getAttribute("aria-expanded") === "true") return;
  const rows = items.filter(Boolean).map((it) => {
    if (it.rule) return h("div", { class: "menu-rule", role: "separator" });
    if (it.heading) return h("div", { class: "menu-heading" }, it.heading);
    if (it.node) return it.node;
    return h("button", {
      type: "button",
      class: "menu-item",
      role: it.checked === undefined ? "menuitem" : "menuitemradio",
      "aria-checked": it.checked,
      disabled: it.disabled,
      tabindex: "-1",
      onclick: () => { close(); it.onselect(); },
    },
    it.icon && icon(it.icon),
    h("span", { class: "menu-text" }, h("span", { class: "menu-label" }, it.label), it.hint && h("span", { class: "menu-hint" }, it.hint)),
    it.checked && icon("check", "menu-check"));
  });
  const menu = h("div", { class: `menu ${wide ? "menu-wide" : ""}`, popover: "auto", role: "menu" }, rows);
  const close = () => menu.hidePopover();
  menu.close = close;
  menu.addEventListener("toggle", (e) => {
    if (e.newState !== "closed") return;
    anchor.setAttribute("aria-expanded", "false");
    const hadFocus = menu.contains(document.activeElement) || document.activeElement === document.body;
    menu.remove();
    if (hadFocus && anchor.isConnected) anchor.focus();
  });
  menu.addEventListener("keydown", (e) => {
    if (e.target.matches("input")) return;
    const list = [...menu.querySelectorAll(".menu-item:not(:disabled)")];
    const at = list.indexOf(document.activeElement);
    const to = { ArrowDown: (at + 1) % list.length, ArrowUp: (at - 1 + list.length) % list.length, Home: 0, End: list.length - 1 }[e.key];
    if (to !== undefined) { e.preventDefault(); list[to]?.focus(); }
    if (e.key === "Tab") close();
  });
  document.body.append(menu);
  anchor.setAttribute("aria-expanded", "true");
  menu.showPopover();
  const a = anchor.getBoundingClientRect();
  const m = menu.getBoundingClientRect();
  const gap = 4;
  const left = align === "end" ? a.right - m.width : a.left;
  const above = side === "top" ? a.top - m.height - gap >= 8 : a.bottom + gap + m.height > innerHeight - 8 && a.top - m.height - gap >= 8;
  menu.style.left = `${Math.round(Math.max(8, Math.min(left, innerWidth - m.width - 8)))}px`;
  menu.style.top = `${Math.round(above ? a.top - m.height - gap : a.bottom + gap)}px`;
  (menu.querySelector('[aria-checked="true"]') || menu.querySelector(".menu-item:not(:disabled)"))?.focus();
  return menu;
}

export function initToasts(host) {
  setToast((text, tone = "", action) => {
    const el = h("div", { class: `toast ${tone}` }, h("span", {}, text), action && button(action.label, () => { el.remove(); action.run(); }, { class: "btn-sm" }));
    host.append(el);
    while (host.children.length > 3) host.firstChild.remove();
    setTimeout(() => el.remove(), tone === "bad" ? 8000 : 4000);
  });
}

export const dot = (tone, label) => h("span", { class: `dot dot-${tone}`, role: label ? "img" : null, "aria-label": label || null });

export const field = (label, control, note) =>
  h("label", { class: "field" }, h("span", { class: "field-label" }, label), control, note && h("span", { class: "field-note" }, note));

export const select = (options, value, props = {}) =>
  h("select", { class: "input select", ...props, value }, options.map((o) => (o.group ? h("optgroup", { label: o.group }, o.options.map(opt)) : opt(o))));
const opt = (o) => h("option", { value: o.value }, o.label);

export function segmented(label, options, value, onpick) {
  const root = h("div", { class: "seg", role: "radiogroup", "aria-label": label });
  root.append(...options.map((o) => h("button", {
    type: "button", role: "radio", "aria-checked": String(o.value === value), tabindex: o.value === value ? "0" : "-1", data: { value: o.value },
    onclick: () => { root.set(o.value); onpick(o.value); },
  }, o.label)));
  root.set = (v) => {
    for (const b of root.children) {
      b.setAttribute("aria-checked", String(b.dataset.value === String(v)));
      b.tabIndex = b.dataset.value === String(v) ? 0 : -1;
    }
  };
  root.addEventListener("keydown", (e) => arrowNav(e, [...root.children], "Left", "Right"));
  return root;
}

export function arrowNav(e, list, prev, next) {
  const step = e.key === `Arrow${prev}` ? -1 : e.key === `Arrow${next}` ? 1 : 0;
  if (!step) return;
  e.preventDefault();
  const to = list[(list.indexOf(document.activeElement) + step + list.length) % list.length];
  to.focus();
  to.click();
}

export function toggle(label, checked, onchange, props = {}) {
  const el = h("button", {
    type: "button", class: "switch", role: "switch", "aria-checked": String(checked), "aria-label": label, title: props.title || label, disabled: props.disabled,
    onclick: () => {
      const next = el.getAttribute("aria-checked") !== "true";
      el.setAttribute("aria-checked", String(next));
      onchange(next);
    },
  });
  return el;
}

export const errorLine = (text) => h("p", { class: "error-line", role: "alert" }, icon("alert"), h("span", {}, text));

export const empty = (text, action) => h("div", { class: "empty" }, h("p", {}, text), action);

export function dataBlock(label, value) {
  const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  return h("div", { class: "data-block" },
    h("div", { class: "data-head" }, h("span", {}, label), copyButton(() => text, `Copy ${label.toLowerCase()}`)),
    h("pre", { tabindex: "0" }, h("code", {}, /^\s*[[{]/.test(text) ? jsonNodes(text) : text)));
}

// Raw JSON stays one click away when a table already shows the result.
export const rawFold = (value) => h("details", { class: "tool" }, h("summary", {}, h("span", { class: "tool-note" }, "Raw JSON"), icon("chev", "ico-sm flip-open")), h("div", { class: "fold-body" }, dataBlock("Response", value)));

// Known result shapes become tables. Anything else is JSON.
export function resultView(result) {
  const rows = (cols, list) => h("div", { class: "table-wrap", tabindex: "0" }, h("table", {},
    h("thead", {}, h("tr", {}, cols.map((c) => h("th", {}, c[0])))),
    h("tbody", {}, list.map((r) => h("tr", {}, cols.map((c) => h("td", { class: c[2] || null }, c[1](r))))))));
  if (Array.isArray(result?.devices) && result.devices.length) {
    return rows([
      ["Device", (d) => d.device_id, "nowrap"],
      ["Product", (d) => `${PRODUCTS[d.product] || d.product} ${d.version}`],
      ["Host", (d) => String(d.host || "").replace(/^https?:\/\//, ""), "num"],
      ["Token", (d) => h("span", { class: d.token_configured ? "t-ok" : "t-warn" }, d.token_configured ? "Set" : "Missing")],
    ], result.devices);
  }
  if (Array.isArray(result?.audit_results)) {
    return h("div", { class: "stack" }, result.audit_results.map((a) => h("div", { class: "stack" },
      h("p", { class: "audit-line" }, h("strong", {}, a.device_id), ` ${a.findings_count} findings, ${a.checks_run} checks run, ${a.checks_failed} failed`),
      a.findings?.length > 0 && rows([
        ["Severity", (f) => h("span", { class: /critical|high/i.test(f.severity) ? "t-bad" : "t-warn" }, f.severity)],
        ["Object", (f) => f.object],
        ["Finding", (f) => f.finding],
      ], a.findings),
      a.errors?.length > 0 && rows([["Endpoint", (e) => e.endpoint, "num"], ["Error", (e) => String(e.error)]], a.errors))));
  }
  return null;
}

export function resultError(result) {
  if (!result || typeof result !== "object") return "";
  if (result.error) return typeof result.error === "string" ? result.error : JSON.stringify(result.error);
  if (result.status === "blocked") return result.reason || "Blocked";
  if (result.status === "error") return result.audit_results?.flatMap((a) => a.errors || [])[0]?.error || "The tool reported an error.";
  const rpc = result.result?.[0]?.status;
  if (rpc && rpc.code) return rpc.message || `Error code ${rpc.code}`;
  return "";
}
