// Quiet syntax colouring: keys, strings, numbers and comments. Returns nodes, never HTML.
import { h } from "./dom.js";

const JSON_RE = /("(?:[^"\\]|\\.)*")(\s*:)?|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b|\b(?:true|false|null)\b)/g;
const CLI_RE = /(^[ \t]*#.*$)|("(?:[^"\\\n]|\\.)*")|(^[ \t]*(?:config|edit|set|unset|append|next|end|get|show|diagnose|execute|delete|move)\b)|(\b\d+(?:\.\d+)*(?:\/\d+)?\b)/gm;
const CODE_RE = /((?:#|\/\/).*$)|("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|(\b(?:resource|provider|variable|output|data|module|for|in|if|else|elif|endif|endfor|def|return|import|from|const|let|function|true|false|null|None|True|False)\b)|(\b\d+(?:\.\d+)*\b)/gm;

const paint = (code, re, pick) => {
  const out = [];
  let last = 0;
  for (const m of code.matchAll(re)) {
    if (m.index > last) out.push(code.slice(last, m.index));
    out.push(...pick(m));
    last = m.index + m[0].length;
  }
  out.push(code.slice(last));
  return out;
};
const t = (kind, text) => h("span", { class: `s-${kind}` }, text);

export function highlight(code, lang = "") {
  const l = lang.toLowerCase();
  if (code.length > 60_000) return [code];
  if (l === "json") return paint(code, JSON_RE, (m) => (m[1] ? (m[2] ? [t("key", m[1]), m[2]] : [t("str", m[1])]) : [t("num", m[3])]));
  if (l === "diff") return diffLines(code.split("\n"));
  if (/^(cli|fortios|forti\w*|conf|config|text|)$/.test(l) && /^\s*(config|edit|set|get|show|diagnose|execute)\s/m.test(code))
    return paint(code, CLI_RE, (m) => [m[1] ? t("com", m[1]) : m[2] ? t("str", m[2]) : m[3] ? t("key", m[3]) : t("num", m[4])]);
  if (!l || l === "text") return [code];
  return paint(code, CODE_RE, (m) => [m[1] ? t("com", m[1]) : m[2] ? t("str", m[2]) : m[3] ? t("key", m[3]) : t("num", m[4])]);
}

export const diffLines = (lines) =>
  lines.map((line) => h("span", { class: `dl ${line.startsWith("+") ? "dl-add" : line.startsWith("-") ? "dl-del" : line.startsWith("~ ") ? "dl-mod" : ""}`.trim() }, line || " "));

export const jsonNodes = (value) => highlight(typeof value === "string" ? value : JSON.stringify(value, null, 2), "json");
