// Small DOM helpers. All text goes through text nodes, so nothing here can inject HTML.

const SVG_NS = "http://www.w3.org/2000/svg";
const keep = (k) => k !== null && k !== undefined && k !== false && k !== "";

export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  let value;
  for (const [key, val] of Object.entries(props || {})) {
    if (val === undefined || val === null) continue;
    if (key.startsWith("aria-")) el.setAttribute(key, String(val));
    else if (val === false) continue;
    else if (key === "class") el.className = val;
    else if (key === "data") Object.assign(el.dataset, val);
    else if (key === "vars") for (const [name, v] of Object.entries(val)) el.style.setProperty(name, v);
    else if (key === "value") value = val;
    else if (key.startsWith("on")) el.addEventListener(key.slice(2), val);
    else el.setAttribute(key, val === true ? "" : String(val));
  }
  el.append(...kids.flat(Infinity).filter(keep));
  if (value !== undefined) el.value = value;
  return el;
}

export function icon(name, cls = "") {
  const el = document.createElementNS(SVG_NS, "svg");
  el.setAttribute("class", `ico ${cls}`.trim());
  el.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(SVG_NS, "use");
  use.setAttribute("href", `#i-${name}`);
  el.append(use);
  return el;
}

export function iconButton(name, label, onclick, props = {}) {
  const { class: cls = "", ...rest } = props;
  return h("button", { type: "button", class: `icon-btn ${cls}`.trim(), "aria-label": label, title: label, onclick, ...rest }, icon(name));
}

export function button(label, onclick, props = {}) {
  const { class: cls = "", icon: ic, ...rest } = props;
  return h("button", { type: "button", class: `btn ${cls}`.trim(), onclick, ...rest }, ic && icon(ic), label);
}

// First click arms the button, second click runs the action. It disarms by itself.
export function confirmButton(name, label, action, props = {}) {
  let timer;
  const btn = iconButton(name, label, (e) => {
    e.stopPropagation();
    if (btn.dataset.armed) {
      clearTimeout(timer);
      action();
      return;
    }
    btn.dataset.armed = "1";
    btn.setAttribute("aria-label", `Confirm: ${label}`);
    btn.replaceChildren("Delete?");
    timer = setTimeout(disarm, 3000);
  }, props);
  function disarm() {
    clearTimeout(timer);
    delete btn.dataset.armed;
    btn.setAttribute("aria-label", label);
    btn.replaceChildren(icon(name));
  }
  btn.addEventListener("blur", disarm);
  return btn;
}

export async function copyText(text, btn) {
  let ok = true;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    ok = false;
  }
  if (!btn || btn.dataset.busy) return ok;
  btn.dataset.busy = "1";
  const before = [...btn.childNodes];
  btn.replaceChildren(btn.classList.contains("icon-btn") ? icon(ok ? "check" : "x") : ok ? "Copied" : "Copy failed");
  setTimeout(() => {
    btn.replaceChildren(...before);
    delete btn.dataset.busy;
  }, 1400);
  return ok;
}

export const copyButton = (getText, label = "Copy") => {
  const btn = iconButton("copy", label, () => copyText(getText(), btn));
  return btn;
};

export function download(filename, text, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  h("a", { href: url, download: filename }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
