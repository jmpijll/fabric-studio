// Ctrl+K: one list over actions, chats, devices, skills, engines, personas, routines and artifacts.
import { h, icon, iconButton } from "./dom.js";
import { S, emit, toast, devices, persona, PRODUCTS, ENGINES, engineReady, plural } from "./state.js";
import { api } from "./api.js";
import { newChat, openThread } from "./run.js";
import { starters, runStarter, setHarness, setPersona, engineHint } from "./chat.js";
import { setTheme, themePref, isDark } from "./theme.js";
import { switchProject } from "./rail.js";
import { insert, openArtifact, openPane, openSettings, openSkill, toggleTheme, toggleSide, newProject, addDevice, NEW_KEY } from "./nav.js";

// What Enter does, shown under the list.
const VERBS = { Actions: "Run", Switch: "Show choices", Engine: "Use for this chat", Persona: "Use for this chat", Chats: "Open", Devices: "Insert in chat", Skills: "Insert in chat", Routines: "Run now", Artifacts: "Open" };
const RECENT = 6;

function entries() {
  const act = (label, ic, run, hint = "", key = "") => ({ group: "Actions", label, icon: ic, run, hint, key });
  const typed = (e) => ({ ...e, typed: true }); // only listed once you search
  const choices = (label, ic, fill, hint) => ({ group: "Switch", label, icon: ic, fill, hint, untyped: true }); // one row that searches for the rest
  const audit = starters()[0];
  return [
    act("New chat", "compose", newChat, "", NEW_KEY),
    act("Run CIS audit", "shield-check", () => runStarter(audit), audit.device?.id || "Needs a FortiGate"),
    act("Mask a config snippet", "shield", () => openPane("lab", "mask")),
    act("Run an MCP tool", "lab", () => openPane("lab", "tools"), plural(S.tools.length, "tool")),
    act("Toggle workbench", "side", () => toggleSide(), "", "Ctrl+J"),
    act("Settings", "gear", () => openSettings(), "", "Ctrl+,"),
    act("Toggle theme", isDark() ? "sun" : "moon", toggleTheme),
    themePref() !== "system" && typed(act("Use system theme", "screen", () => setTheme("system"))),
    typed(act("Add device", "device", () => addDevice())),
    typed(act("New project", "folder", () => newProject())),
    ...Object.keys(S.projects.projects).filter((id) => id !== S.projects.active_project).map((id) => typed(act(`Switch to project ${id}`, "folder", () => switchProject(id)))),
    ...[...S.threads].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).map((t, i) => ({ typed: i >= RECENT, group: "Chats", label: t.title, icon: "chat", run: () => openThread(t.id) })),
    ...devices().map((d) => ({ group: "Devices", label: d.id, hint: `${PRODUCTS[d.product] || d.product} ${d.version}`, icon: "device", run: () => insert(`@${d.id} `) })),
    ...S.skills.map((s) => ({ group: "Skills", label: s.name, hint: `/${s.id}`, icon: "skill", run: () => insert(`/${s.id} `), alt: { label: "Open skill", run: () => openSkill(s.id) } })),
    choices("Switch engine…", "engine", "switch engine ", ENGINES[S.thread.harness].name),
    choices("Switch persona…", "persona", "switch persona ", persona(S.thread.persona).name),
    ...Object.entries(ENGINES).filter(([id]) => id === "custom" || engineReady(id)).map(([id, e]) => typed({ group: "Engine", label: `Switch engine to ${e.name}`, hint: id === S.thread.harness ? "Current" : engineHint(id), words: "harness", icon: "engine", run: () => setHarness(id) })),
    ...S.personas.map((p) => typed({ group: "Persona", label: `Switch persona to ${p.name}`, hint: p.id === S.thread.persona ? "Current" : "", icon: "persona", run: () => setPersona(p.id) })),
    ...S.routines.map((r) => ({ group: "Routines", label: `Run ${r.name}`, hint: r.tool, icon: "clock", typed: true, run: async () => {
      openPane("routines");
      try {
        const res = await api.runRoutine(r.id);
        S.routines = S.routines.map((x) => (x.id === r.id ? res.routine : x));
        emit("routines");
      } catch (e) { toast(`Routine did not run. ${e.message}`, "bad"); }
    } })),
    ...S.artifacts.map((a) => ({ group: "Artifacts", label: a.title, icon: "doc", run: () => openArtifact(a.id) })),
  ].filter(Boolean);
}

// Every word must match. Matches at the start of the label rank first.
function rank(list, query) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return list.filter((e) => !e.typed);
  return list.filter((e) => !e.untyped).map((e) => {
    const label = e.label.toLowerCase();
    const all = `${label} ${(e.hint || "").toLowerCase()} ${e.group.toLowerCase()} ${e.words || ""}`;
    if (!words.every((w) => all.includes(w))) return null;
    return { e, score: (label.startsWith(words[0]) ? 0 : label.includes(words[0]) ? 1 : 2) };
  }).filter(Boolean).sort((a, b) => a.score - b.score).map((x) => x.e);
}

export function openPalette() {
  if (document.querySelector("dialog[open]")) return;
  const all = entries();
  let shown = [];
  let at = 0;
  const input = h("input", { class: "palette-input", placeholder: "Search chats, devices, skills, actions…", role: "combobox", "aria-expanded": "true", "aria-controls": "palette-list", "aria-label": "Search", autocomplete: "off", spellcheck: "false" });
  const list = h("div", { class: "palette-list", id: "palette-list", role: "listbox", "aria-label": "Results" });
  const foot = h("div", { class: "palette-foot" });
  const go = (e) => {
    if (e.fill) { input.value = e.fill; draw(); return input.focus(); }
    dialog.close();
    e.run();
  };
  const tip = (key, label) => h("span", {}, h("kbd", {}, key), label);
  const mark = () => {
    const rows = list.querySelectorAll("[role=option]");
    rows.forEach((el, i) => el.setAttribute("aria-selected", String(i === at)));
    const e = shown[at];
    foot.hidden = !e;
    if (e) foot.replaceChildren(tip("Enter", VERBS[e.group]), ...(e.alt ? [tip("Ctrl+Enter", e.alt.label)] : []));
    if (rows[at]) {
      input.setAttribute("aria-activedescendant", rows[at].id);
      if (at === 0) list.scrollTop = 0;
      else rows[at].scrollIntoView({ block: "nearest" });
    }
  };
  const draw = () => {
    const ranked = rank(all, input.value);
    const groups = Map.groupBy(ranked, (e) => e.group);
    const titled = (name) => (name === "Chats" && !input.value.trim() ? "Recent chats" : name);
    shown = [...groups.values()].flat();
    at = 0;
    let i = 0;
    list.replaceChildren(...(shown.length ? [...groups].map(([name, rows]) => h("div", { role: "group", "aria-label": titled(name) }, h("div", { class: "menu-heading" }, titled(name)), rows.map((e) => {
      const n = i++;
      return h("div", { class: "palette-item", role: "option", id: `palette-${n}`, onclick: () => go(e), onpointermove: () => { if (at !== n) { at = n; mark(); } } },
        icon(e.icon), h("span", { class: "palette-label" }, e.label), e.hint && h("span", { class: "palette-hint" }, e.hint), e.key && h("kbd", {}, e.key),
        e.alt && iconButton("pencil", `${e.alt.label} ${e.label}`, (ev) => { ev.stopPropagation(); go(e.alt); }, { class: "icon-btn-sm", tabindex: "-1" }));
    }))) : [h("p", { class: "palette-none" }, `Nothing matches "${input.value}".`)]));
    mark();
  };
  input.addEventListener("input", draw);
  input.addEventListener("keydown", (e) => {
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (step && shown.length) { e.preventDefault(); at = (at + step + shown.length) % shown.length; mark(); }
    if (e.key === "Enter" && shown[at]) { e.preventDefault(); go(((e.ctrlKey || e.metaKey) && shown[at].alt) || shown[at]); }
  });
  const dialog = h("dialog", { class: "dialog palette", "aria-label": "Command palette", onclose: () => dialog.remove(), onpointerdown: (e) => { if (e.target === dialog) dialog.close(); } },
    h("div", { class: "palette-head" }, icon("search"), input), list, foot);
  document.body.append(dialog);
  dialog.showModal();
  draw();
  input.focus();
}
