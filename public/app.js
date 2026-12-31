// Boot, layout and shortcuts. Each pane lives in public/lib.
import { h, icon, iconButton } from "./lib/dom.js";
import { api, connectEvents } from "./lib/api.js";
import { S, on, emit, loadUi, saveUi } from "./lib/state.js";
import { applyState, adoptThreads, onServerEvent, newChat, stop } from "./lib/run.js";
import { initToasts, arrowNav } from "./lib/ui.js";
import { applyTheme, toggleTheme } from "./lib/theme.js";
import { provide, openPalette, VIEWS } from "./lib/nav.js";
import { composer } from "./lib/composer.js";
import { chatPane } from "./lib/chat.js";
import { rail } from "./lib/rail.js";
import { fabricTab } from "./lib/fabric.js";
import { artifactTab, skillsTab } from "./lib/library.js";
import { routinesTab, labTab } from "./lib/ops.js";
import { openSettings } from "./lib/settings.js";
import { openPalette as palette } from "./lib/palette.js";

const app = document.getElementById("app");
const narrow = matchMedia("(max-width: 760px)"); // the rail becomes a drawer
const compactView = matchMedia("(max-width: 1080px)"); // the workbench becomes a drawer
const token = (name) => Number.parseInt(getComputedStyle(document.documentElement).getPropertyValue(name), 10);
const LIMITS = { rail: [200, 360, token("--w-rail")], side: [320, 720, token("--w-side")], centre: 440 }; // min, max, default
let desktop = null; // pane state to restore when the window grows again

function workbench() {
  const panels = { fabric: fabricTab(), artifact: artifactTab(), skills: skillsTab(), routines: routinesTab(), lab: labTab() };
  const tabs = h("div", { class: "tabs", role: "tablist", "aria-label": "Workbench" }, VIEWS.map(({ tab: id, label }) => h("button", {
    type: "button", role: "tab", class: "tab", id: `tab-${id}`, "aria-controls": `panel-${id}`, onclick: () => { S.ui.tab = id; emit("ui"); },
  }, label)));
  tabs.addEventListener("keydown", (e) => arrowNav(e, [...tabs.children], "Left", "Right"));
  const hosts = VIEWS.map(({ tab: id }) => h("div", { class: "panel", role: "tabpanel", id: `panel-${id}`, "aria-labelledby": `tab-${id}`, tabindex: "-1" }, panels[id]));
  on("ui", () => VIEWS.forEach(({ tab: id }, i) => {
    const active = S.ui.tab === id;
    tabs.children[i].setAttribute("aria-selected", String(active));
    tabs.children[i].tabIndex = active ? 0 : -1;
    hosts[i].hidden = !active;
  }));
  workbench.panels = panels;
  return h("aside", { class: "pane side", id: "side", "aria-label": "Workbench" },
    h("div", { class: "bar side-bar" }, tabs, iconButton("x", "Close workbench (Ctrl+J)", () => setSide(false), { class: "side-close" })), hosts);
}

// ---- Layout ----

const setRail = (v) => { S.ui.rail = v; if (v && narrow.matches) S.ui.side = false; emit("ui"); };
const setSide = (v) => { S.ui.side = v; if (v && narrow.matches) S.ui.rail = false; emit("ui"); };

function clampPanes() {
  const [rMin, rMax, rDef] = LIMITS.rail;
  const [sMin, sMax, sDef] = LIMITS.side;
  const railW = Math.min(rMax, Math.max(rMin, S.ui.railW || rDef));
  const room = innerWidth - (S.ui.rail ? railW : 0) - LIMITS.centre;
  const sideW = Math.min(sMax, Math.max(sMin, Math.min(S.ui.sideW || sDef, room)));
  app.style.setProperty("--rail-w", `${railW}px`);
  app.style.setProperty("--side-w", `${sideW}px`);
  return { railW, sideW };
}

function resizer(which) {
  const key = `${which}W`;
  const sign = which === "rail" ? 1 : -1;
  const [min, max] = LIMITS[which];
  const set = (w) => {
    S.ui[key] = Math.round(Math.min(max, Math.max(min, w)));
    el.setAttribute("aria-valuenow", String(clampPanes()[key]));
  };
  const el = h("div", {
    class: `resizer resizer-${which}`, role: "separator", tabindex: "0", "aria-orientation": "vertical", "aria-label": which === "rail" ? "Resize sidebar" : "Resize workbench",
    "aria-valuemin": min, "aria-valuemax": max,
    onpointerdown: (e) => {
      e.preventDefault();
      const from = clampPanes()[key];
      const x = e.clientX;
      el.setPointerCapture(e.pointerId);
      app.classList.add("resizing");
      const move = (ev) => set(from + sign * (ev.clientX - x));
      el.addEventListener("pointermove", move);
      el.addEventListener("lostpointercapture", () => { el.removeEventListener("pointermove", move); app.classList.remove("resizing"); saveUi(); }, { once: true });
    },
    ondblclick: () => { set(LIMITS[which][2]); saveUi(); },
    onkeydown: (e) => {
      const step = { ArrowLeft: -16, ArrowRight: 16 }[e.key];
      if (!step) return;
      e.preventDefault();
      set(clampPanes()[key] + sign * step);
      saveUi();
    },
  });
  on("ui", () => el.setAttribute("aria-valuenow", String(clampPanes()[key])));
  return el;
}

function onBreakpoint() {
  if (compactView.matches && !desktop) {
    desktop = { rail: S.ui.rail, side: S.ui.side };
    S.ui.side = false;
  }
  if (compactView.matches) S.ui.rail = !narrow.matches && desktop.rail;
  if (!compactView.matches && desktop) {
    Object.assign(S.ui, desktop);
    desktop = null;
  }
  emit("ui");
}

function drawLayout() {
  app.dataset.rail = S.ui.rail ? "open" : "closed";
  app.dataset.side = S.ui.side ? "open" : "closed";
  const drawer = (narrow.matches && S.ui.rail) || (compactView.matches && S.ui.side);
  document.getElementById("rail").inert = !S.ui.rail;
  document.getElementById("side").inert = !S.ui.side;
  document.getElementById("chat").inert = Boolean(drawer);
  app.querySelector(".scrim").hidden = !drawer;
  clampPanes();
  if (!desktop) saveUi();
}

function closeDrawer() {
  if (narrow.matches && S.ui.rail) setRail(false);
  else if (compactView.matches && S.ui.side) setSide(false);
  else return false;
  return true;
}

// ---- Shortcuts ----

function onKey(e) {
  if (e.defaultPrevented || e.isComposing) return;
  const modal = document.querySelector("dialog[open]");
  const mod = (e.ctrlKey || e.metaKey) && !e.altKey;
  const key = e.key.toLowerCase();
  if (mod && key === "k") { e.preventDefault(); return modal ? modal.classList.contains("palette") && modal.close() : openPalette(); }
  if (modal) return;
  const hit = (mod && !e.shiftKey && { n: newChat, b: () => setRail(!S.ui.rail), j: () => setSide(!S.ui.side), ",": () => openSettings() }[key])
    || (e.altKey && !e.ctrlKey && !e.metaKey && key === "n" && newChat);
  if (hit) { e.preventDefault(); return hit(); }
  if (e.key === "Escape" && !document.querySelector("[popover]:popover-open")) {
    if (closeDrawer()) return;
    if (S.run?.threadId === S.thread.id) stop();
  }
}

// ---- Boot ----

async function boot() {
  initToasts(document.getElementById("toasts"));
  loadUi();
  let state;
  try {
    state = await api.state();
  } catch (e) {
    app.replaceChildren(h("div", { class: "boot-error", role: "alert" }, icon("alert"), h("p", {}, e.message), h("button", { type: "button", class: "btn btn-solid", onclick: () => location.reload() }, "Try again")));
    return;
  }
  applyState(state);
  adoptThreads(state, location.hash.slice(1));
  S.mask = S.settings.mask_locally !== false;

  const box = composer();
  app.replaceChildren(rail(), resizer("rail"), chatPane(box), resizer("side"), workbench(), h("div", { class: "scrim", hidden: true, onclick: closeDrawer }));
  provide({
    openPane: (tab, sub) => {
      S.ui.tab = tab;
      setSide(true);
      if (sub) workbench.panels[tab].show?.(sub);
    },
    toggleRail: (v = !S.ui.rail) => setRail(v),
    toggleSide: (v = !S.ui.side) => setSide(typeof v === "boolean" ? v : !S.ui.side),
    openSettings,
    openPalette: palette,
    toggleTheme,
    insert: (text) => { closeDrawer(); box.type(text); },
    attach: (a) => { closeDrawer(); box.attach(a); },
  });

  on("ui", drawLayout);
  on("open", () => {
    if (!compactView.matches) box.focusInput();
    else if (narrow.matches && S.ui.rail) setRail(false);
  });
  if (compactView.matches) onBreakpoint();
  narrow.addEventListener("change", onBreakpoint);
  compactView.addEventListener("change", onBreakpoint);
  addEventListener("resize", clampPanes);
  document.addEventListener("keydown", onKey);
  applyTheme();
  emit("open", "ui", "devices", "skills", "routines", "artifacts", "settings", "session", "threads", "thread");
  connectEvents(onServerEvent, (online) => {
    if (S.online === online) return;
    S.online = online;
    emit("settings", "session");
  });
}

boot();
