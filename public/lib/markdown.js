// Markdown to DOM nodes. Raw HTML in the source is shown as text, and only http(s) and mailto links are made clickable.
import { h, copyText } from "./dom.js";
import { highlight } from "./highlight.js";

const INLINE = new RegExp(
  [
    "(?<tick>`+)(?<code>[\\s\\S]*?[^`])\\k<tick>(?!`)",
    "\\*\\*(?<bold>[\\s\\S]+?)\\*\\*(?!\\*)",
    "(?<!\\w)__(?<bold2>[^_]+)__(?!\\w)",
    "~~(?<strike>[\\s\\S]+?)~~",
    "(?<![*\\w])\\*(?<em>[^*\\s](?:[^*]*[^*\\s])?)\\*(?!\\w)",
    "(?<!\\w)_(?<em2>[^_\\s](?:[^_]*[^_\\s])?)_(?!\\w)",
    "\\[(?<label>[^\\]]+)\\]\\((?<href>[^)\\s]+)\\)",
    "(?<url>https?:\\/\\/[^\\s<>`\\]]+)",
    "\\\\(?<esc>[\\\\`*_{}\\[\\]()#+.!|~>-])",
    "(?<br><br\\s*\\/?>)",
  ].join("|"),
  "g",
);

function link(href, kids) {
  if (!/^(https?:|mailto:)/i.test(href)) return h("span", {}, kids);
  return h("a", { href, target: "_blank", rel: "noopener noreferrer" }, kids);
}

export function inline(text) {
  const out = [];
  let last = 0;
  for (const m of String(text).matchAll(INLINE)) {
    const g = m.groups;
    if (m.index > last) out.push(text.slice(last, m.index));
    last = m.index + m[0].length;
    if (g.code !== undefined) out.push(h("code", {}, g.code.trim() || g.code));
    else if (g.bold || g.bold2) out.push(h("strong", {}, inline(g.bold || g.bold2)));
    else if (g.strike) out.push(h("del", {}, inline(g.strike)));
    else if (g.em || g.em2) out.push(h("em", {}, inline(g.em || g.em2)));
    else if (g.label) out.push(link(g.href, inline(g.label)));
    else if (g.url) {
      const url = g.url.replace(/[).,;:!?'"]+$/, "");
      out.push(link(url, url), g.url.slice(url.length));
    } else if (g.esc) out.push(g.esc);
    else out.push(h("br"));
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function codeBlock(code, lang = "") {
  const btn = h("button", { type: "button", class: "code-copy", onclick: () => copyText(code, btn) }, "Copy");
  return h("div", { class: "code-block" },
    h("div", { class: "code-head" }, h("span", {}, lang || "text"), btn),
    h("pre", { tabindex: "0" }, h("code", {}, highlight(code, lang))));
}

function splitRow(line) {
  const cells = [];
  let cell = "";
  let inCode = false;
  const src = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  for (let i = 0; i < src.length; i++) {
    if (src[i] === "\\" && src[i + 1] === "|") { cell += "|"; i++; continue; }
    if (src[i] === "`") inCode = !inCode;
    if (src[i] === "|" && !inCode) { cells.push(cell.trim()); cell = ""; } else cell += src[i];
  }
  cells.push(cell.trim());
  return cells;
}

const RE_FENCE = /^\s{0,3}(`{3,}|~{3,})\s*([\w+#.-]*)/;
const RE_HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RE_HR = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const RE_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;
const RE_TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const isTable = (a, b) => Boolean(a?.includes("|") && b?.includes("|") && RE_TABLE_RULE.test(b));
const startsBlock = (line, next) =>
  RE_FENCE.test(line) || RE_HEADING.test(line) || RE_HR.test(line) || RE_ITEM.test(line) || /^\s{0,3}>/.test(line) || isTable(line, next);

function table(lines, start) {
  const head = splitRow(lines[start]);
  const align = splitRow(lines[start + 1]).map((c) => (/^:-+:$/.test(c) ? "center" : /-:$/.test(c) ? "right" : null));
  const cell = (tag, text, i) => h(tag, align[i] ? { class: `ta-${align[i]}` } : {}, inline(text ?? ""));
  let i = start + 2;
  const rows = [];
  while (i < lines.length && lines[i].trim() && lines[i].includes("|")) rows.push(splitRow(lines[i++]));
  const node = h("div", { class: "table-wrap", tabindex: "0" },
    h("table", {},
      h("thead", {}, h("tr", {}, head.map((c, k) => cell("th", c, k)))),
      h("tbody", {}, rows.map((r) => h("tr", {}, head.map((_, k) => cell("td", r[k], k)))))));
  return [node, i];
}

function list(lines, start) {
  const first = lines[start].match(RE_ITEM);
  const ordered = /\d/.test(first[2]);
  const base = first[1].length;
  const items = [];
  let i = start;
  while (i < lines.length) {
    const m = lines[i].match(RE_ITEM);
    if (!m || m[1].length > base + 1 || m[1].length < base || /\d/.test(m[2]) !== ordered) break;
    const width = base + m[2].length + 1;
    const body = [m[3]];
    i++;
    while (i < lines.length) {
      const line = lines[i];
      const lead = line.length - line.trimStart().length;
      if (!line.trim()) {
        const next = lines[i + 1];
        if (next?.trim() && next.length - next.trimStart().length > base + 1) { body.push(""); i++; continue; }
        break;
      }
      if (lead <= base + 1 && startsBlock(line, lines[i + 1])) break;
      body.push(line.slice(Math.min(lead, width)));
      i++;
    }
    const task = body[0].match(/^\[([ xX])\]\s+(.*)$/);
    if (task) body[0] = task[2];
    const blocks = parse(body);
    if (blocks[0]?.tagName === "P") blocks.splice(0, 1, ...blocks[0].childNodes);
    const box = task && h("input", { type: "checkbox", disabled: true, checked: task[1] !== " ", "aria-label": task[1] !== " " ? "Done" : "Not done" });
    items.push(h("li", task ? { class: "task" } : {}, box, blocks));
    while (i < lines.length && !lines[i].trim() && RE_ITEM.test(lines[i + 1] || "")) i++;
  }
  const startNo = ordered ? Number.parseInt(first[2], 10) : 1;
  return [h(ordered ? "ol" : "ul", ordered && startNo !== 1 ? { start: startNo } : {}, items), i];
}

function parse(lines) {
  const out = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    const fence = line.match(RE_FENCE);
    if (fence) {
      const code = [];
      i++;
      while (i < lines.length && !(lines[i].trim().startsWith(fence[1]) && !lines[i].trim().replaceAll(fence[1][0], ""))) code.push(lines[i++]);
      i++;
      out.push(codeBlock(code.join("\n"), fence[2]));
      continue;
    }
    const heading = line.match(RE_HEADING);
    if (heading) { out.push(h(`h${heading[1].length}`, {}, inline(heading[2]))); i++; continue; }
    if (RE_HR.test(line)) { out.push(h("hr")); i++; continue; }
    if (isTable(line, lines[i + 1])) { const [n, next] = table(lines, i); out.push(n); i = next; continue; }
    if (/^\s{0,3}>/.test(line)) {
      const quote = [];
      while (i < lines.length && /^\s{0,3}>/.test(lines[i])) quote.push(lines[i++].replace(/^\s{0,3}>\s?/, ""));
      out.push(h("blockquote", {}, parse(quote)));
      continue;
    }
    if (RE_ITEM.test(line)) { const [n, next] = list(lines, i); out.push(n); i = next; continue; }
    const para = [line.trim()];
    i++;
    while (i < lines.length && lines[i].trim() && !startsBlock(lines[i], lines[i + 1])) para.push(lines[i++].trim());
    out.push(h("p", {}, inline(para.join("\n"))));
  }
  return out;
}

export function markdown(text) {
  return h("div", { class: "md" }, parse(String(text ?? "").replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n")));
}

export const stripFrontmatter = (text) => String(text).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
