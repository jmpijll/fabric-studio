// Workbench tabs: Artifacts and Skills. Both are a list that opens into an editor.
import { h, iconButton, button, confirmButton, copyButton, download } from "./dom.js";
import { markdown, stripFrontmatter } from "./markdown.js";
import { S, on, emit, toast, ago, uid, PRODUCTS } from "./state.js";
import { api } from "./api.js";
import { segmented, select, empty, openMenu, field } from "./ui.js";
import { insert, provide, openPane } from "./nav.js";
import { refresh } from "./run.js";

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "artifact";

// Editors keep unsaved text in a map, so switching tabs or rows never loses it.
function editorPane({ value, original, mode, onmode, onedit, onsave, label, strip }) {
  const area = h("textarea", { class: "input code-area", "aria-label": label, spellcheck: "false", value });
  const view = h("div", { class: "preview" });
  const paint = () => {
    area.hidden = mode === "preview";
    view.hidden = mode !== "preview";
    if (mode === "preview") view.replaceChildren(markdown(strip ? stripFrontmatter(area.value) : area.value));
  };
  area.addEventListener("input", () => onedit(area.value, area.value !== original));
  area.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") { e.preventDefault(); onsave(); }
  });
  const tabs = segmented("View", [{ value: "preview", label: "Preview" }, { value: "raw", label: "Raw" }], mode, (v) => { mode = v; onmode(v); paint(); if (v === "raw") area.focus(); });
  paint();
  return { tabs, area, view };
}

// ---- Artifacts ----

const htmlDoc = (a, content) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${h("i", {}, a.title).innerHTML}</title>
<style>:root{color-scheme:light dark}body{font:15px/1.6 Inter,system-ui,sans-serif;max-width:760px;margin:48px auto;padding:0 24px}h1{font-size:24px}h2{font-size:18px}table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}th,td{text-align:left;padding:8px 12px 8px 0;border-bottom:1px solid color-mix(in srgb,currentColor 18%,transparent);vertical-align:top}pre{overflow:auto;padding:12px 16px;border:1px solid color-mix(in srgb,currentColor 18%,transparent);border-radius:8px}code{font:13px/1.5 ui-monospace,Consolas,monospace}.code-head{display:none}</style></head>
<body>${markdown(content).innerHTML}</body></html>`;

export function artifactTab() {
  const root = h("div", { class: "tab-body" });
  const drafts = new Map();
  let mode = "preview";
  let versionAt = null;

  const save = async (a, content) => {
    const next = { ...a, content, versions: [...(a.versions || []), { content, at: Date.now() }] };
    try {
      await api.saveArtifact(next);
    } catch (e) {
      return toast(`Artifact not saved. ${e.message}`, "bad");
    }
    drafts.delete(a.id);
    versionAt = null;
    Object.assign(a, next, { updatedAt: Date.now() });
    emit("artifacts");
  };

  const create = async () => {
    const a = { id: uid("a"), title: "Untitled", content: "", versions: [{ content: "", at: Date.now() }], createdAt: Date.now(), updatedAt: Date.now() };
    try {
      await api.saveArtifact(a);
    } catch (e) {
      return toast(`Artifact not created. ${e.message}`, "bad");
    }
    S.artifacts.unshift(a);
    mode = "raw";
    open(a.id);
    root.querySelector(".title-input")?.select();
  };

  const open = (id) => { S.ui.artifact = id; versionAt = null; emit("artifacts"); };

  const drawList = () => root.replaceChildren(
    h("div", { class: "section-head pad" }, h("h2", {}, "Artifacts"), iconButton("plus", "New artifact", create, { id: "new-artifact" })),
    S.artifacts.length
      ? h("div", { class: "list" }, [...S.artifacts].sort((a, b) => b.updatedAt - a.updatedAt).map((a) => h("button", { type: "button", class: "item", onclick: () => open(a.id) },
          h("span", { class: "item-main" }, h("strong", {}, a.title), h("span", {}, `Version ${a.versions?.length || 1}`)), h("time", {}, ago(a.updatedAt)))))
      : empty("Save any reply as an artifact, or start a blank one.", button("New artifact", create, { class: "btn-line" })));

  const drawOne = (a) => {
    const versions = a.versions?.length ? a.versions : [{ content: a.content, at: a.updatedAt }];
    const index = versionAt ?? versions.length - 1;
    const latest = index === versions.length - 1;
    const original = versions[index].content;
    const value = latest ? drafts.get(a.id) ?? original : original;
    const saveBtn = button(latest ? "Save version" : "Restore", () => save(a, ed.area.value), { class: "btn-solid btn-sm", hidden: latest && value === original });
    const ed = editorPane({
      value, original, mode, label: "Artifact markdown",
      onmode: (v) => { mode = v; },
      onedit: (text, dirty) => { if (latest) { if (dirty) drafts.set(a.id, text); else drafts.delete(a.id); } saveBtn.hidden = latest && !dirty; },
      onsave: () => { if (!saveBtn.hidden) save(a, ed.area.value); },
    });
    const title = h("input", { class: "title-input", value: a.title, "aria-label": "Artifact title", maxlength: "80", onchange: async () => {
      a.title = title.value.trim() || "Untitled";
      await api.saveArtifact({ id: a.id, title: a.title }).catch((e) => toast(`Title not saved. ${e.message}`, "bad"));
      emit("artifacts");
    } });
    const exportBtn = iconButton("export", "Export", () => openMenu(exportBtn, [
      { label: "Markdown", hint: ".md", onselect: () => download(`${slug(a.title)}.md`, ed.area.value, "text/markdown") },
      { label: "HTML", hint: ".html", onselect: () => download(`${slug(a.title)}.html`, htmlDoc(a, ed.area.value), "text/html") },
    ], { align: "end" }), { "aria-haspopup": "menu", "aria-expanded": "false" });
    root.replaceChildren(
      h("div", { class: "editor-head" }, iconButton("back", "All artifacts", () => open(null)), title,
        copyButton(() => ed.area.value, "Copy markdown"), exportBtn,
        confirmButton("trash", "Delete artifact", async () => {
          try { await api.deleteArtifact(a.id); } catch (e) { return toast(`Artifact not deleted. ${e.message}`, "bad"); }
          S.artifacts = S.artifacts.filter((x) => x !== a);
          drafts.delete(a.id);
          open(null);
        })),
      h("div", { class: "editor-tools" }, ed.tabs,
        select(versions.map((v, i) => ({ value: String(i), label: `Version ${i + 1}` })).reverse(), String(index), { class: "input select select-sm", "aria-label": "Version", onchange: (e) => { versionAt = Number(e.target.value) === versions.length - 1 ? null : Number(e.target.value); draw(); } }),
        h("span", { class: "grow" }), saveBtn),
      h("div", { class: "editor-body" }, ed.area, ed.view));
  };

  const draw = () => {
    const a = S.artifacts.find((x) => x.id === S.ui.artifact);
    if (a) drawOne(a);
    else drawList();
  };
  on("artifacts", draw);
  provide({ openArtifact: (id) => { mode = "preview"; open(id); openPane("artifact"); } });
  return root;
}

// ---- Skills ----

const TEMPLATE = (name) => `---
id: ${slug(name)}
name: ${name}
products: [fortigate]
tools: [fortinet_inventory_list, fortigate_cmdb_get]
---

# ${name}

## Goal


## Procedure
1. Run \`fortinet_inventory_list\` to confirm the firmware train and VDOM.
2. Read with GET or Monitor calls before proposing a change.
3. Show the exact diff with \`dry_run=true\` and wait for approval.
`;

export function skillsTab() {
  const root = h("div", { class: "tab-body" });
  const drafts = new Map();
  let mode = "preview";
  let creating = false;

  const use = (id) => insert(`/${id} `);
  const open = (id) => { S.ui.skill = id; creating = false; emit("skills"); };

  const save = async (id, text) => {
    try {
      await api.saveSkill({ id, markdown: text });
      drafts.delete(id);
      await refresh("skills");
    } catch (e) {
      toast(`Skill not saved. ${e.message}`, "bad");
    }
  };

  const createForm = () => {
    const name = h("input", { class: "input", placeholder: "Quarterly VPN review", required: true, maxlength: "60" });
    const form = h("form", { class: "form card", onsubmit: async (e) => {
      e.preventDefault();
      const id = slug(name.value);
      if (S.skills.some((s) => s.id === id)) return toast(`A skill named ${id} already exists.`, "warn");
      await save(id, TEMPLATE(name.value.trim()));
      mode = "raw";
      open(id);
      root.querySelector(".code-area")?.focus();
    } }, field("Skill name", name), h("div", { class: "form-actions" }, button("Cancel", () => { creating = false; draw(); }), h("button", { type: "submit", class: "btn btn-solid" }, "Create")));
    queueMicrotask(() => name.focus());
    return form;
  };

  const drawList = () => root.replaceChildren(
    h("div", { class: "section-head pad" }, h("h2", {}, "Skills"), iconButton("plus", "New skill", () => { creating = true; draw(); }, { id: "new-skill" })),
    creating ? h("div", { class: "pad" }, createForm()) : "",
    S.skills.length ? h("div", { class: "list" }, S.skills.map((s) => h("div", { class: "item-row", data: { skill: s.id } },
      h("button", { type: "button", class: "item", onclick: () => { mode = "preview"; open(s.id); } },
        h("span", { class: "item-main" }, h("strong", {}, s.name), h("span", {}, s.products.map((p) => PRODUCTS[p] || p).join(", "), drafts.has(s.id) && ", unsaved edits"))),
      button("Use", () => use(s.id), { class: "btn-sm btn-line", title: `Use ${s.name} in chat` })))) : creating ? "" : empty("No skills yet.", button("New skill", () => { creating = true; draw(); }, { class: "btn-line" })));

  const drawOne = (s) => {
    const value = drafts.get(s.id) ?? s.markdown;
    const saveBtn = button("Save", () => save(s.id, ed.area.value), { class: "btn-solid btn-sm", hidden: value === s.markdown });
    const ed = editorPane({
      value, original: s.markdown, mode, label: "Skill markdown", strip: true,
      onmode: (v) => { mode = v; },
      onedit: (text, dirty) => { if (dirty) drafts.set(s.id, text); else drafts.delete(s.id); saveBtn.hidden = !dirty; },
      onsave: () => { if (!saveBtn.hidden) save(s.id, ed.area.value); },
    });
    root.replaceChildren(
      h("div", { class: "editor-head" }, iconButton("back", "All skills", () => open(null)), h("h2", { class: "editor-title", title: s.name }, s.name),
        copyButton(() => ed.area.value, "Copy markdown"),
        confirmButton("trash", "Delete skill", async () => {
          try { await api.deleteSkill(s.id); } catch (e) { return toast(`Skill not deleted. ${e.message}`, "bad"); }
          drafts.delete(s.id);
          S.ui.skill = null;
          await refresh("skills");
        })),
      h("div", { class: "editor-tools" }, ed.tabs, h("span", { class: "grow" }), saveBtn, button("Use in chat", () => use(s.id), { class: "btn-line btn-sm" })),
      h("div", { class: "editor-body" }, ed.area, ed.view));
  };

  const draw = () => {
    const s = S.skills.find((x) => x.id === S.ui.skill);
    if (s) drawOne(s);
    else drawList();
  };
  on("skills", draw);
  provide({ openSkill: (id) => { mode = "preview"; open(id); openPane("skills"); } });
  return root;
}
