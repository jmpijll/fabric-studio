// Left rail: project, chats, workspace views, engine status.
import { h, icon, iconButton, confirmButton } from "./dom.js";
import { S, on, emit, toast, devices, engineStatus, ENGINES, saveThread, ago } from "./state.js";
import { api } from "./api.js";
import { openMenu, dot } from "./ui.js";
import { openThread, newChat, deleteThread, refresh } from "./run.js";
import { openPane, openPalette, openSettings, toggleTheme, toggleRail, provide, VIEWS, NEW_KEY } from "./nav.js";
import { engineMenu } from "./chat.js";
import { isDark } from "./theme.js";

const COUNTS = { fabric: () => devices().length, skills: () => S.skills.length, routines: () => S.routines.length, artifact: () => S.artifacts.length };

export async function switchProject(id) {
  try {
    await api.projects({ action: "set_active", project_id: id });
    S.tests = {};
    await refresh("devices", "thread", "settings");
  } catch (e) {
    toast(`Project not switched. ${e.message}`, "bad");
  }
}

function projectMenu(anchor) {
  const name = h("input", { class: "input", placeholder: "Project name", "aria-label": "Project name", maxlength: "40" });
  const form = h("form", { class: "menu-form", hidden: true, onsubmit: async (e) => {
    e.preventDefault();
    if (!name.value.trim()) return;
    menu.close();
    try {
      await api.projects({ action: "create_project", project_id: name.value.trim() });
      S.tests = {};
      await refresh("devices", "thread", "settings");
      openPane("fabric");
    } catch (err) {
      toast(`Project not created. ${err.message}`, "bad");
    }
  } }, name, h("button", { class: "btn btn-solid", type: "submit" }, "Create"));
  const add = h("button", { type: "button", class: "menu-item", role: "menuitem", tabindex: "-1", onclick: () => { add.hidden = true; form.hidden = false; name.focus(); } }, icon("plus"), h("span", { class: "menu-label" }, "New project"));
  const menu = openMenu(anchor, [
    ...Object.entries(S.projects.projects).map(([id, p]) => ({ label: id, hint: `${Object.keys(p.devices || {}).length} devices`, checked: id === S.projects.active_project, onselect: () => switchProject(id) })),
    { rule: true }, { node: add }, { node: form },
  ]);
  return { menu, add };
}

function threadRow(t) {
  const running = S.run?.threadId === t.id;
  const waiting = t.messages.some((m) => m.parts?.some((p) => p.type === "approval" && p.state === "pending"));
  const open = h("button", { type: "button", class: "row-main", "aria-current": t === S.thread ? "page" : null, onclick: () => openThread(t.id) },
    h("span", { class: "row-label", title: t.title }, t.title));
  const row = h("div", { class: "row thread", data: { thread: t.id, active: t === S.thread ? "1" : "" } }, open,
    h("span", { class: "row-end" }, waiting ? dot("warn", "Approval needed") : running ? dot("busy", "Running") : h("time", {}, ago(t.updatedAt || t.createdAt))),
    h("span", { class: "row-actions" },
      iconButton("pencil", `Rename ${t.title}`, () => rename(), { class: "icon-btn-sm" }),
      confirmButton("trash", `Delete ${t.title}`, () => deleteThread(t.id), { class: "icon-btn-sm" })));
  const rename = () => {
    const input = h("input", { class: "input row-input", value: t.title, "aria-label": "Chat title", maxlength: "80" });
    let done = false;
    const end = (save) => {
      if (done) return;
      done = true;
      const next = input.value.trim();
      if (save && next && next !== t.title) { t.title = next; saveThread(t, true); }
      emit("threads", "settings");
    };
    input.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Enter") end(true);
      if (e.key === "Escape") end(false);
    });
    input.addEventListener("blur", () => end(true));
    row.replaceChildren(input);
    input.select();
  };
  open.addEventListener("dblclick", rename);
  return row;
}

export function rail() {
  const projectName = h("span", { class: "project-name" });
  const project = h("button", { type: "button", class: "project", id: "project-switch", "aria-haspopup": "menu", "aria-expanded": "false", onclick: () => projectMenu(project) }, icon("mark", "mark"), projectName, icon("updown", "ico-sm"));
  provide({ newProject: () => { toggleRail(true); projectMenu(project).add.click(); } });
  const list = h("div", { class: "threads" });
  const views = h("nav", { class: "views", "aria-label": "Workspace" });
  const engine = h("button", { type: "button", class: "engine", "aria-haspopup": "menu", "aria-expanded": "false", onclick: () => engineMenu(engine, { side: "top" }) });
  const theme = iconButton("sun", "Switch theme", toggleTheme, { id: "theme-toggle" });

  const drawThreads = () => {
    // Do not pull a rename field out from under the user.
    if (list.querySelector(".row-input:focus")) return;
    const sorted = [...S.threads].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    list.replaceChildren(...sorted.map(threadRow));
  };
  const drawViews = () => views.replaceChildren(...VIEWS.map((v) => h("button", {
    type: "button", class: "row view", "aria-pressed": String(S.ui.side && S.ui.tab === v.tab), data: { view: v.tab }, onclick: () => openPane(v.tab),
  }, icon(v.icon), h("span", { class: "row-label" }, v.label), COUNTS[v.tab] && h("span", { class: "row-end" }, String(COUNTS[v.tab]())))));
  const drawFoot = () => {
    const id = S.thread.harness;
    const st = engineStatus(id);
    engine.replaceChildren(dot(st.tone), h("span", { class: "row-label" }, ENGINES[id].name), h("span", { class: "engine-state" }, st.text));
    engine.title = `Engine for this chat: ${ENGINES[id].name}. ${st.text}`;
    theme.replaceChildren(icon(isDark() ? "sun" : "moon"));
    theme.setAttribute("aria-label", isDark() ? "Use light theme" : "Use dark theme");
    theme.title = theme.getAttribute("aria-label");
  };
  on("threads", drawThreads);
  on("ui devices skills routines artifacts", drawViews);
  on("devices", () => { projectName.textContent = S.projects.active_project || "No project"; });
  on("settings session run theme", drawFoot);
  setInterval(() => { if (!document.hidden && !list.matches(":hover")) drawThreads(); }, 60_000);

  return h("aside", { class: "pane rail", id: "rail", "aria-label": "Sidebar" },
    h("div", { class: "bar rail-bar" }, project, iconButton("rail", "Hide sidebar (Ctrl+B)", () => toggleRail())),
    h("div", { class: "rail-top" },
      h("button", { type: "button", class: "row", id: "new-chat", title: "New chat (Ctrl+N in the app window, Alt+N in a browser tab)", onclick: newChat }, icon("compose"), h("span", { class: "row-label" }, "New chat"), h("kbd", {}, NEW_KEY)),
      h("button", { type: "button", class: "row", id: "open-palette", onclick: () => openPalette() }, icon("search"), h("span", { class: "row-label" }, "Search"), h("kbd", {}, "Ctrl+K"))),
    list, views,
    h("div", { class: "rail-foot" }, engine, theme, iconButton("gear", "Settings (Ctrl+,)", () => openSettings(), { id: "open-settings" })));
}
