// Theme preference: system, dark or light. The page itself is always dark or light.
import { S, emit, toast } from "./state.js";
import { api } from "./api.js";

const osDark = matchMedia("(prefers-color-scheme: dark)");

export const THEMES = [{ value: "system", label: "System" }, { value: "dark", label: "Dark" }, { value: "light", label: "Light" }];
let preview = null; // tried out in Settings, not saved yet
export const themePref = () => preview ?? (THEMES.some((t) => t.value === S.settings.theme) ? S.settings.theme : "dark");
export const isDark = () => document.documentElement.dataset.theme !== "light";

export function applyTheme() {
  const pref = themePref();
  document.documentElement.dataset.theme = pref === "system" ? (osDark.matches ? "dark" : "light") : pref;
  if (preview === null) try { localStorage.setItem("fortiagent.theme", pref); } catch {}
  emit("theme");
}
osDark.addEventListener("change", () => { if (themePref() === "system") applyTheme(); });

// Show a theme without saving it. Null goes back to the saved one.
export function previewTheme(theme) {
  preview = theme;
  applyTheme();
}

export function setTheme(theme) {
  S.settings.theme = theme;
  applyTheme();
  api.saveSettings({ theme }).catch((e) => toast(`Theme not saved. ${e.message}`, "bad"));
}

export const toggleTheme = () => setTheme(isDark() ? "light" : "dark");
