// Navigation verbs shared by every view. app.js supplies the implementations, which avoids import cycles.
const impl = {};

// The five workbench views. The sidebar and the workbench tabs both read this list.
export const VIEWS = [
  { tab: "fabric", label: "Devices", icon: "device" },
  { tab: "skills", label: "Skills", icon: "skill" },
  { tab: "routines", label: "Routines", icon: "clock" },
  { tab: "artifact", label: "Artifacts", icon: "doc" },
  { tab: "lab", label: "Lab", icon: "lab" },
];

// Chrome keeps Ctrl+N for itself in a normal tab, so show the shortcut that works in this window.
export const NEW_KEY = matchMedia("(display-mode: standalone), (display-mode: minimal-ui)").matches ? "Ctrl+N" : "Alt+N";

export const provide = (fns) => Object.assign(impl, fns);
const verb = (name) => (...args) => impl[name](...args);

export const openPane = verb("openPane");
export const toggleRail = verb("toggleRail");
export const toggleSide = verb("toggleSide");
export const openArtifact = verb("openArtifact");
export const openSkill = verb("openSkill");
export const openSettings = verb("openSettings");
export const openPalette = verb("openPalette");
export const addDevice = verb("addDevice");
export const insert = verb("insert"); // put text in the composer
export const attach = verb("attach"); // add a context chip to the composer
export const toggleTheme = verb("toggleTheme");
export const newProject = verb("newProject");
