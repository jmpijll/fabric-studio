// Design system audit for FortiAgent Studio.
//   node scripts/audit_design_system.mjs [--static] [--url http://127.0.0.1:4760] [--shots DIR]
//
// Part 1 reads public/ and checks the token rules.
// Part 2 drives headless Chrome through the real app at three viewports in both themes, and as a
// phone and a tablet with a coarse pointer.
//
// The chat flow runs against the real server and the real MCP tools. Only the model is replaced, by a
// scripted local endpoint. Settings are overridden inside the test browser, so saved settings never
// change. The browser harness refuses every approval before it reaches the server, so the audit can
// only ever deny. Stress data (long names, IPv6, 56 chats) lives in the test browser and is never sent.
//
// Every record the audit creates is noted in a journal before the server sees it, and deleted at the
// end. If the server drops mid-run, the records are removed from data/ directly. If the audit itself
// is killed, the next run cleans up after it.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createHash } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC = path.join(ROOT, "public");
const arg = (name, fallback) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : fallback; };
const URL_ = arg("--url", "http://127.0.0.1:4760");
const SHOTS = arg("--shots", path.join(os.tmpdir(), "fabric-studio-audit-shots"));
const TAG = `audit-${Date.now().toString(36)}`;

const failures = [];
let checks = 0;
const check = (ok, label, detail = "") => {
  checks++;
  if (!ok) failures.push(`${label}${detail ? `\n      ${detail}` : ""}`);
  return ok;
};
const sleep = (ms) => pause(ms);

// ------------------------------------------------------------------ Part 1: static rules

const FONT_SIZES = [11, 12, 13, 14, 16, 20];
const RADII = { xs: 4, sm: 6, md: 8, lg: 12, full: 999 };
const RAW_COLOR = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb|color)\(/i;
const NAMED = /\b(?:white|black|red|green|blue|gray|grey|orange|yellow|purple|pink|silver|navy|teal|crimson|gold)\b/i;
const MUST_USE = {
  "font-size": "--fs-", "line-height": "--lh-|--h-", "font-weight": "--fw-", "font-family": "--font-|inherit", "border-radius": "--r-|^0$", "z-index": "--z-",
  "box-shadow": "--shadow-|^none$", "letter-spacing": "--track-|inherit",
};
const SPACING = /^(?:margin|padding|gap|row-gap|column-gap|inset|top|right|bottom|left)(?:-|$)/;
const JS_VARS = new Set(["--rail-w", "--side-w", "--share", "--gutter-start", "--gutter-end"]); // set at runtime by the app
const SYSTEM_FONTS = new Set(["Segoe UI", "Cascadia Mono", "Cascadia Code"]);

function declarations(css) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
  const out = [];
  for (const m of clean.matchAll(/(^|[{;\s])(--[\w-]+|[a-z-]+)\s*:\s*([^;{}]+)(?=[;}])/gm)) {
    out.push({ prop: m[2], value: m[3].trim(), line: clean.slice(0, m.index + m[1].length).split("\n").length });
  }
  return { clean, out };
}

function staticAudit() {
  const tokenCss = fs.readFileSync(path.join(PUBLIC, "tokens.css"), "utf8");
  const tokens = new Map();
  for (const d of declarations(tokenCss).out) if (d.prop.startsWith("--")) tokens.set(d.prop, [...(tokens.get(d.prop) || []), d.value]);
  const px = (name) => Number.parseFloat(tokens.get(name)?.[0]);

  for (const name of tokens.keys()) {
    const sp = name.match(/^--sp-(\d+)$/);
    if (sp) check(px(name) === sp[1] * 4, `tokens.css: ${name} must be ${sp[1] * 4}px`, tokens.get(name)[0]);
    if (name.startsWith("--sp-")) check(Boolean(sp), `tokens.css: ${name} is not a whole step on the 4px grid`);
    if (name.startsWith("--fs-")) check(FONT_SIZES.includes(px(name)), `tokens.css: ${name} is off the type scale`);
    if (/^--(lh|h)-/.test(name)) check(px(name) % 4 === 0, `tokens.css: ${name} is off the 4px grid`, tokens.get(name)[0]);
    if (name.startsWith("--r-")) check(px(name) === RADII[name.slice(4)], `tokens.css: ${name} is off the radius scale`);
  }
  // Both themes must define the same colours.
  const block = (theme) => new Set([...tokenCss.slice(tokenCss.indexOf(`[data-theme="${theme}"]`)).split("\n}")[0].matchAll(/^\s+(--[\w-]+):/gm)].map((m) => m[1]));
  const [dark, light] = [block("dark"), block("light")];
  for (const n of dark) check(light.has(n), `tokens.css: ${n} has no light value`);
  for (const n of light) check(dark.has(n), `tokens.css: ${n} has no dark value`);

  // A named font is either bundled or part of an operating system.
  const bundled = new Set([...tokenCss.matchAll(/@font-face\s*{[^}]*font-family:\s*"([^"]+)"/g)].map((m) => m[1]));
  for (const name of ["--font-sans", "--font-mono"]) for (const [, f] of tokens.get(name)[0].matchAll(/"([^"]+)"/g)) check(bundled.has(f) || SYSTEM_FONTS.has(f), `tokens.css: ${name} names "${f}", which is not bundled`);

  const used = new Set();
  const files = fs.readdirSync(PUBLIC).filter((f) => f.endsWith(".css") && f !== "tokens.css");
  for (const file of files) {
    const { clean, out } = declarations(fs.readFileSync(path.join(PUBLIC, file), "utf8"));
    for (const m of clean.matchAll(/var\((--[\w-]+)/g)) {
      used.add(m[1]);
      check(tokens.has(m[1]) || JS_VARS.has(m[1]), `${file}: ${m[1]} is not defined in tokens.css`);
    }
    for (const { prop, value, line } of out) {
      const at = `${file}:${line}  ${prop}: ${value}`;
      const bare = value.replace(/var\([^)]*\)/g, "");
      check(!RAW_COLOR.test(bare), "Raw colour outside tokens.css", at);
      if (/color|background|border|fill|stroke|shadow|outline/.test(prop)) check(!NAMED.test(bare), "Named colour outside tokens.css", at);
      check(!/\d(?:px|rem|pt)\b/.test(bare), "Raw length outside tokens.css", at);
      check(!/\d(?:ms|s)\b/.test(bare), "Raw duration outside tokens.css", at);
      // A gradient may only fade content out through a mask. It never decorates.
      check(!/gradient\(/.test(value) || (/^(?:-webkit-)?mask-image$/.test(prop) && !/(?:radial|conic|repeating-\w+)-gradient\(/.test(value)), "Gradients are only allowed in mask-image", at);
      if (MUST_USE[prop]) check(new RegExp(MUST_USE[prop]).test(value), `${prop} must use a token`, at);
      if (SPACING.test(prop)) check(!/(?:^|[\s(-])\d*\.?\d+em\b/.test(bare), "Spacing in em is off the grid", at);
    }
    // Height tokens may only set a width on a square.
    for (const [, body] of clean.matchAll(/{([^{}]*)}/g)) {
      const height = body.match(/(?:^|[;\s])height:\s*([^;]+)/)?.[1].trim();
      for (const [, prop, value] of body.matchAll(/(?:^|[;\s])((?:min-|max-)?width|flex-basis|grid-template-columns):\s*([^;]+)/g)) check(!/var\(--h-/.test(value) || value.trim() === height, `${file}: ${prop} uses a height token`, value.trim());
    }
  }
  const scripts = ["app.js", ...fs.readdirSync(path.join(PUBLIC, "lib")).map((f) => `lib/${f}`)].filter((f) => f.endsWith(".js"));
  check(scripts.length > 10 && fs.readdirSync(PUBLIC).filter((f) => f.endsWith(".js")).length === 1, "every script in public/ is covered by the static checks");
  for (const f of scripts) {
    const js = fs.readFileSync(path.join(PUBLIC, f), "utf8");
    for (const m of js.matchAll(/var\((--[\w-]+)/g)) used.add(m[1]);
    check(!/(?:inner|outer)HTML\s*\+?=(?!=)|insertAdjacentHTML|createContextualFragment|document\.write|setHTMLUnsafe/.test(js), `${f} writes raw HTML`);
    check(!/(?:["'`]|:\s*)#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})(?=["'`;\s])/i.test(js), `${f} has a hardcoded colour`, js.match(/(?:["'`]|:\s*)#(?:[0-9a-f]{3,8})(?=["'`;\s])/i)?.[0]);
    check(!/\b(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb)\(\s*[\d.]/i.test(js), `${f} has a hardcoded colour function`);
  }
  const page = fs.readFileSync(path.join(PUBLIC, "index.html"), "utf8");
  check(!/\sstyle=|<style/i.test(page), "index.html has inline styles");
  for (const m of tokenCss.matchAll(/var\((--[\w-]+)/g)) used.add(m[1]);
  for (const name of tokens.keys()) check(used.has(name), `tokens.css: ${name} is never used`);
  return tokens.size;
}

// ------------------------------------------------------------------ Part 2: browser

const CHROME = [process.env.CHROME_PATH, "C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p) => p && fs.existsSync(p));

class Cdp {
  static async open(url) {
    const c = new Cdp();
    c.ws = new WebSocket(url);
    c.seq = 0;
    c.waiting = new Map();
    c.handlers = new Map();
    c.dead = null;
    await new Promise((ok, bad) => { c.ws.onopen = ok; c.ws.onerror = bad; });
    c.ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id) {
        const w = c.waiting.get(m.id);
        c.waiting.delete(m.id);
        m.error ? w.bad(new Error(`${w.method}: ${m.error.message}`)) : w.ok(m.result);
      } else c.handlers.get(`${m.sessionId || ""}:${m.method}`)?.(m.params);
    };
    c.ws.onclose = () => c.abort(new Error("Chrome closed the connection"));
    return c;
  }
  // Every command settles: with a reply, after 45 s, or as soon as the run is aborted.
  send(method, params = {}, sessionId) {
    if (this.dead) return Promise.reject(this.dead);
    const id = ++this.seq;
    return new Promise((ok, bad) => {
      const timer = setTimeout(() => { this.waiting.delete(id); bad(new Error(`${method}: no reply from Chrome in 45 s`)); }, 45_000);
      this.waiting.set(id, { ok: (v) => { clearTimeout(timer); ok(v); }, bad: (e) => { clearTimeout(timer); bad(e); }, method });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
  abort(error) {
    if (this.dead) return;
    this.dead = error;
    for (const w of this.waiting.values()) w.bad(error);
    this.waiting.clear();
    this.ws.close();
  }
}

class Page {
  constructor(cdp, name, theme, mock) { Object.assign(this, { cdp, name, theme, mock, problems: [], failMask: false, chats: [], approvals: [], mute: false, stress: false }); }
  send(m, p) { return this.cdp.send(m, p, this.sid); }
  on(m, fn) { this.cdp.handlers.set(`${this.sid}:${m}`, fn); }

  async start(width, height, touch = false) {
    this.touch = touch;
    const { browserContextId } = await this.cdp.send("Target.createBrowserContext");
    await this.cdp.send("Browser.grantPermissions", { browserContextId, permissions: ["clipboardReadWrite", "clipboardSanitizedWrite"] });
    const { targetId } = await this.cdp.send("Target.createTarget", { url: "about:blank", browserContextId, width, height });
    ({ sessionId: this.sid } = await this.cdp.send("Target.attachToTarget", { targetId, flatten: true }));
    this.on("Runtime.exceptionThrown", (e) => this.problems.push(e.exceptionDetails.exception?.description || e.exceptionDetails.text));
    this.on("Runtime.consoleAPICalled", (e) => { if (e.type === "error" || e.type === "warning") this.problems.push(e.args.map((a) => a.value || a.description).join(" ")); });
    this.on("Log.entryAdded", ({ entry }) => { if (entry.level === "error" && !this.mute) this.problems.push(`${entry.text} ${entry.url || ""}`); });
    this.on("Fetch.requestPaused", (e) => this.intercept(e).catch(() => {}));
    await Promise.all([
      this.send("Page.enable"), this.send("Runtime.enable"), this.send("Log.enable"),
      this.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false }),
      this.send("Emulation.setFocusEmulationEnabled", { enabled: true }),
      touch && this.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 }), // makes (pointer: coarse) and (hover: none) match
      this.send("Fetch.enable", { patterns: [{ urlPattern: "*/api/state", requestStage: "Response" }, ...["settings", "anonymize", "chat", "approve", "threads*", "artifacts*", "skills*", "routines*", "projects*", "devices/test"].map((p) => ({ urlPattern: `*/api/${p}` }))] }),
    ]);
  }

  settings() { return { harness: "direct", api_base: this.mock, direct_model: "audit/scripted-model", api_key: "", mask_locally: true, redact_words: [], theme: this.theme }; }

  async intercept({ requestId, request }) {
    const route = new URL(request.url).pathname;
    const body = () => JSON.parse(request.postData || "{}");
    const reply = (code, obj) => this.send("Fetch.fulfillRequest", { requestId, responseCode: code, responseHeaders: [{ name: "Content-Type", value: "application/json" }], body: Buffer.from(JSON.stringify(obj)).toString("base64") });
    if (request.url.endsWith("/api/state")) {
      const { body: raw, base64Encoded } = await this.send("Fetch.getResponseBody", { requestId });
      const st = JSON.parse(base64Encoded ? Buffer.from(raw, "base64").toString("utf8") : raw);
      this.patched = { ...st.settings, ...this.settings(), ...this.patch };
      if (this.stress) return reply(200, (this.stress === "approvals" ? approvalState : stressState)({ ...st, settings: this.patched }));
      return reply(200, { ...st, settings: this.patched, threads: st.threads.filter((t) => t.title?.includes("(audit)") || this.keep?.has(t.id)) });
    }
    if (request.url.endsWith("/api/settings")) {
      this.patch = { ...this.patch, ...JSON.parse(request.postData || "{}") };
      return reply(200, { ok: true, settings: { ...this.patched, ...this.patch } });
    }
    if (request.url.endsWith("/api/anonymize") && this.failMask) return reply(500, { error: "simulated masking failure" });
    // The one hard rule: no approval ever leaves this browser.
    if (route === "/api/approve") {
      this.approvals.push(body());
      if (body().approved !== false) return reply(503, { error: "Blocked by the audit." });
    }
    // Invented stress records stay in the browser too.
    if (this.stress && request.method !== "GET") {
      if (route === "/api/devices/test") return reply(200, { ok: false, device_id: body().device_id, token_configured: false, latency_ms: 2, error: "not set" });
      return reply(200, { ok: true });
    }
    // Note every new record before the server can store it.
    if (request.method === "POST") {
      if (route === "/api/chat") { this.chats.push(body()); track("threads", body().session_id); }
      const kind = route.match(/^\/api\/(threads|artifacts|skills|routines)$/)?.[1];
      if (kind && !existing[kind].has(body().id)) track(kind, body().id);
    }
    return this.send("Fetch.continueRequest", { requestId });
  }

  async goto(hash = "") {
    await this.send("Page.navigate", { url: "about:blank" });
    await this.send("Page.navigate", { url: `${URL_}/${hash}` });
    await this.until(`document.querySelector("#prompt") && document.fonts.status === "loaded"`, "app did not boot");
    await this.eval(`document.fonts.ready.then(() => 1)`);
  }
  async eval(expression) {
    const r = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (r.exceptionDetails) throw new Error(`${this.name}: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}\n  in ${expression.slice(0, 160)}`);
    return r.result.value;
  }
  async until(expression, label, ms = 8000) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await this.eval(`Boolean(${expression})`).catch(() => false)) return true;
      if (this.cdp.dead) throw this.cdp.dead;
      await sleep(50);
    }
    throw new Error(`${this.name}: timed out, ${label || expression}`);
  }
  // Real pointer input at the element's centre, so covered or off-screen controls fail.
  async click(selector, text) {
    const find = `[...document.querySelectorAll(${JSON.stringify(selector)})].find((e) => e.checkVisibility() && ${text ? `e.textContent.trim().startsWith(${JSON.stringify(text)})` : "true"})`;
    await this.until(find, `nothing to click: ${selector} ${text || ""}`);
    const p = await this.eval(`(() => { const e = ${find}; e.scrollIntoView({ block: "nearest" }); const r = e.getBoundingClientRect(); const x = r.x + r.width / 2, y = r.y + r.height / 2; const hit = document.elementFromPoint(x, y); return { x, y, ok: Boolean(hit && (e.contains(hit) || hit.contains(e))), hit: hit?.outerHTML.slice(0, 120) }; })()`);
    if (!p.ok) throw new Error(`${this.name}: ${selector} ${text || ""} is covered by ${p.hit}`);
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await this.send("Input.dispatchMouseEvent", { type, x: p.x, y: p.y, button: type === "mouseMoved" ? "none" : "left", clickCount: type === "mouseMoved" ? 0 : 1 });
  }
  async hover(selector) {
    const p = await this.eval(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: r.x + 20, y: r.y + r.height / 2 }; })()`);
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...p });
  }
  async focusBy(selector, limit = 80) { // real Tab presses, so :focus-visible is what a keyboard user gets
    for (let i = 0; i < limit; i++) {
      if (await this.eval(`Boolean(document.activeElement?.matches(${JSON.stringify(selector)}))`)) return;
      await this.key("Tab");
    }
    throw new Error(`${this.name}: Tab never reaches ${selector}`);
  }
  async away() { await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 1 }); }
  type(text) { return this.send("Input.insertText", { text }); }
  async key(key, modifiers = 0) {
    const vk = { Enter: 13, Escape: 27, ArrowDown: 40, ArrowUp: 38, ArrowLeft: 37, ArrowRight: 39, Tab: 9, ",": 188 }[key] || key.toUpperCase().charCodeAt(0);
    const base = { key, modifiers, windowsVirtualKeyCode: vk, code: key.length === 1 && /[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : key };
    await this.send("Input.dispatchKeyEvent", { type: key === "Enter" ? "keyDown" : "rawKeyDown", ...base, ...(key === "Enter" ? { text: "\r" } : {}) });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  }
  async shot(name) {
    await this.eval(`Promise.all(document.getAnimations().filter((a) => a.effect.getTiming().iterations !== Infinity).map((a) => a.finished.catch(() => 0))).then(() => 1)`);
    const { data } = await this.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(data, "base64"));
  }
}

// Runs inside the page. Returns a list of visual problems in the current view.
function inspect(limits) {
  const out = [];
  const say = (kind, el, detail) => out.push(`${kind}: ${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}${el.classList?.length ? `.${[...el.classList].join(".")}` : ""} ${detail}`);
  const root = [...document.querySelectorAll("dialog[open]")].at(-1) || document.body;
  const shown = (el) => el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && !el.closest("[inert]");
  const all = [...root.querySelectorAll("*")].filter((el) => !el.closest("svg, option") && !el.classList.contains("sprite") && shown(el));

  // Overflow
  if (document.documentElement.scrollWidth > innerWidth) out.push(`page scrolls sideways: ${document.documentElement.scrollWidth} > ${innerWidth}`);
  for (const el of root.querySelectorAll(".panel, .scroller, .threads, .dialog-body, .palette-list, .menu, .lab-out .table-wrap")) if (shown(el) && el.scrollWidth > el.clientWidth + 1) say("sideways scroll", el, `${el.scrollWidth} > ${el.clientWidth}`);
  for (const el of all) {
    const r = el.getBoundingClientRect();
    if (r.width && (r.right > innerWidth + 1 || r.left < -1)) {
      let p = el.parentElement;
      while (p && !/auto|scroll|hidden|clip/.test(getComputedStyle(p).overflowX)) p = p.parentElement;
      if (!p || p === document.body) say("off screen", el, `${Math.round(r.left)}..${Math.round(r.right)}`);
    }
  }

  // Text is shortened with an ellipsis or not at all, and device names never are
  for (const el of all) {
    if (el.matches("input, textarea, select, pre, code") || ![...el.childNodes].some((n) => n.nodeType === 3 && n.data.trim())) continue;
    const s = getComputedStyle(el);
    if (/hidden|clip/.test(s.overflowX) && el.scrollWidth > el.clientWidth + 1 && s.textOverflow !== "ellipsis") say("text cut without an ellipsis", el, el.textContent.slice(0, 40));
    if (/hidden|clip/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 2 && !el.matches(".about")) say("text cut at the bottom", el, el.textContent.slice(0, 40));
  }
  for (const el of root.querySelectorAll(".engine-state, .pill-text, .tab, .badge, .btn, .approval-effect")) if (shown(el) && el.scrollWidth > el.clientWidth + 1) say("short label is cut", el, el.textContent);
  for (const el of root.querySelectorAll(".device-head strong")) if (shown(el) && el.scrollWidth > el.clientWidth + 1) say("device name is cut", el, el.textContent);

  // Every scrollbar is the thin one, and the sidebar rows keep their edge next to it
  for (const el of all) {
    if (el.matches("select, option")) continue;
    const s = getComputedStyle(el);
    const bar = el.offsetWidth - el.clientWidth - Number.parseFloat(s.borderLeftWidth) - Number.parseFloat(s.borderRightWidth);
    if (/auto|scroll/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 1 && ![8, 16].includes(Math.round(bar))) say("scrollbar is not 8px", el, String(bar));
  }
  const [row, fresh] = [document.querySelector(".thread"), document.querySelector("#new-chat")];
  if (root === document.body && row && shown(row) && Math.abs(row.getBoundingClientRect().right - fresh.getBoundingClientRect().right) > 0.5) say("chat rows and New chat do not share an edge", row, "");

  // A shortened thread title still has to be readable
  const title = root.querySelector(".bar-title");
  if (title && shown(title) && title.scrollWidth > title.clientWidth && title.clientWidth < 120) say("title cut too short", title, `${title.clientWidth}px`);

  // Three aligned panes
  if (root === document.body) {
    const bars = [...document.querySelectorAll(".bar")].filter(shown).map((b) => b.getBoundingClientRect());
    if (new Set(bars.map((b) => `${b.top}/${b.bottom}`)).size !== 1 || bars[0].height !== limits.bar) out.push(`pane headers do not line up: ${bars.map((b) => `${b.top}-${b.bottom}`).join(", ")}`);
    if (innerWidth > 1080) {
      const panes = ["rail", "chat", "side"].map((id) => document.getElementById(id)).filter(shown).map((p) => p.getBoundingClientRect());
      panes.forEach((p, i) => {
        if (p.top !== 0 || p.bottom !== innerHeight) out.push(`pane ${i} does not fill the height`);
        if (i && Math.abs(p.left - panes[i - 1].right) > 0.5) out.push(`gap between panes ${i - 1} and ${i}`);
      });
      if (Math.abs(panes.at(-1).right - innerWidth) > 0.5) out.push("panes do not fill the width");
    }
  }

  // The chat column and the composer share their edges, and nothing covers the composer
  const turn = document.querySelector(".turn.agent");
  const box = document.querySelector(".composer-box");
  if (root === document.body && turn && shown(turn)) {
    const [a, b] = [turn.getBoundingClientRect(), box.getBoundingClientRect()];
    if (Math.abs(a.left - b.left) > 0.5 || Math.abs(a.right - b.right) > 0.5) out.push(`chat ${a.left}-${a.right} and composer ${b.left}-${b.right} do not line up`);
    for (const t of document.querySelectorAll(".toast")) { const r = t.getBoundingClientRect(); if (r.bottom > b.top && r.top < b.bottom) say("covers the composer", t, ""); }
  }

  // Controls in a row must not collide
  for (const row of root.querySelectorAll(".bar, .bar-end, .composer-bar, .device-head, .device-actions, .routine-head, .routine-foot, .device-meta, .device-flags, .notice, .section-head, .editor-head, .editor-tools, .approval-head, .approval-actions, .lab-status, .rail-foot, .palette-item, .palette-foot, .tool > summary")) {
    if (!shown(row)) continue;
    const kids = [...row.children].filter((k) => shown(k) && k.getBoundingClientRect().width).map((k) => [k, k.getBoundingClientRect()]);
    for (let i = 1; i < kids.length; i++) {
      const [a, b] = [kids[i - 1][1], kids[i][1]];
      if (b.left < a.right - 0.5 && b.top < a.bottom - 0.5 && a.top < b.bottom - 0.5) say("overlap", kids[i][0], `with ${kids[i - 1][0].className}`);
    }
    const box = row.getBoundingClientRect();
    for (const [k, r] of kids) if (r.right > box.right + 1) say("spills out of its row", k, `${Math.round(r.right - box.right)}px`);
  }

  // Computed values stay on the scale
  const num = (v) => Number.parseFloat(v) || 0;
  for (const el of all) {
    const s = getComputedStyle(el);
    for (const p of ["paddingTop", "paddingRight", "paddingBottom", "paddingLeft", "marginTop", "marginBottom", "rowGap", "columnGap"]) {
      const v = num(s[p]);
      if (Math.abs(v / 4 - Math.round(v / 4)) > 0.01) say("off the 4px grid", el, `${p} ${s[p]}`);
    }
    if (!limits.sizes.includes(num(s.fontSize))) say("off the type scale", el, s.fontSize);
    if (s.lineHeight !== "normal" && num(s.lineHeight) % 4) say("line height off grid", el, s.lineHeight);
    if (!el.matches("input[type=radio]") && !limits.radii.includes(num(s.borderTopLeftRadius))) say("off the radius scale", el, s.borderTopLeftRadius);
  }

  // Names and sizes of controls
  for (const el of all) {
    if (!el.matches("button, a[href], input, select, textarea, summary, [role=separator][tabindex]")) continue;
    const name = el.getAttribute("aria-label") || el.closest("label")?.textContent || el.textContent.trim() || el.title;
    if (!name) say("control has no name", el, "");
    const r = el.getBoundingClientRect();
    const target = el.closest("label")?.getBoundingClientRect() || r;
    if (el.matches("button, summary, select") && (r.width < 24 || r.height < 24) && !el.matches(".switch")) say("target under 24px", el, `${Math.round(r.width)}x${Math.round(r.height)}`);
    if (el.matches("input[type=checkbox], input[type=radio]") && !el.disabled && target.height < 24) say("target under 24px", el, "");
  }

  // Contrast, with translucent layers composited
  const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true });
  const seen = new Map();
  const rgba = (c) => {
    if (!seen.has(c)) {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = c;
      ctx.fillRect(0, 0, 1, 1);
      const d = ctx.getImageData(0, 0, 1, 1).data;
      seen.set(c, [d[0], d[1], d[2], d[3] / 255]);
    }
    return seen.get(c);
  };
  const over = (t, b) => [0, 1, 2].map((i) => t[i] * t[3] + b[i] * (1 - t[3]));
  const lum = (c) => { const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const backdrop = (el) => {
    const layers = [];
    for (let e = el; e; e = e.parentElement) {
      const c = rgba(getComputedStyle(e).backgroundColor);
      if (c[3]) layers.push(c);
      if (c[3] >= 0.999) break;
    }
    return layers.reverse().reduce((b, l) => over(l, b), [0, 0, 0]);
  };
  const ratio = (fg, bg) => { const [a, b] = [lum(over(fg, bg)), lum(bg)].sort((x, y) => y - x); return (a + 0.05) / (b + 0.05); };
  let low = 99;
  for (const el of all) {
    const own = [...el.childNodes].some((n) => n.nodeType === 3 && n.data.trim());
    const placeholder = el.matches("input, textarea") && !el.value && el.placeholder;
    if ((!own && !placeholder) || el.matches(":disabled, :disabled *")) continue;
    const color = getComputedStyle(el, placeholder ? "::placeholder" : null).color;
    const v = ratio(rgba(color), backdrop(el));
    low = Math.min(low, v);
    if (v < 4.5) say("low contrast", el, `${v.toFixed(2)} "${(placeholder || el.textContent).trim().slice(0, 30)}"`);
  }
  for (const el of all.filter((e) => e.matches("button:not(:disabled)") && e.querySelector("svg") && !e.textContent.trim())) {
    const v = ratio(rgba(getComputedStyle(el).color), backdrop(el));
    if (v < 3) say("faint icon", el, v.toFixed(2));
  }
  return { out: [...new Set(out)], low };
}

const lowest = [];
async function view(page, name, { shot = true } = {}) {
  await sleep(60);
  if (shot) await page.shot(`${page.name}_${name}`);
  const { out, low } = await page.eval(`(${inspect})(${JSON.stringify({ sizes: FONT_SIZES, radii: [0, ...Object.values(RADII)], bar: page.touch ? 48 : 44 })})`);
  lowest.push(low);
  for (const o of out) check(false, `${page.name} ${name}: ${o}`);
  check(!out.length, `${page.name} ${name}: visual checks`);
}

// Runs inside the page. Taps 21px from the centre of every control, in four directions, must reach that
// control and not a neighbour. This measures the real hit area, invisible padding included.
function tapTargets(size) {
  const root = [...document.querySelectorAll("dialog[open], [popover]:popover-open")].at(-1) || document.body;
  const reach = size / 2 - 1;
  const scrolled = [...document.querySelectorAll("*")].filter((e) => e.scrollHeight > e.clientHeight).map((e) => [e, e.scrollTop]);
  const small = [];
  let seen = 0;
  for (const el of root.querySelectorAll("button, summary, select, input, textarea, [role=option]")) {
    if (el.matches(".skip, :disabled") || el.closest("[inert]") || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const target = el.matches("input[type=checkbox], input[type=radio]") ? el.closest("label") : el;
    el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" });
    const r = target.getBoundingClientRect();
    const x = r.x + r.width / 2, y = r.y + r.height / 2;
    seen++;
    const missed = [[0, 0], [-reach, 0], [reach, 0], [0, -reach], [0, reach]].filter(([dx, dy]) => { const hit = document.elementFromPoint(x + dx, y + dy); return !hit || !target.contains(hit); });
    if (missed.length) small.push(`${el.getAttribute("aria-label") || el.textContent.trim().slice(0, 30) || el.className} (.${[...el.classList].join(".")}) ${Math.round(r.width)}x${Math.round(r.height)}, misses ${missed.map((m) => m.join("/")).join(" ")}`);
  }
  for (const [e, top] of scrolled) e.scrollTop = top;
  return { seen, small: [...new Set(small)] };
}
async function touchView(page, name) {
  await view(page, name);
  const { seen, small } = await page.eval(`(${tapTargets})(44)`);
  check(seen > 0 && !small.length, `${page.name} ${name}: every control has a 44px hit area`, small.join("; ").slice(0, 1200) || "no controls found");
}

// ---- Scripted model: the only simulated part of the chat flow ----

const REPLY = `## Findings on fgt-eval-76

The live configuration could not be read, because the API token is not set. The change below is staged as a preview only.

| Severity | Object | Finding |
| --- | --- | --- |
| High | \`interface:wan1\` | HTTP management is open on 203.0.113.10 |
| Medium | \`policy:12\` | Traffic logging is off |

1. Set \`FGT_EVAL_76_TOKEN\` on the server.
2. Restrict management access on \`wan1\`:

\`\`\`fortios
config system interface
  edit "wan1"
    set allowaccess ping https
  next
end
\`\`\`

<img src=x onerror="window.__xss=1"> [unsafe](javascript:window.__xss=2)`;

const call = (id, name, args) => ({ id, type: "function", function: { name, arguments: JSON.stringify(args) } });
function mockModel() {
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", async () => {
      const { messages } = JSON.parse(raw);
      const from = messages.findLastIndex((m) => m.role === "user");
      const ask = messages[from].content;
      const step = messages.slice(from).filter((m) => m.role === "assistant").length;
      let message = { role: "assistant", content: REPLY };
      if (/hold still/.test(ask)) await pause(20_000, undefined, { ref: false });
      else if (step === 0) message = { role: "assistant", content: "I will check the inventory and the current interface first.", tool_calls: [call(`c1-${Date.now()}`, "fortinet_inventory_list", { product_filter: "all" }), call(`c2-${Date.now()}`, "fortigate_cmdb_get", { device_id: "fgt-eval-76", path: "system", name: "interface" })] };
      else if (step === 1) message = { role: "assistant", content: "", tool_calls: [call(`c3-${Date.now()}`, "fortigate_cmdb_mutate", { device_id: "fgt-eval-76", action: "update", path: "system", name: "interface", mkey: "wan1", payload: { allowaccess: "ping https", "trusted-host": "10.0.0.0/8" }, impact_summary: "Removes HTTP management from wan1. Open admin sessions over HTTP will drop." })] };
      if (res.destroyed) return;
      await sleep(250);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message }] }));
    });
  });
  return new Promise((ok) => server.listen(0, "127.0.0.1", () => ok({ server, url: `http://127.0.0.1:${server.address().port}/v1` })));
}

const json = (method, p, body) => fetch(URL_ + p, { method, headers: { "Content-Type": "application/json" }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(20_000) }).then((r) => r.json());

// ---- Records made by the audit ----

const KINDS = ["threads", "artifacts", "skills", "routines"];
const made = Object.fromEntries(KINDS.map((k) => [k, new Set()]));
const existing = Object.fromEntries(KINDS.map((k) => [k, new Set()])); // the user's own records are never tracked
const JOURNAL = path.join(os.tmpdir(), `fortiagent-audit-${createHash("sha256").update(ROOT).digest("hex").slice(0, 12)}.json`) // one per workspace;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
function track(kind, id) {
  if (!id || made[kind].has(id)) return;
  made[kind].add(id);
  fs.writeFileSync(JOURNAL, JSON.stringify({ pid: process.pid, url: URL_, root: ROOT, made: Object.fromEntries(KINDS.map((k) => [k, [...made[k]]])) }));
}

async function cleanup(records) {
  const has = (k, id) => records[k].has(id);
  let up = null;
  for (let i = 0; i < 3 && !up; i++) up = await json("GET", "/api/state").catch(() => sleep(500));
  if (up) {
    // The server is fine: deny what is still open, then delete.
    for (const a of up.pendingApprovals) if (has("threads", a.session_id)) await json("POST", "/api/approve", { permission_id: a.permissionId, approved: false }).catch(() => {});
    await sleep(300);
    up = await json("GET", "/api/state").catch(() => null);
  }
  if (up) {
    for (const a of up.artifacts) if (has("threads", a.threadId)) records.artifacts.add(a.id);
    for (const k of KINDS) for (const { id } of up[k]) if (has(k, id)) await json("DELETE", `/api/${k}/${encodeURIComponent(id)}`).catch(() => {});
  }
  // Whatever happened above, data/ decides. With the server gone nothing else writes these files.
  const left = [];
  for (const k of ["threads", "artifacts", "routines"]) {
    const file = path.join(ROOT, "data", `${k}.json`);
    const list = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
    const keep = list.filter((x) => !has(k, x.id) && !(k === "artifacts" && has("threads", x.threadId)));
    if (keep.length === list.length) continue;
    if (up) left.push(k);
    else fs.writeFileSync(file, JSON.stringify(keep, null, 2));
  }
  for (const id of records.skills) {
    const file = path.join(ROOT, "skills", `${id}.md`);
    if (/^[\w-]+$/.test(id) && fs.existsSync(file)) fs.rmSync(file);
  }
  if (!left.length) fs.rmSync(JOURNAL, { force: true });
  return { offline: !up, left };
}

async function recover() {
  if (!fs.existsSync(JOURNAL)) return;
  const old = JSON.parse(fs.readFileSync(JOURNAL, "utf8"));
  if (old.pid !== process.pid && alive(old.pid)) throw new Error(`Another audit is running (process ${old.pid}).`);
  await cleanup(Object.fromEntries(KINDS.map((k) => [k, new Set(old.made[k])])));
  console.log("Cleanup  removed records left by an interrupted run");
}

// ---- Interactive flow, once, at desktop size ----

async function flow(p) {
  const ok = (cond, label) => check(cond, `flow: ${label}`);
  const thread = () => p.eval(`location.hash.slice(1)`);
  await p.goto();
  ok(await p.eval(`document.querySelector(".is-empty .headline") && document.querySelectorAll(".starters .chip").length === 4`), "empty state shows four actions");
  const names = await p.eval(`["#rail .view .row-label", "#side .tab"].map((s) => [...document.querySelectorAll(s)].map((e) => e.textContent).join())`);
  ok(names[0] === "Devices,Skills,Routines,Artifacts,Lab" && names[0] === names[1], `sidebar and workbench use the same five names (${names.join(" / ")})`);

  ok(await p.eval(`matchMedia("(pointer: fine)").matches && [["#side-toggle", 28], [".pill", 28], ["#new-chat", 32], [".send", 32], [".view", 28]].every(([s, px]) => document.querySelector(s).getBoundingClientRect().height === px)`), "a mouse keeps the compact control sizes");

  // Suggestions
  await p.click("#prompt");
  await p.type("/cis");
  await p.until(`!document.querySelector(".suggest").hidden`, "/ opens skills");
  await p.key("Enter");
  ok(await p.eval(`document.querySelector("#prompt").value === "/cis-hardening-audit "`), "/ inserts the skill");
  await p.type("on @fgt");
  await p.until(`!document.querySelector(".suggest").hidden`, "@ opens devices");
  await p.shot("flow_mention");
  await p.key("Tab");
  ok(await p.eval(`document.querySelector("#prompt").value.endsWith("on @fgt-eval-76 ")`), "@ inserts the device");

  // Masking fails closed
  await p.type("(audit) check wan1 at 203.0.113.77, owner ops@example.com");
  p.failMask = p.mute = true;
  await p.key("Enter");
  await p.until(`document.querySelector(".composer-problem .error-line")`, "masking failure is shown");
  ok(p.chats.length === 0 && (await p.eval(`document.querySelector("#prompt").value.includes("203.0.113.77")`)), "a masking failure sends nothing and keeps the text");
  await p.shot("flow_mask_failed");
  p.failMask = false;
  await sleep(100);
  p.mute = false;

  // Real turn: masked prompt, tools, approval, deny
  await p.key("Enter");
  await p.until(`document.querySelector(".turn.agent")`, "turn starts");
  ok(await p.eval(`document.querySelector(".send").classList.contains("is-stop") && Boolean(document.querySelector(".thread .dot-busy"))`), "stop button and running dot while streaming");
  const sent = p.chats.at(-1)?.message || "";
  ok(sent && !sent.includes("203.0.113.77") && !sent.includes("ops@example.com"), "IP and email are masked in the request");
  ok(sent.includes('<skill id="cis-hardening-audit">'), "the skill is sent with the request");
  await p.until(`document.querySelector(".approval")`, "approval card", 25000);
  await p.until(`!document.querySelector(".send").classList.contains("is-stop")`, "turn ends", 25000);
  ok(await p.eval(`document.querySelectorAll(".turn.agent .tool:not(.payload)").length >= 3`), "tool rows are shown");
  ok(await p.eval(`Boolean(document.querySelector(".tool .tool-note.t-bad"))`), "a failed tool call says why");
  ok(await p.eval(`document.querySelector(".approval .badge-bad")?.textContent === "High risk" && document.querySelectorAll(".approval .dl-add").length === 2`), "approval shows risk and diff");
  ok(await p.eval(`window.__xss === undefined && !document.querySelector(".md img, .md a[href^=javascript]")`), "model HTML is inert");
  await p.click(".tool summary", "fortinet_inventory_list");
  await p.until(`document.querySelectorAll(".tool[open] table tbody tr").length >= 3`, "tool row expands to a table");
  await p.click(".tool[open] > summary", "fortinet_inventory_list");
  // Approving without a diff takes two deliberate clicks. The harness blocks the final request.
  ok(await p.eval(`(() => { const c = document.querySelector(".approval"); const b = [...c.querySelectorAll(".badge")].map((e) => e.textContent); return b.includes("Live change") && !b.some((t) => t === "Preview" || t.includes("=true")); })()`), "a live approval says Live change and never shows a preview badge");
  ok(await p.eval(`(() => { const e = document.querySelector(".approval-effect"); return e.textContent === "Approving changes the device." && getComputedStyle(e).color === getComputedStyle(document.body).color; })()`), "the effect of approving is in primary text");
  ok(await p.eval(`document.querySelector(".approval .notice + .approval-actions [data-approve]")?.classList.contains("btn-line")`), "a missing diff is flagged above an outline Approve button");
  ok(await p.eval(`document.querySelector(".approval .notice").textContent === "No diff available. Live object could not be read."`), "a failed read is given as the reason");
  await p.click("[data-approve]", "Approve & Apply");
  await p.click("[data-approve]", "Apply without diff"); // the second half of a double-click
  await sleep(150);
  ok(p.approvals.length === 0 && (await p.eval(`document.querySelector("[data-approve]").classList.contains("is-armed")`)), "one click, or a double-click, only asks for confirmation");
  await p.shot("flow_approve_without_diff");
  await p.click(".approval-head");
  await p.until(`document.querySelector("[data-approve]").textContent === "Approve & Apply"`, "clicking elsewhere disarms");
  p.mute = true;
  await p.click("[data-approve]", "Approve & Apply");
  await sleep(600);
  await p.click("[data-approve]", "Apply without diff");
  await p.until(`document.querySelector(".approval .error-line")`, "a refused approval is reported on the card");
  ok(p.approvals.length === 1 && p.approvals[0].approved === true, "the second click sends the approval");
  ok(await p.eval(`document.querySelector("[data-approve]").textContent === "Approve & Apply" && !document.querySelector("[data-approve]").disabled`), "a refused approval starts over");
  await sleep(100);
  p.mute = false;
  await p.click(".approval-actions .btn", "Deny");
  await p.until(`document.querySelector(".tool.resolved")?.textContent.includes("Denied")`, "deny is recorded");
  ok((await json("GET", "/api/state")).pendingApprovals.every((a) => a.session_id !== p.chats[0].session_id), "the server cleared the approval");

  // Artifact from reply
  await p.click('.meta-on [aria-label="Save as artifact"]');
  await p.until(`document.querySelector("#panel-artifact:not([hidden]) .preview .md h2")`, "artifact opens in the workbench");
  const art = (await json("GET", "/api/artifacts")).artifacts.find((a) => made.threads.has(a.threadId));
  ok(Boolean(art), "artifact is stored on the server");
  await p.click("#panel-artifact .seg button", "Raw");
  await p.type("Checked. ");
  await p.click("#panel-artifact .btn-solid", "Save version");
  await p.until(`document.querySelector("#panel-artifact .select-sm")?.options.length === 2`, "saving adds a version");
  ok(await p.eval(`document.querySelector(".artifact-card")?.textContent.includes("Version 2")`), "the chat card follows the version");

  // Rename, reload, persistence
  const id = await thread();
  await p.hover(`[data-thread="${id}"]`);
  await p.click(`[data-thread="${id}"] [aria-label^="Rename"]`);
  await p.type("Hardening check (audit)");
  await p.key("Enter");
  await p.until(`document.querySelector(".bar-title").textContent === "Hardening check (audit)"`, "rename shows in the top bar");
  await sleep(300);
  await p.goto(`#${id}`);
  await p.until(`document.querySelectorAll(".turn").length === 2`, "chat survives a reload");
  ok(await p.eval(`document.querySelector(".tool.resolved")?.textContent.includes("Denied")`), "the denied approval survives a reload");

  // Stop with Escape
  await p.click("#prompt");
  await p.type("hold still");
  await p.key("Enter");
  await p.until(`document.querySelector(".send.is-stop")`, "second turn starts");
  await sleep(300);
  await p.shot("flow_running");
  await p.key("Escape");
  await p.until(`document.querySelector(".turn.agent:last-child .note")?.textContent === "Stopped"`, "Escape stops the run");

  // Persona and engine are one click away
  await p.click('.pill[title^="Persona"]');
  await p.until(`document.querySelectorAll(".menu .menu-item").length === 6`, "six personas");
  await p.shot("flow_personas");
  await p.click(".menu .menu-item", "Firewall Policy & CIS Audit");
  ok(await p.eval(`document.querySelector('.pill[title^="Persona"]').textContent.trim() === "Policy audit"`), "persona switches");
  await p.click('.pill[title^="Engine"]');
  await p.until(`document.querySelectorAll('.menu [role=menuitemradio]').length === 4`, "four engines");
  await p.shot("flow_engines");
  await p.click(".menu .menu-item", "OpenCode");
  const engine = () => p.eval(`document.querySelector(".pill-engine").textContent`);
  ok((await engine()) === "OpenCode" && p.patch?.harness === undefined, "switching engine in a chat does not touch the saved default");
  await p.key("n", 1);
  await p.until(`document.querySelector(".is-empty")`, "Alt+N starts a chat");
  ok((await engine()) === "Direct GX10", "a new chat uses the default engine");
  await p.click(`[data-thread="${id}"] .row-main`);
  await p.until(`document.querySelectorAll(".turn").length === 4`, "back in the first chat");
  ok((await engine()) === "OpenCode", "the first chat kept its own engine");
  await p.key("k", 2);
  await p.type("harness direct");
  await p.key("Enter");
  await p.until(`document.querySelector(".pill-engine").textContent === "Direct GX10"`, "the palette switches the engine");

  // Devices
  await p.click('[data-view="fabric"]');
  ok(await p.eval(`document.querySelector("#panel-fabric .section").classList.contains("device-section") && document.querySelector("[data-device]").getBoundingClientRect().top < 100`), "devices are at the top of the Devices tab");
  await p.click('[data-device="fgt-eval-76"] .btn', "Test");
  await p.until(`document.querySelector('[data-device="fgt-eval-76"] :is(.test-line, .badge[title*="not set"])')`, "device test reports");
  const shown = await p.eval(`[document.querySelectorAll('.device-flags [title*="certificate"]').length, document.querySelectorAll('.device-flags [title*="not set"]').length]`);
  const lab = Object.values((await json("GET", "/api/state")).projects.projects["nas-eval-lab"]?.devices || {});
  ok(shown[0] === lab.filter((d) => d.verify_ssl === false).length, "every device without TLS checks says so");
  if (shown[1]) {
    await p.click("#panel-fabric .btn", "Test all");
    await p.until(`document.querySelector(".device-section .notice .btn")?.textContent.includes("names")`, "one banner covers every missing token", 25000);
    await p.click(".device-section .notice .btn", "Copy variable names");
    await p.until(`document.querySelector(".device-section .notice .btn").textContent === "Copied"`, "copy confirms");
    ok((await p.eval(`navigator.clipboard.readText()`)) === lab.map((d) => d.token_env).join(", "), "the variable names are on the clipboard");
    ok(await p.eval(`document.querySelectorAll(".device-section .notice").length === 1 && !document.querySelector(".test-line")`), "the token message is not repeated per device");
  }
  ok(await p.eval(`document.querySelector("#prompt") !== null && document.querySelectorAll(".turn").length === 4`), "the chat stays open next to the workbench");
  await p.click('[data-device="fgt-eval-76"] [aria-label^="Mention"]');
  ok(await p.eval(`document.querySelector("#prompt").value.includes("@fgt-eval-76")`), "device mention goes to the composer");
  await p.click("#add-device");
  await p.until(`document.querySelector(".form.card")`, "device form opens");
  ok(await p.eval(`document.querySelector(".form.card input[type=checkbox]").checked`), "a new device verifies TLS by default");
  await p.shot("flow_add_device");
  await p.click(".form.card .btn", "Cancel");
  await p.hover('[data-device="fgt-eval-76"]');
  await p.click('[data-device="fgt-eval-76"] [aria-label^="Edit"]');
  await p.until(`document.querySelector(".form.card")`, "edit form opens");
  ok((await p.eval(`document.querySelector(".form.card input[type=checkbox]").checked`)) === (lab[0].verify_ssl !== false), "editing shows the stored TLS setting");
  await p.click(".form.card .btn", "Cancel");

  // Skills
  await p.click('[data-view="skills"]');
  await p.click("#new-skill");
  await p.type(TAG);
  await p.key("Enter");
  await p.until(`document.querySelector("#panel-skills .code-area:not([hidden])")`, "new skill opens in the editor");
  await p.type("x");
  await p.click("#panel-skills .btn", "Save");
  await p.until(`![...document.querySelectorAll("#panel-skills .btn")].find((b) => b.textContent === "Save").checkVisibility()`, "skill saves");
  ok(fs.existsSync(path.join(ROOT, "skills", `${TAG}.md`)), "the skill file is on disk");
  await p.click('#panel-skills [aria-label="Delete skill"]');
  await p.click('#panel-skills [aria-label="Confirm: Delete skill"]');
  await p.until(`document.querySelectorAll("#panel-skills .item-row").length > 0`, "skill deletes");
  ok(!fs.existsSync(path.join(ROOT, "skills", `${TAG}.md`)), "the skill file is removed");

  // Routines
  await p.click('[data-view="routines"]');
  await p.click("#new-routine");
  await p.type(TAG);
  await p.click("#panel-routines .btn", "Save");
  await p.until(`document.querySelector('[data-routine="${TAG}"]')`, "routine is created");
  await p.click(`[data-routine="${TAG}"] .btn`, "Run now");
  await p.until(`document.querySelector('[data-routine="${TAG}"] .routine-result table')`, "Run now shows the result");
  await p.eval(`(() => { const s = document.querySelector('[data-routine="${TAG}"] .routine-foot select'); s.value = "60"; s.dispatchEvent(new Event("change")); })()`);
  await p.until(`document.querySelector('[data-routine="${TAG}"] [role=switch]').getAttribute("aria-checked") === "true"`, "picking a schedule turns it on");
  const saved = (await json("GET", "/api/routines")).routines.find((r) => r.id === TAG);
  ok(saved?.schedule_minutes === 60 && saved.enabled && saved.last_run_at, "schedule is stored and keeps run history");
  await p.hover(`[data-routine="${TAG}"]`);
  await p.click(`[data-routine="${TAG}"] [aria-label^="Delete"]`);
  await p.click(`[data-routine="${TAG}"] [aria-label^="Confirm"]`);
  await p.until(`!document.querySelector('[data-routine="${TAG}"]')`, "routine deletes");

  // Lab
  await p.click('[data-view="lab"]');
  await p.click("#panel-lab .seg button", "MCP tools");
  ok(await p.eval(`document.querySelectorAll("#lab-tool option").length === 14`), "14 MCP tools");
  await p.click("#lab-run");
  await p.until(`document.querySelector(".lab-out table")`, "tool result is formatted");
  await p.eval(`(() => { const s = document.querySelector("#lab-tool"); s.value = "fortigate_cmdb_mutate"; s.dispatchEvent(new Event("change")); const a = document.querySelector("#panel-lab .code-area"); a.value = a.value.replace('"dry_run": true', '"dry_run": false'); })()`);
  await p.click("#lab-run");
  await p.until(`document.querySelector(".lab-out .lab-status")?.textContent.includes("Preview ready")`, "mutating tool stays in preview");
  ok(await p.eval(`document.querySelector("#panel-lab .code-area").value.includes('"dry_run": true')`), "the Lab pins dry_run to true");
  await p.shot("flow_lab_preview");
  await p.click("#panel-lab .seg button", "Privacy mask");
  await p.click('[aria-label="Text to mask"]');
  await p.type(`config system admin\n  edit "ops"\n    set password ENC SH2abcdefgh1234567890\n    set trusthost1 172.16.4.20 255.255.255.255\n    set email-to "ops@example.com"\n  next\nend`);
  await p.click("#lab-mask");
  await p.until(`document.querySelector(".badge-ok")?.textContent === "0 leaks"`, "mask reports 0 leaks");
  ok(await p.eval(`!/SH2abc|172\\.16\\.4\\.20|ops@example/.test(document.querySelector(".mask-out").textContent)`), "masked output is clean");
  await p.shot("flow_mask");
  await p.click("#lab-mask-use");
  ok(await p.eval(`document.querySelectorAll(".context-chip").length === 1`), "masked text goes to the composer");

  // Palette
  await p.key("k", 2);
  await p.until(`document.querySelector("dialog.palette[open]")`, "Ctrl+K opens the palette");
  const labels = await p.eval(`[...document.querySelectorAll(".palette-item")].map((e) => e.textContent)`);
  const starts = async (text) => (await p.eval(`[...document.querySelectorAll(".palette-label")].map((e) => e.textContent)`)).filter((t) => t.startsWith(text)).length;
  ok(await recentChats(p), "recent chats follow the actions and show without scrolling");
  await p.shot("flow_palette_default");
  ok(!(await starts("Switch engine to")) && !(await starts("Switch persona to")) && (await starts("Switch")) === 2, "engines and personas take one row each before typing");
  await p.click(".palette-item", "Switch persona…");
  ok((await starts("Switch persona to")) === 6 && (await starts("")) === 6 && (await p.eval(`document.activeElement.matches(".palette-input")`)), "Switch persona lists all six personas");
  await p.eval(`document.querySelector(".palette-input").select()`);
  await p.type("engine");
  ok((await starts("Switch engine to")) >= 2 && !(await starts("Switch engine…")), "searching lists the engines");
  await p.shot("flow_palette_engines");
  await p.eval(`document.querySelector(".palette-input").select()`);
  ok(/^New chat(Alt|Ctrl)\+N$/.test(labels[0]), "New chat shows its shortcut");
  await p.type("routines");
  await p.until(`document.querySelectorAll(".palette-item").length > 0`, "palette finds routines");
  await p.key("Escape");
  await p.eval(`(() => { const i = document.querySelector("#prompt"); i.value = ""; i.dispatchEvent(new Event("input")); })()`);
  await p.key("k", 2);
  await p.type("firewall-rule");
  await p.until(`document.querySelector('.palette-item[aria-selected="true"] .palette-hint')?.textContent === "/firewall-rule-hygiene"`, "palette finds a skill");
  await p.shot("flow_palette_skill");
  await p.key("Enter");
  ok(await p.eval(`document.querySelector("#prompt").value === "/firewall-rule-hygiene " && document.activeElement.id === "prompt"`), "Enter on a skill puts it in the message");
  await p.key("k", 2);
  await p.type("firewall-rule");
  await p.key("Enter", 2);
  await p.until(`document.querySelector("#panel-skills:not([hidden]) .editor-title")`, "Ctrl+Enter opens the skill");
  await p.key("k", 2);
  await p.type("persona provisioning");
  await p.key("Enter");
  await p.until(`document.querySelector('.pill[title^="Persona"]').textContent.trim() === "Provisioning"`, "the palette switches the persona");
  await p.key("k", 2);
  await p.type("toggle theme");
  await p.key("Enter");
  await p.until(`document.documentElement.dataset.theme === "light" && !document.querySelector("dialog")`, "palette runs an action");
  await p.click("#theme-toggle");
  ok(await p.eval(`document.documentElement.dataset.theme === "dark"`), "theme button switches back");

  // Settings
  await p.key(",", 2);
  await p.until(`document.querySelector("dialog.settings[open]")`, "Ctrl+, opens settings");
  const theme = () => p.eval(`document.documentElement.dataset.theme`);
  const os_ = (value) => p.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] });
  const stored = () => p.eval(`localStorage.getItem("fortiagent.theme")`);
  const before = JSON.stringify(p.patch);
  ok((await theme()) === "dark" && (await stored()) === "dark", "settings open on the saved theme");
  await p.click(".settings .seg button", "Light");
  ok((await theme()) === "light" && (await stored()) === "dark" && JSON.stringify(p.patch) === before, "picking a theme previews it and saves nothing");
  await p.shot("flow_settings_theme_preview");
  for (const [how, leave] of [["Cancel", () => p.click(".settings .btn", "Cancel")], ["Escape", () => p.key("Escape")], ["Close", () => p.click('.settings [aria-label="Close"]')]]) {
    await leave();
    await p.until(`!document.querySelector("dialog")`, `${how} closes settings`);
    ok((await theme()) === "dark" && (await stored()) === "dark" && JSON.stringify(p.patch) === before, `${how} puts the saved theme back`);
    if (how === "Cancel") await p.shot("flow_settings_theme_cancelled");
    await p.key(",", 2);
    await p.until(`document.querySelector("dialog.settings[open]")`, "settings open again");
    ok(await p.eval(`document.querySelector('.settings .seg [aria-checked="true"]').textContent === "Dark"`), `after ${how}, settings show the saved theme`);
    await p.click(".settings .seg button", "Light");
  }
  await os_("light");
  await p.click(".settings .seg button", "System");
  ok((await theme()) === "light", "System follows a light operating system");
  await os_("dark");
  await p.until(`document.documentElement.dataset.theme === "dark"`, "System follows a live change to dark");
  await p.shot("flow_theme_system");
  await p.click(".settings .seg button", "Dark");
  await os_("light");
  ok((await theme()) === "dark", "Dark ignores the operating system");
  await p.click(".choice", "Custom ACP");
  await p.click(".settings .btn", "Save");
  ok(await p.eval(`Boolean(document.querySelector("dialog.settings .error-line"))`), "a custom agent needs a command");
  await p.click(".choice", "Direct GX10");
  await p.click(".settings .btn", "Save");
  await p.until(`!document.querySelector("dialog")`, "settings save");
  ok((await theme()) === "dark" && p.patch.theme === "dark", "Save keeps the chosen theme");
  await p.key(",", 2);
  await p.click(".settings .seg button", "Light");
  await p.click(".settings .btn", "Save");
  await p.until(`!document.querySelector("dialog")`, "a new theme saves");
  ok((await theme()) === "light" && p.patch.theme === "light" && (await stored()) === "light", "Save stores a new theme");
  await p.click("#theme-toggle");

  // Split panes
  const w0 = await p.eval(`document.getElementById("side").getBoundingClientRect().width`);
  const x = 1440 - w0;
  await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y: 400, button: "left", clickCount: 1 });
  await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: x - 120, y: 400, button: "left", buttons: 1 });
  await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: x - 120, y: 400, button: "left", clickCount: 1 });
  const w1 = await p.eval(`document.getElementById("side").getBoundingClientRect().width`);
  ok(Math.abs(w1 - w0 - 120) < 2, `workbench resizes (${w0} to ${w1})`);
  await p.goto(`#${id}`);
  ok((await p.eval(`document.getElementById("side").getBoundingClientRect().width`)) === w1, "pane width survives a reload");
  await p.key("j", 2);
  await p.key("b", 2);
  ok(await p.eval(`document.getElementById("chat").getBoundingClientRect().width === innerWidth`), "both side panes collapse");
  await p.shot("flow_focus_mode");
  await p.key("j", 2);
  await p.key("b", 2);

  // New chat and delete
  await p.click("#new-chat");
  ok(await p.eval(`Boolean(document.querySelector(".is-empty")) && document.activeElement.id === "prompt"`), "new chat is empty and focused");
  await p.click(".chip", "SD-WAN SLA check");
  await p.until(`document.querySelector(".turn.user")`, "an action chip starts a chat");
  const chipThread = await thread();
  await p.until(`document.querySelector(".turn.user .meta-btn")`, "the message says whether it was masked");
  ok(p.chats.at(-1).message.includes("fgt-eval-76") && (await p.eval(`document.querySelector(".turn.user .meta-btn").textContent === "Nothing to mask"`)), "masking that changes nothing says so");
  await p.until(`document.querySelector(".approval")`, "approval in the second chat", 25000);
  await p.until(`!document.querySelector(".send.is-stop")`, "second chat ends", 25000);
  await p.hover(`[data-thread="${chipThread}"]`);
  await p.click(`[data-thread="${chipThread}"] [aria-label^="Rename"]`);
  await p.type("SD-WAN SLA check (audit)");
  await p.key("Enter");
  await sleep(400);
  ok(p.problems.length === 0, `no console errors${p.problems.length ? `: ${p.problems.join(" | ").slice(0, 600)}` : ""}`);
  return { done: id, waiting: chipThread };
}

// ---- Every view at every size, in both themes ----

const SIZES = { desktop: [1440, 900], laptop: [1280, 800], narrow: [390, 844] };

async function tour(p, size, chats) {
  const narrow = size === "narrow";
  const laptop = size === "laptop";
  const open = async (tab) => {
    if (narrow) await p.eval(`document.querySelector("#side").inert && document.getElementById("side-toggle").click()`);
    if (narrow) await sleep(260); // drawer slides in
    await p.click(`#tab-${tab}`);
  };
  const edges = () => p.eval(`(() => { const r = document.querySelector(".composer-box").getBoundingClientRect(); return [r.left, r.right]; })()`);
  await p.goto();
  await view(p, "01_new_chat");
  if (narrow) check(await p.eval(`(() => { const b = document.querySelector('.pill[title^="Engine"]'); return b.innerText.trim() === "GX10" && b.title.startsWith("Engine: Direct GX10") && Boolean(b.querySelector(".dot")); })()`), `${p.name}: the engine button keeps a short name`);
  const empty = await edges();
  if (narrow) {
    await p.click('[aria-label^="Show sidebar"]');
    await sleep(260);
    await view(p, "02_sidebar");
    await p.key("Escape");
  }
  await p.goto(`#${chats.done}`);
  await p.until(`document.querySelectorAll(".turn").length >= 2`);
  await p.eval(`document.querySelector(".scroller").scrollTo(0, 0)`);
  await view(p, "03_conversation");
  const active = await edges();
  check(active[0] === empty[0] && (narrow || active[1] === empty[1]), `${p.name}: the chat column moves sideways between an empty and an active chat`, `${empty} to ${active}`);
  await jumpCheck(p);
  await p.goto(`#${chats.waiting}`);
  await p.until(`document.querySelector(".approval")`);
  await p.eval(`document.querySelector(".approval").scrollIntoView({ block: "center" })`);
  await view(p, "04_approval");
  await open("fabric");
  await p.click("#panel-fabric .btn", "Test all");
  await p.until(`document.querySelectorAll('.test-line, .device-flags [title*="not set"]').length >= 3`, "all devices tested", 25000);
  await p.away();
  await view(p, "05_devices");
  await open("skills");
  await view(p, "06_skills");
  await p.click("#panel-skills .item");
  await view(p, "07_skill", { shot: !laptop });
  await open("routines");
  await view(p, "08_routines");
  await open("artifact");
  await view(p, "09_artifacts", { shot: !laptop });
  await p.click("#panel-artifact .item");
  await view(p, "10_artifact");
  await open("lab");
  await p.click("#lab-run");
  await p.until(`document.querySelector(".lab-out .lab-status")`, "lab result", 25000);
  await view(p, "11_lab");
  await p.click("#panel-lab .seg button", "Privacy mask");
  await view(p, "12_mask", { shot: !laptop });
  if (narrow) await p.key("Escape");
  await p.key("k", 2);
  await p.until(`document.querySelector("dialog.palette")`);
  check(await recentChats(p), `${p.name}: the palette opens with recent chats in view`);
  await view(p, "13_palette");
  await p.key("Escape");
  await p.until(`!document.querySelector("dialog")`);
  await p.key(",", 2);
  await p.until(`document.querySelector("dialog.settings")`);
  await view(p, "14_settings");
  await p.key("Escape");
  check(p.problems.length === 0, `${p.name}: console errors`, p.problems.join(" | ").slice(0, 600));
}

// The palette just opened: the second group is Recent chats, and its first rows are inside the list.
const recentChats = (p) => p.eval(`(() => {
  const list = document.querySelector(".palette-list"), box = list.getBoundingClientRect(), groups = [...list.children];
  if (groups[0].getAttribute("aria-label") !== "Actions" || groups[1].getAttribute("aria-label") !== "Recent chats" || list.scrollTop) return false;
  const rows = [...groups[1].querySelectorAll(".palette-item")].slice(0, 2);
  return rows.length > 0 && rows.every((r) => r.getBoundingClientRect().bottom <= box.bottom);
})()`);

// Scroll through a chat in small steps. The jump button must never touch a word, a table cell or a control.
async function jumpCheck(p) {
  const { seen, hits } = await p.eval(`(async () => {
    const s = document.querySelector(".scroller"), box = document.querySelector(".composer-box"), j = document.querySelector(".jump");
    const frame = () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    const hits = new Set(); let seen = 0;
    for (let y = 0; y < s.scrollHeight; y += 37) {
      s.scrollTop = y; await frame();
      if (!j.checkVisibility()) continue;
      seen++;
      const r = j.getBoundingClientRect(), v = s.getBoundingClientRect(), b = box.getBoundingClientRect();
      const touch = (q) => Math.min(q.bottom, v.bottom) > r.top + 0.5 && Math.max(q.top, v.top) < r.bottom - 0.5 && q.right > r.left + 0.5 && q.left < r.right - 0.5;
      if (Math.abs(r.right - b.right) > 0.5) hits.add("not at the right edge of the chat column");
      if (r.height !== 28 || (!j.classList.contains("jump-approval") && r.width !== 28)) hits.add("size " + r.width + "x" + r.height);
      if (j.classList.contains("jump-approval") !== j.textContent.includes("Approval needed")) hits.add("label does not match its state");
      if (r.bottom > b.top) hits.add("covers the composer");
      for (const e of s.querySelectorAll("td, th, pre, button, summary")) if (touch(e.getBoundingClientRect())) hits.add("covers " + e.tagName + " " + e.textContent.slice(0, 30));
      const walk = document.createTreeWalker(s, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) { const g = document.createRange(); g.selectNodeContents(n); for (const q of g.getClientRects()) if (touch(q)) hits.add("covers text " + n.data.slice(0, 30)); }
    }
    s.scrollTop = 0; await frame();
    return { seen, hits: [...hits] };
  })()`);
  check(seen > 0, `${p.name}: the jump button shows while scrolled up`);
  check(!hits.length, `${p.name}: jump button`, hits.join("; "));
}

// ---- Stress data: long names, IPv6 and 56 chats. Built in the browser harness only. ----

const LONG = "fgt-amsterdam-datacenter-2-primary-ha-cluster-member-01"; // 55 characters
const V6 = "2001:db8:85a3::8a2e:370:7334";
function stressState(st) {
  const now = Date.now();
  const device = (product, version, host, token_env, verify_ssl) => ({ product, version, host, token_env, verify_ssl, vdom: "root", adom: "root", role: "edge" });
  const devices = {
    [LONG]: device("fortigate", "8.0.3", `https://[${V6}]:8443`, "FGT_AMSTERDAM_DATACENTER_2_PRIMARY_HA_CLUSTER_MEMBER_01_TOKEN", false),
    "fortianalyzer-rotterdam-logging-collector-secondary": device("fortianalyzer", "7.6.9", "https://[2001:0db8:85a3:0000:0000:8a2e:0370:7335]", "FAZ_ROTTERDAM_LOGGING_COLLECTOR_SECONDARY_TOKEN", true),
    "fmg-1": device("fortimanager", "7.6.9", "https://10.0.0.1", "FMG_1_TOKEN", true),
  };
  const table = `Both cluster members answer on IPv6. The primary is \`${LONG}\`.

| Device | Address | Finding |
| --- | --- | --- |
| ${LONG} | ${V6} | HTTPS management is reachable from any source, including 2001:db8:ffff:ffff:ffff:ffff:ffff:ffff |
| fmg-1 | 10.0.0.1 | None |

\`\`\`diff
 config system interface
-  set allowaccess ping https http
+  set allowaccess ping https
 end
\`\`\``;
  const at = now - 90_000;
  const chat = (id, title, text, parts, i) => ({ id, title, persona: "general", harness: "direct", createdAt: at, updatedAt: now - i * 3_700_000, messages: [
    { id: `${id}-u`, role: "user", text, at, masked: true, count: 0, attachments: [] },
    { id: `${id}-a`, role: "assistant", harness: "direct", persona: "general", at, endedAt: at + 4200, parts },
  ] });
  const threads = [
    chat("stress-0", `IPv6 management exposure on ${LONG}`, `Check @${LONG} at ${V6}`, [
      { type: "tool", id: "t1", name: "fortigate_cmdb_get", args: { device_id: LONG, path: "system", name: "interface" }, status: "completed", ms: 412, result: { results: [{ name: "port1", ip6: V6 }] } },
      { type: "text", text: `${table}\n\n${table}\n\n${table}` }], 0),
    chat("stress-1", "Three kinds of approval", "Tighten management access", [{ type: "text", text: "Three changes are waiting for you." }], 1),
    ...Array.from({ length: 54 }, (_, i) => chat(`stress-${i + 2}`, i % 3 ? `Policy review ${i + 1}` : `Branch ${i + 1}: SD-WAN overlay flapping after the firmware upgrade`, "Check", [{ type: "text", text: "Done." }], i + 2)),
  ];
  const ask = (n, rawInput, diff, mode = "direct_mcp") => ({ permissionId: `stress-p${n}`, session_id: "stress-1", mode, toolCall: { name: "fortigate_cmdb_mutate", title: "fortigate_cmdb_mutate", rawInput, diff } });
  const pendingApprovals = [
    ask(1, { device_id: LONG, action: "update", path: "firewall", name: "address6", mkey: "mgmt-v6", payload: { ip6: `${V6}/128`, comment: "Management host" }, impact_summary: "Narrows the management address to one host." },
      { dry_run: true, high_risk: false, current_state: { results: [{ name: "mgmt-v6", ip6: "2001:db8:85a3::/48", comment: "Management host" }] } }),
    ask(2, { device_id: LONG, action: "update", path: "system", name: "interface", mkey: "port1", dry_run: true, payload: { allowaccess: "ping https" }, impact_summary: "Stages the interface change." }, undefined, "acp"),
    ask(3, { device_id: LONG, action: "delete", path: "router", name: "static6", mkey: "14", impact_summary: `Removes the route to ${V6}.` },
      { dry_run: true, high_risk: true, current_state: { note: "Could not fetch live current_state" } }),
  ];
  return { ...st, threads, pendingApprovals, activeRun: null, projects: { active_project: "stress-lab-with-a-long-project-name", projects: { "stress-lab-with-a-long-project-name": { devices } } } };
}

async function stress(p, size) {
  const narrow = size === "narrow";
  const at = (id) => p.eval(`document.querySelector('[data-approval="${id}"]').scrollIntoView({ block: "center" })`);
  p.stress = true;
  await p.goto("#stress-0");
  await p.until(`document.querySelector(".turn.agent table")`);
  await view(p, "1_long_names_ipv6");
  await jumpCheck(p);
  if (narrow) { await p.click('[aria-label^="Show sidebar"]'); await sleep(260); }
  const rail = await p.eval(`(() => { const t = document.querySelector(".threads"); return { rows: t.querySelectorAll(".thread").length, scrolls: t.scrollHeight > t.clientHeight, foot: document.querySelector(".rail-foot").getBoundingClientRect().bottom <= innerHeight, views: document.querySelectorAll("#rail .view").length }; })()`);
  check(rail.rows === 56 && rail.scrolls && rail.foot && rail.views === 5, `${p.name}: 56 chats scroll inside the sidebar`, JSON.stringify(rail));
  if (narrow) { await view(p, "2_56_chats"); await p.key("Escape"); await sleep(260); }
  await p.goto("#stress-1");
  await p.until(`document.querySelectorAll(".approval").length === 3`, "three approvals");
  const cards = await p.eval(`Object.fromEntries([...document.querySelectorAll(".approval")].map((c) => [c.dataset.approval, { badges: [...c.querySelectorAll(".badge")].map((b) => b.textContent).join(), notice: Boolean(c.querySelector(".notice")), solid: c.querySelector("[data-approve]").classList.contains("btn-solid"), diff: c.querySelectorAll(".dl-del").length + "/" + c.querySelectorAll(".dl-add").length, effect: c.querySelector(".approval-effect").textContent }]))`);
  const same = (id, want) => check(JSON.stringify(cards[id]) === JSON.stringify(want), `${p.name}: approval ${id}`, JSON.stringify(cards[id]));
  same("stress-p1", { badges: "Live change", notice: false, solid: true, diff: "1/1", effect: "Approving changes the device." });
  same("stress-p2", { badges: "Preview,High risk", notice: false, solid: true, diff: "0/1", effect: "Preview only. No device changes." });
  same("stress-p3", { badges: "Live change,High risk", notice: true, solid: false, diff: "1/0", effect: "Approving changes the device." });
  await at("stress-p1");
  await sleep(100);
  check(await p.eval(`!document.querySelector(".jump-approval")`), `${p.name}: no pointer to an approval while one is in view`);
  await view(p, "3_approval_live_and_preview");
  await at("stress-p3");
  await view(p, "4_approval_without_diff");
  if (narrow) { await p.click("#side-toggle"); await sleep(260); }
  await p.click("#tab-fabric");
  await p.click("#panel-fabric .btn", "Test all");
  await p.until(`document.querySelectorAll('.device-flags [title*="not set"]').length === 3`, "stress devices tested");
  await p.away();
  await view(p, "5_devices");
  if (!narrow) {
    // The narrowest workbench the app allows
    await p.eval(`localStorage.setItem("fortiagent.ui", JSON.stringify({ rail: true, side: true, tab: "fabric", railW: 200, sideW: 320 }))`);
    await p.goto("#stress-0");
    await p.until(`document.querySelector(".turn.agent table")`);
    await view(p, "6_narrowest_panes");
  }
  check(p.problems.length === 0, `${p.name}: console errors`, p.problems.join(" | ").slice(0, 600));
}

// ---- Every kind of approval, one card each. Also invented, also browser only. ----

const APPROVALS = [
  { id: "delete", shot: true, req: { mode: "direct_mcp", toolCall: { name: "fortigate_cmdb_mutate", rawInput: { device_id: "fgt-1", action: "delete", path: "firewall", name: "address", mkey: "old-host", payload: { ignored: 1 }, impact_summary: "Removes an address no policy uses." }, diff: { dry_run: true, high_risk: true, current_state: { status: "success", results: [{ name: "old-host", subnet: "10.9.0.4 255.255.255.255", comment: "Decommissioned", color: 0 }] } } } },
    want: { badges: "Live change,High risk", lines: ["- name: old-host", "- subnet: 10.9.0.4 255.255.255.255", "- comment: Decommissioned", "- color: 0"], notice: "", baseline: "", effect: "Approving changes the device.", solid: true } },
  { id: "move", shot: true, req: { mode: "direct_mcp", toolCall: { name: "fortigate_cmdb_mutate", rawInput: { device_id: "fgt-1", action: "move", path: "firewall", name: "policy", mkey: "12", move_position: "before", move_target_mkey: "5" }, diff: { dry_run: true, high_risk: false, current_state: { results: [{ policyid: 12, name: "allow-dns" }] } } } },
    want: { badges: "Live change", lines: ["~ move 12 before 5"], notice: "", baseline: "", effect: "Approving changes the device.", solid: true } },
  { id: "noop", shot: true, req: { mode: "direct_mcp", toolCall: { name: "fortigate_cmdb_mutate", rawInput: { device_id: "fgt-1", action: "update", path: "firewall", name: "address", mkey: "web", payload: { comment: "Web server" } }, diff: { dry_run: true, high_risk: false, current_state: { results: [{ name: "web", comment: "Web server" }] } } } },
    want: { badges: "Live change", lines: [], notice: "No field changes detected. The live object already has these values.", baseline: "", effect: "Approving sends the request, but changes no fields.", solid: false } },
  { id: "fmg", shot: true, req: { mode: "direct_mcp", toolCall: { name: "fmg_jsonrpc_mutate", rawInput: { device_id: "fmg-1", method: "set", url: "/pm/config/adom/root/obj/firewall/address/web", adom: "root", data: { subnet: "10.1.1.10/32" }, impact_summary: "Changes the web server address." }, diff: { dry_run: true, planned_steps: ["LOCK /dvmdb/adom/root/workspace/lock", "SET /pm/config/adom/root/obj/firewall/address/web"], data: {} } } },
    want: { badges: "Live change", lines: ["+ subnet: 10.1.1.10/32"], notice: "No diff available. FortiManager preview does not fetch the live object baseline.", baseline: "Current values not available", effect: "Approving changes the device.", solid: false } },
  { id: "fmg-preview", shot: true, req: { toolCall: { title: "fortinet-fabric_fmg_jsonrpc_mutate", rawInput: { device_id: "fmg-1", method: "set", url: "/pm/config/adom/root/obj/firewall/address/web", adom: "root", data: { subnet: "10.1.1.10/32" }, dry_run: true } } },
    want: { badges: "Preview", lines: ["+ subnet: 10.1.1.10/32"], notice: "", baseline: "Current values not available. FortiManager preview does not fetch the live object baseline.", effect: "Preview only. No device changes.", solid: true } },
  { id: "singleton", req: { mode: "direct_mcp", toolCall: { name: "fortigate_cmdb_mutate", rawInput: { device_id: "fgt-1", action: "update", path: "log", name: "setting", payload: { "resolve-ip": "enable" } }, diff: { dry_run: true, high_risk: false, current_state: null } } },
    want: { badges: "Live change", lines: ["+ resolve-ip: enable"], notice: "No diff available. No object key (mkey) to diff against.", baseline: "Current values not available", effect: "Approving changes the device.", solid: false } },
  { id: "http-error", req: { mode: "direct_mcp", toolCall: { name: "fortigate_cmdb_mutate", rawInput: { device_id: "fgt-1", action: "delete", path: "firewall", name: "address", mkey: "gone" }, diff: { dry_run: true, high_risk: true, current_state: { status: "error", http_status: 403, error: "Forbidden" } } } },
    want: { badges: "Live change,High risk", lines: ["- /api/v2/cmdb/firewall/address/gone"], notice: "No diff available. Live object could not be read.", baseline: "", effect: "Approving changes the device.", solid: false } },
  { id: "create", req: { mode: "direct_mcp", toolCall: { name: "fortigate_cmdb_mutate", rawInput: { device_id: "fgt-1", action: "create", path: "firewall", name: "address", mkey: "new", payload: { name: "new" } }, diff: { dry_run: true, high_risk: false, current_state: { status: "error", http_status: 404, error: "Not found" } } } },
    want: { badges: "Live change", lines: ["+ name: new"], notice: "", baseline: "New object, so there are no current values", effect: "Approving changes the device.", solid: true } },
  { id: "agent-live", req: { toolCall: { title: "fortinet-fabric_fortigate_cmdb_mutate", rawInput: { device_id: "fgt-1", action: "update", path: "firewall", name: "address", mkey: "web", payload: { comment: "x" }, dry_run: false } } },
    want: { badges: "Live change", lines: ["+ comment: x"], notice: "No diff available. The agent sent no preview with this request.", baseline: "Current values not available", effect: "Approving changes the device.", solid: false } },
  // A foreign tool cannot call itself a preview, and its fields are not read as a Fortinet change.
  { id: "unknown", shot: true, req: { toolCall: { title: "Restart collector (branch office)", kind: "execute", rawInput: { command: "ssh collector-01 sudo systemctl restart log-relay", dry_run: true, path: "a", name: "b", data: { x: 1 } } } },
    want: { badges: "Effect unknown", lines: [], notice: "", baseline: "", effect: "Review the exact request below before approving.", solid: false } },
];

function approvalState(st) {
  const base = stressState(st);
  const at = Date.now() - 60_000;
  const thread = { id: "kinds", title: "Every kind of approval", persona: "general", harness: "direct", createdAt: at, updatedAt: at, messages: [
    { id: "kinds-u", role: "user", text: "Clean up the address objects", at, masked: true, count: 0, attachments: [] },
    { id: "kinds-a", role: "assistant", harness: "direct", persona: "general", at, endedAt: at + 900, parts: [{ type: "text", text: "These requests need your approval." }] },
  ] };
  return { ...base, threads: [thread, ...base.threads], pendingApprovals: APPROVALS.map(({ id, req }) => ({ permissionId: id, session_id: "kinds", ...req })) };
}

async function approvalKinds(p) {
  p.stress = "approvals";
  await p.goto("#kinds");
  await p.until(`document.querySelectorAll(".approval").length === ${APPROVALS.length}`, "one card per kind of approval");
  const cards = await p.eval(`Object.fromEntries([...document.querySelectorAll(".approval")].map((c) => { const text = (s) => c.querySelector(s)?.textContent || ""; return [c.dataset.approval, {
    badges: [...c.querySelectorAll(".badge")].map((b) => b.textContent).join(), lines: [...c.querySelectorAll(".dl")].map((l) => l.textContent),
    notice: text(".notice"), baseline: text(".baseline"), effect: text(".approval-effect"), solid: c.querySelector("[data-approve]").classList.contains("btn-solid") }]; }))`);
  for (const { id, want } of APPROVALS) check(JSON.stringify(cards[id]) === JSON.stringify(want), `${p.name}: approval "${id}"`, `${JSON.stringify(cards[id])}\n      wanted ${JSON.stringify(want)}`);
  const at = (id) => `document.querySelector('[data-approval="${id}"]')`;
  check(await p.eval(`(() => { const c = ${at("fmg")}, n = c.querySelector(".baseline"), d = c.querySelector(".dl-add"); return Boolean(n.compareDocumentPosition(d) & Node.DOCUMENT_POSITION_FOLLOWING); })()`), `${p.name}: the missing baseline is noted above the proposed values`);
  check(await p.eval(`(() => { const c = ${at("unknown")}, e = c.querySelector(".approval-effect"), b = [...c.querySelectorAll(".data-block")].find((x) => x.textContent.startsWith("Exact request")); return c.querySelector(".approval-what").textContent === "Restart collector (branch office)" && b?.checkVisibility() && b.textContent.includes('"dry_run": true') && e.getBoundingClientRect().bottom <= b.getBoundingClientRect().top; })()`), `${p.name}: an unknown request is shown in full below the line that says to review it`);
  // The raw flag stays available, one click away.
  await p.eval(`${at("fmg-preview")}.querySelector(".payload > summary").click()`);
  await p.until(`${at("fmg-preview")}.querySelector(".payload .data-block")?.textContent.includes('"dry_run": true')`, "the exact request holds the raw preview flag");
  for (const [i, { id }] of APPROVALS.filter((a) => a.shot).entries()) {
    await p.eval(`${at(id)}.scrollIntoView({ block: "center" })`);
    await view(p, `${i + 1}_${id}`);
  }
  // A request that changes nothing takes two clicks. The harness blocks the final one.
  await p.eval(`${at("noop")}.scrollIntoView({ block: "center" })`);
  const button = '[data-approval="noop"] [data-approve]';
  await p.click(button, "Approve & Apply");
  await p.click(button, "Apply anyway"); // the second half of a double-click
  await sleep(100);
  check(p.approvals.length === 0 && (await p.eval(`document.querySelector(${JSON.stringify(button)}).classList.contains("is-armed")`)), `${p.name}: one click on a request that changes nothing only asks for confirmation`);
  await view(p, "7_noop_confirm");
  await sleep(500);
  p.mute = true;
  await p.click(button, "Apply anyway");
  await p.until(`${at("noop")}.querySelector(".error-line")`, "the blocked approval is reported");
  check(p.approvals.length === 1 && p.approvals[0].permission_id === "noop", `${p.name}: Apply anyway sends the approval`);
  await sleep(100);
  p.mute = false;
  check(p.problems.length === 0, `${p.name}: console errors`, p.problems.join(" | ").slice(0, 600));
}

// ---- Coarse pointers: a phone and a tablet ----

const TOUCH = { phone: [390, 844], tablet: [1180, 820] };

async function touchTour(p, size) {
  const phone = size === "phone";
  const drawer = async (on) => {
    if (!phone) return;
    await p.eval(`document.querySelector("#side").inert === ${on} && document.getElementById(${on} ? "side-toggle" : "side").${on ? "click()" : "querySelector('.side-close').click()"}`);
    await sleep(260);
  };
  p.stress = true;
  await p.goto("#stress-0");
  await p.until(`document.querySelector(".turn.agent table")`);
  check(await p.eval(`matchMedia("(pointer: coarse)").matches && matchMedia("(hover: none)").matches`), `${p.name}: the page sees a coarse pointer`);
  await touchView(p, "1_chat");
  if (phone) {
    await p.click('[aria-label^="Show sidebar"]');
    await sleep(260);
    await touchView(p, "2_sidebar");
    await p.key("Escape");
    await sleep(260);
  }
  await p.click('.pill[title^="Engine"]');
  await p.until(`document.querySelector(".menu")`);
  await touchView(p, "3_engine_menu");
  await p.key("Escape");
  await p.goto("#stress-1");
  await p.until(`document.querySelectorAll(".approval").length === 3`);
  await touchView(p, "4_approvals");
  await drawer(true);
  await p.click("#tab-fabric");
  await p.click("#add-device");
  await p.until(`document.querySelector(".form.card")`);
  await touchView(p, "5_devices");
  await p.click("#tab-skills");
  await touchView(p, "6_skills");
  await p.click("#panel-skills .item");
  await touchView(p, "7_skill");
  await p.click("#tab-routines");
  await touchView(p, "8_routines");
  await p.click("#tab-lab");
  await touchView(p, "9_lab");
  await drawer(false);
  await p.key("k", 2);
  await p.until(`document.querySelector("dialog.palette")`);
  check(await recentChats(p), `${p.name}: the palette opens with recent chats in view`);
  await touchView(p, "10_palette");
  await p.key("Escape");
  await p.until(`!document.querySelector("dialog")`);
  await p.key(",", 2);
  await p.until(`document.querySelector("dialog.settings")`);
  await touchView(p, "11_settings");
  check(p.problems.length === 0, `${p.name}: console errors`, p.problems.join(" | ").slice(0, 600));
}

// ---- Hover and keyboard focus ----

async function states(p, chats) {
  await p.goto(`#${chats.waiting}`);
  await p.until(`document.querySelector(".approval")`);
  const hover = async (selector, name, probe = selector) => {
    const paint = `(() => { const e = document.querySelector(${JSON.stringify(probe)}), s = getComputedStyle(e); return [s.backgroundColor, s.color, s.opacity, s.visibility].join(); })()`;
    await p.eval(`document.querySelector(${JSON.stringify(selector)}).scrollIntoView({ block: "nearest" })`);
    await p.away();
    await sleep(160);
    const rest = await p.eval(paint);
    await p.hover(selector);
    await sleep(160);
    check((await p.eval(paint)) !== rest, `${p.name}: hovering ${selector} changes nothing`);
    await view(p, `hover_${name}`);
  };
  await hover(`[data-thread="${chats.done}"]`, "chat_row");
  await hover('[data-device="fgt-eval-76"]', "device_row", '[data-device="fgt-eval-76"] .on-hover');
  await p.eval(`document.querySelector(".approval").scrollIntoView({ block: "center" })`);
  await hover("[data-approve]", "approve_button");
  await hover('[data-view="skills"]', "sidebar_view");
  await p.away();

  // Tab from the top of the page. Everything that takes focus must show it.
  await p.goto(`#${chats.waiting}`);
  await p.until(`document.querySelector(".approval")`);
  await p.eval(`(() => { document.activeElement.blur(); document.querySelector(".approval").scrollIntoView({ block: "center" }); })()`);
  const bare = [];
  const stops = new Set();
  for (let i = 0; i < 90; i++) {
    await p.key("Tab");
    const at = await p.eval(`(async () => {
      const e = document.activeElement;
      if (!e || e === document.body) return null;
      await new Promise((r) => setTimeout(r, 130)); // border transitions
      const s = getComputedStyle(e), box = e.closest(".composer-box"), ring = getComputedStyle(document.querySelector(".composer-box"));
      const outline = s.outlineStyle !== "none" && parseFloat(s.outlineWidth) >= 2;
      const line = e.matches(".resizer") && getComputedStyle(e, "::before").backgroundColor !== getComputedStyle(document.documentElement).getPropertyValue("--line").trim();
      const id = e.id || e.getAttribute("aria-label") || e.textContent.trim().slice(0, 30);
      e.dataset.stop ||= String(performance.now());
      return { key: e.dataset.stop, id, ok: e.matches(":focus-visible") && Boolean(outline || line || (e.id === "prompt" && box && ring.borderColor !== s.borderColor)) };
    })()`);
    if (!at) continue;
    if (stops.has(at.key)) break;
    stops.add(at.key);
    if (!at.ok) bare.push(at.id);
  }
  check(stops.size >= 25, `${p.name}: Tab reaches the whole page`, `${stops.size} stops`);
  check(!bare.length, `${p.name}: no visible focus on`, bare.join(", "));

  const focus = async (selector, name) => {
    await p.focusBy(selector);
    await sleep(130);
    await view(p, `focus_${name}`);
  };
  await focus(`[data-thread="${chats.done}"] .row-main`, "chat_row");
  await focus("[data-approve]", "approve_button");
  await p.key("Enter");
  await p.until(`document.querySelector("[data-approve].is-armed")`, "Enter arms the approval");
  await view(p, "focus_approve_confirm");
  await p.key("Escape");
  await p.until(`!document.querySelector(".is-armed")`, "Escape disarms the approval");
  await focus("#prompt", "composer");
  await focus("#side .tab", "workbench_tab");
  await p.key("ArrowRight");
  await p.until(`document.activeElement.id === "tab-skills" && !document.querySelector("#panel-skills").hidden`, "arrow keys move between tabs");
  await p.key(",", 2);
  await p.until(`document.querySelector("dialog.settings")`);
  await focus(".settings .seg button", "settings_theme");
  await p.key("Escape");
  check(p.approvals.length === 0, `${p.name}: keyboard and hover checks send no approval`);
  check(p.problems.length === 0, `${p.name}: console errors`, p.problems.join(" | ").slice(0, 600));
}

const OWN_SHOT = /^(?:desktop|laptop|narrow|flow|stress|state|approval|touch)_.*\.png$/;

async function browserAudit() {
  await recover();
  const st = await json("GET", "/api/state").catch(() => null);
  if (!check(Boolean(st), `The studio is not running at ${URL_}`)) return;
  for (const k of KINDS) for (const { id } of st[k]) existing[k].add(id);
  if (st.activeRun) throw new Error("A chat is running in the studio. Run the audit when it has finished, because the server handles one turn at a time.");
  if (!check(Boolean(CHROME), "Chrome was not found. Set CHROME_PATH.")) return;
  fs.mkdirSync(SHOTS, { recursive: true });
  for (const f of fs.readdirSync(SHOTS)) if (OWN_SHOT.test(f)) fs.rmSync(path.join(SHOTS, f)); // from an earlier run
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "fortiagent-audit-"));
  const chrome = spawn(CHROME, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: "ignore" });
  const model = await mockModel();
  let cdp;
  let refused = 0;
  // A server that goes away must end the run, not hang it.
  const watchdog = setInterval(async () => {
    const e = await fetch(`${URL_}/tokens.css`, { signal: AbortSignal.timeout(5000) }).then((r) => r.body?.cancel(), (err) => err);
    refused = e?.cause?.code === "ECONNREFUSED" ? refused + 1 : 0;
    if (refused >= 2) cdp?.abort(new Error("The studio stopped during the audit"));
  }, 1000);
  const interrupt = () => cdp?.abort(new Error("The audit was interrupted"));
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  try {
    const portFile = path.join(profile, "DevToolsActivePort");
    for (let i = 0; i < 200 && !fs.existsSync(portFile); i++) await sleep(50);
    await sleep(50);
    const [port, ws] = fs.readFileSync(portFile, "utf8").trim().split("\n");
    cdp = await Cdp.open(`ws://127.0.0.1:${port}${ws}`);
    const main = new Page(cdp, "flow", "dark", model.url);
    main.keep = made.threads;
    await main.start(1440, 900);
    const run = async (name, theme, [w, h], visit, touch) => {
      if (cdp.dead) return;
      const p = new Page(cdp, name, theme, model.url);
      p.keep = made.threads;
      await p.start(w, h, touch).then(() => visit(p)).catch(async (e) => {
        check(false, `${name}: ${e.message}`, p.problems.join(" | ").slice(0, 400));
        await p.shot(`${name}_FAILED`).catch(() => {});
      });
    };
    // Stress pages never touch the server's records, so they run next to the one real chat flow.
    const stressed = Promise.all([
      ...["desktop", "narrow"].flatMap((size) => ["dark", "light"].flatMap((theme) => [
        run(`stress_${size}_${theme}`, theme, SIZES[size], (p) => stress(p, size)),
        run(`approval_${size}_${theme}`, theme, SIZES[size], approvalKinds),
      ])),
      ...[["phone", "dark"], ["tablet", "light"]].map(([size, theme]) => run(`touch_${size}_${theme}`, theme, TOUCH[size], (p) => touchTour(p, size), true)),
    ]);
    let chats;
    try {
      chats = await flow(main);
    } catch (e) {
      await main.shot("flow_FAILED").catch(() => {});
      throw e;
    } finally {
      await stressed;
    }
    const both = (fn) => Promise.all(["dark", "light"].flatMap(fn));
    await both((theme) => [
      ...Object.entries(SIZES).map(([size, box]) => run(`${size}_${theme}`, theme, box, (p) => tour(p, size, chats))),
      run(`state_${theme}`, theme, SIZES.desktop, (p) => states(p, chats)),
    ]);
    if (cdp.dead) throw cdp.dead;
    await cdp.send("Browser.close").catch(() => {});
  } finally {
    clearInterval(watchdog);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    // The browser goes first: an open page could still save a chat after the cleanup.
    cdp?.abort(new Error("The audit is over"));
    chrome.kill();
    model.server.closeAllConnections();
    model.server.close();
    await sleep(300);
    const { offline, left } = await cleanup(made).catch((e) => ({ offline: false, left: [e.message] }));
    check(!left.length, "The audit could not remove its own records", left.join(", "));
    if (offline) console.log("Cleanup  the studio is down, so the audit's records were removed from data/ directly");
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {}
  }
  const end = await json("GET", "/api/state").catch(() => null);
  if (!check(Boolean(end), "The studio stopped during the audit")) return;
  const same = (k) => JSON.stringify(st[k].map((x) => x.id).sort()) === JSON.stringify(end[k].map((x) => x.id).sort());
  check(["threads", "artifacts", "skills", "routines"].every(same) && JSON.stringify(st.settings) === JSON.stringify(end.settings), "The audit left workspace data changed");
}

const t0 = Date.now();
const count = staticAudit();
const staticFails = failures.length;
console.log(`Static   ${count} tokens, ${checks} checks, ${staticFails} failed`);
if (!process.argv.includes("--static")) {
  const before = checks;
  await browserAudit().catch((e) => check(false, e.message));
  console.log(`Browser  ${checks - before} checks, ${failures.length - staticFails} failed, lowest text contrast ${lowest.length ? Math.min(...lowest).toFixed(2) : "n/a"}`);
  console.log(`Shots    ${SHOTS}`);
}
console.log(`Time     ${((Date.now() - t0) / 1000).toFixed(1)} s`);
if (failures.length) {
  console.log(`\nFAILED (${failures.length})`);
  for (const f of [...new Set(failures)].slice(0, 80)) console.log(`  - ${f}`);
  process.exitCode = 1;
} else console.log("\nPASSED");
