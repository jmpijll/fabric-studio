// Settings dialog. Everything here is stored by POST /api/settings.
import { h, iconButton, button } from "./dom.js";
import { S, emit, toast, ENGINES, engineReady, saveThread } from "./state.js";
import { api } from "./api.js";
import { field, dot, errorLine, segmented } from "./ui.js";
import { previewTheme, themePref, THEMES } from "./theme.js";

// Split a command line on spaces, keeping "quoted parts" together.
const splitArgs = (s) => [...s.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
const joinArgs = (a) => (a || []).map((x) => (/\s/.test(x) || !x ? `"${x}"` : x)).join(" ");

export function openSettings(focus) {
  if (document.querySelector("dialog.settings")) return;
  const s = S.settings;
  const forChat = focus === "custom"; // opened by picking Custom ACP in a chat before it has a command
  let harness = s.harness; // the default for new chats
  let shown = forChat ? "custom" : harness; // whose connection fields are visible
  const f = {
    cmd: h("input", { class: "input mono", value: s.custom_acp_cmd || "", placeholder: "claude-agent-acp" }),
    args: h("input", { class: "input mono", value: joinArgs(s.custom_acp_args), placeholder: "--flag value" }),
    model: h("input", { class: "input mono", value: s.model || "", placeholder: "Engine default" }),
    base: h("input", { class: "input mono", type: "url", value: s.api_base || "", placeholder: "http://localhost:8000/v1" }),
    direct: h("input", { class: "input mono", value: s.direct_model || "", placeholder: "Model ID" }),
    key: h("input", { class: "input mono", type: "password", value: s.api_key || "", placeholder: "Optional", autocomplete: "off" }),
    mask: h("input", { type: "checkbox" }),
    words: h("input", { class: "input", value: (s.redact_words || []).join(", "), placeholder: "Contoso, HQ-Amsterdam" }),
  };
  f.mask.checked = s.mask_locally !== false;

  const extra = h("div", { class: "form-grid" });
  const drawExtra = () => extra.replaceChildren(...(shown === harness ? [] : [h("p", { class: "hint span" }, `Set up the custom agent for this chat. New chats keep using ${ENGINES[harness].name}.`)]), ...{
    opencode: [h("p", { class: "hint span" }, "OpenCode uses the model from its own configuration.")],
    omp: [h("div", { class: "span" }, field("Model", f.model))],
    direct: [h("div", { class: "span" }, field("Endpoint URL", f.base)), field("Model", f.direct), field("API key", f.key)],
    custom: [field("Command", f.cmd), field("Arguments", f.args)],
  }[shown]);
  const choices = h("div", { class: "choices", role: "radiogroup", "aria-label": "Default engine" }, Object.entries(ENGINES).map(([id, e]) => {
    const input = h("input", { type: "radio", name: "engine", value: id, checked: id === harness, onchange: () => { harness = shown = id; drawExtra(); } });
    const ready = engineReady(id);
    return h("label", { class: "choice" }, input, h("span", { class: "choice-name" }, e.name), h("span", { class: "choice-state" }, dot(ready ? "ok" : "idle"), ready ? (id === "direct" ? "Built in" : id === "custom" ? "Ready" : S.harnesses[id].version.replace(/^(opencode v|omp\/)/, "v")) : id === "custom" ? "Not set up" : "Not installed"));
  }));
  drawExtra();

  const problem = h("div", {});
  const form = h("form", { onsubmit: async (e) => {
    e.preventDefault();
    if ([harness, shown].includes("custom") && !f.cmd.value.trim()) { problem.replaceChildren(errorLine("Enter the command that starts your ACP agent.")); return f.cmd.focus(); }
    try {
      const res = await api.saveSettings({
        harness, model: f.model.value.trim(), api_base: f.base.value.trim(), direct_model: f.direct.value.trim(), api_key: f.key.value,
        custom_acp_cmd: f.cmd.value.trim(), custom_acp_args: splitArgs(f.args.value), mask_locally: f.mask.checked,
        redact_words: f.words.value.split(",").map((w) => w.trim()).filter(Boolean),
        theme: themePref(),
      });
      S.settings = res.settings;
      if (S.thread.draft) S.mask = res.settings.mask_locally;
      // An unsent chat follows the default, unless its engine was picked by hand.
      if (forChat && f.cmd.value.trim()) { S.thread.harness = "custom"; saveThread(S.thread); }
      else if (S.thread.draft && S.thread.harness === s.harness) S.thread.harness = harness;
      emit("settings", "session");
      dialog.close();
      toast("Settings saved");
    } catch (err) {
      problem.replaceChildren(errorLine(err.message));
    }
  } },
  h("header", { class: "dialog-head" }, h("h2", {}, "Settings"), iconButton("x", "Close", () => dialog.close())),
  h("div", { class: "dialog-body" },
    h("section", { class: "group" }, h("div", {}, h("h3", {}, "Default engine"), h("p", { class: "hint" }, "Used for new chats. To change one chat, use the engine menu above it.")), choices, extra),
    h("section", { class: "group" }, h("h3", {}, "Privacy"),
      h("label", { class: "check" }, f.mask, "Mask secrets, IPs, serials and emails before sending"),
      field("Also mask these words", f.words, "Separate with commas.")),
    h("section", { class: "group" }, h("h3", {}, "Theme"), segmented("Theme", THEMES, themePref(), previewTheme)),
    problem),
  h("footer", { class: "dialog-foot" }, button("Cancel", () => dialog.close()), h("button", { type: "submit", class: "btn btn-solid" }, "Save")));
  const dialog = h("dialog", { class: "dialog settings", "aria-label": "Settings", onclose: () => { dialog.remove(); previewTheme(null); }, onpointerdown: (e) => { if (e.target === dialog) dialog.close(); } }, form);
  document.body.append(dialog);
  dialog.showModal();
  (forChat ? f.cmd : choices.querySelector("input:checked"))?.focus();
}
