// Docked composer: autosize, / skills, @ devices, context chips, masking toggle, send and stop.
import { h, icon, iconButton } from "./dom.js";
import { S, on, emit, devices, PRODUCTS, contextUse, compact, plural, threadById } from "./state.js";
import { send, stop, SendBlocked } from "./run.js";
import { openMenu, errorLine } from "./ui.js";
import { openPane } from "./nav.js";

const PASTE_LINES = 30;
const draftKey = () => `fortiagent.draft.${S.thread.draft ? "new" : S.thread.id}`;

export function composer() {
  let attachments = [];
  let options = [];
  let active = 0;
  let token = null;
  let sending = false;

  const input = h("textarea", {
    id: "prompt", class: "prompt", rows: "1", placeholder: "Type a task, / for skills, @ for devices…", "aria-label": "Message",
    role: "combobox", "aria-autocomplete": "list", "aria-expanded": "false", "aria-controls": "suggest", spellcheck: "false", autocomplete: "off",
  });
  const suggest = h("div", { class: "suggest", id: "suggest", role: "listbox", hidden: true });
  const chips = h("div", { class: "context-chips", hidden: true });
  const problem = h("div", { class: "composer-problem", hidden: true });
  const maskBtn = h("button", { type: "button", class: "pill mask", onclick: () => { S.mask = !S.mask; drawMask(); input.focus(); } });
  const plus = iconButton("plus", "Add context", () => openMenu(plus, [
    { label: "Mask a config snippet", icon: "shield-check", onselect: () => openPane("lab", "mask") },
    { label: "Run an MCP tool", icon: "lab", onselect: () => openPane("lab", "tools") },
    { rule: true },
    { label: "Skill", hint: "/", icon: "skill", onselect: () => type("/") },
    { label: "Device", hint: "@", icon: "device", onselect: () => type("@") },
  ], { side: "top" }), { "aria-haspopup": "menu", "aria-expanded": "false" });
  const usage = h("button", { type: "button", class: "usage", onclick: () => openPane("fabric", "context") });
  const go = h("button", { type: "button", class: "send", onclick: () => (running() ? stop() : submit()) });
  const box = h("div", { class: "composer" }, suggest, problem,
    h("div", { class: "composer-box" }, chips, input, h("div", { class: "composer-bar" }, plus, maskBtn, h("span", { class: "grow" }), usage, go)));

  const running = () => S.run?.threadId === S.thread.id;

  function drawMask() {
    maskBtn.setAttribute("aria-pressed", String(S.mask));
    maskBtn.title = S.mask ? "Secrets, IPs, serials and emails are masked on this machine before sending" : "Masking is off for this chat. Text is sent as typed.";
    maskBtn.replaceChildren(icon(S.mask ? "shield-check" : "shield-off", "ico-sm"), S.mask ? "Mask PII" : "Mask off");
  }

  function drawGo() {
    const mine = running();
    const elsewhere = S.run && !mine;
    const label = mine ? "Stop (Esc)" : elsewhere ? `Waiting for "${threadById(S.run.threadId)?.title}" to finish` : "Send (Enter)";
    go.className = `send ${mine ? "is-stop" : ""}`;
    go.disabled = mine ? S.run.stopping : sending || elsewhere || !(input.value.trim() || attachments.length);
    go.title = label;
    go.setAttribute("aria-label", label);
    go.replaceChildren(icon(mine ? "stop" : "send"));
  }

  function drawUsage() {
    const u = contextUse();
    usage.hidden = !u.total;
    usage.textContent = u.size ? `${compact(u.total)} / ${compact(u.size)}` : `${u.live ? "" : "~"}${compact(u.total)} tokens`;
    usage.title = u.live ? "Context in use, reported by the engine" : "Estimated context in this chat";
  }

  function drawChips() {
    chips.hidden = !attachments.length;
    chips.replaceChildren(...attachments.map((a) => h("span", { class: "context-chip", title: a.text.slice(0, 400) },
      icon(a.masked ? "shield-check" : "doc", "ico-sm"), h("span", { class: "context-chip-name" }, a.name),
      iconButton("x", `Remove ${a.name}`, () => { attachments = attachments.filter((x) => x !== a); drawChips(); drawGo(); input.focus(); }, { class: "icon-btn-sm" }))));
  }

  const say = (text) => {
    problem.hidden = !text;
    problem.replaceChildren(...(text ? [errorLine(text), iconButton("x", "Dismiss", () => say(""), { class: "icon-btn-sm" })] : []));
  };

  function fit() {
    if (CSS.supports("field-sizing", "content")) return;
    input.style.height = "auto";
    input.style.height = `${input.scrollHeight}px`;
  }

  function changed() {
    fit();
    drawGo();
    lookup();
    try { sessionStorage.setItem(draftKey(), input.value); } catch {}
  }

  async function submit() {
    const text = input.value.trim();
    if (sending || S.run || !(text || attachments.length)) return;
    sending = true;
    say("");
    drawGo();
    const key = draftKey();
    const kept = attachments;
    try {
      const pending = send(text, attachments);
      input.readOnly = true;
      await pending;
      input.value = "";
      attachments = attachments.filter((a) => !kept.includes(a));
      try { sessionStorage.removeItem(key); } catch {}
    } catch (e) {
      if (!(e instanceof SendBlocked)) console.error(e);
      say(e.message);
    } finally {
      sending = false;
      input.readOnly = false;
      drawChips();
      fit();
      drawGo();
      input.focus();
    }
  }

  // ---- / and @ suggestions ----

  function lookup() {
    const m = input.selectionStart === input.selectionEnd && input.value.slice(0, input.selectionStart).match(/(?:^|\s)([/@])([\w-]*)$/);
    if (!m) return closeSuggest();
    const q = m[2].toLowerCase();
    token = { start: input.selectionStart - m[2].length - 1, end: input.selectionStart, mark: m[1] };
    const all = m[1] === "/"
      ? S.skills.map((s) => ({ id: s.id, hint: s.name }))
      : devices().map((d) => ({ id: d.id, hint: `${PRODUCTS[d.product] || d.product} ${d.version}` }));
    options = all.filter((o) => o.id.toLowerCase().includes(q) || o.hint.toLowerCase().includes(q))
      .sort((a, b) => Number(b.id.startsWith(q)) - Number(a.id.startsWith(q)));
    if (!options.length) return closeSuggest();
    active = 0;
    suggest.hidden = false;
    input.setAttribute("aria-expanded", "true");
    suggest.setAttribute("aria-label", token.mark === "/" ? "Skills" : "Devices");
    suggest.replaceChildren(...options.map((o, i) => h("div", {
      class: "suggest-item", role: "option", id: `suggest-${i}`,
      onpointerdown: (e) => { e.preventDefault(); active = i; accept(); },
      onpointermove: () => { if (active !== i) { active = i; mark(); } },
    }, h("span", { class: "suggest-id" }, token.mark + o.id), h("span", { class: "suggest-hint" }, o.hint))));
    mark();
  }

  function mark() {
    [...suggest.children].forEach((el, i) => el.setAttribute("aria-selected", String(i === active)));
    suggest.children[active]?.scrollIntoView({ block: "nearest" });
    input.setAttribute("aria-activedescendant", `suggest-${active}`);
  }

  function closeSuggest() {
    suggest.hidden = true;
    input.setAttribute("aria-expanded", "false");
    input.removeAttribute("aria-activedescendant");
  }

  function accept() {
    const text = `${token.mark}${options[active].id} `;
    input.setRangeText(text, token.start, token.end, "end");
    closeSuggest();
    input.focus();
    changed();
  }

  // Insert text at the caret with a space on either side when needed.
  function type(text) {
    const at = input.selectionStart;
    const lead = at && !/\s$/.test(input.value.slice(0, at)) ? " " : "";
    input.setRangeText(lead + text, at, input.selectionEnd, "end");
    input.focus();
    changed();
  }

  input.addEventListener("input", changed);
  input.addEventListener("blur", closeSuggest);
  input.addEventListener("click", lookup);
  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (!suggest.hidden) {
      const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
      if (step) { e.preventDefault(); active = (active + step + options.length) % options.length; return mark(); }
      if (e.key === "Enter" || e.key === "Tab") { e.preventDefault(); return accept(); }
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); return closeSuggest(); }
    }
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); submit(); }
  });
  input.addEventListener("paste", (e) => {
    const text = e.clipboardData.getData("text/plain");
    const lines = text.split("\n").length;
    if (lines < PASTE_LINES) return;
    e.preventDefault();
    box.attach({ name: `Pasted text, ${plural(lines, "line")}`, text });
  });

  box.type = (text) => type(text);
  box.attach = (a) => { attachments = [...attachments, a]; drawChips(); drawGo(); input.focus(); };
  box.focusInput = () => input.focus();

  on("open", () => {
    attachments = [];
    try { input.value = sessionStorage.getItem(draftKey()) || ""; } catch { input.value = ""; }
    say("");
    closeSuggest();
    drawChips();
    drawMask();
    fit();
    drawGo();
  });
  on("run thread", drawGo);
  on("stream usage thread open", drawUsage);
  on("settings", () => { if (S.thread.draft && !sending) drawMask(); });
  return box;
}
