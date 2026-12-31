/**
 * FortiAgent Studio — Zero-Python Async Local Daemon & Embeddable Desktop Server
 *
 * Exports `createStudioServer(options)` for Electron desktop embedding (with OS Keychain
 * & IPC-only approval gate) and auto-starts on `http://127.0.0.1:4760` when run directly.
 *
 * Zero `spawnSync` calls (100% non-blocking async):
 *   - Native Node ESM Anonymizer (`lib/anonymizer.mjs`, ~1–2ms)
 *   - Native Async Fortinet 14-Tool Security Fabric Runtime (`lib/fortinet_mcp.mjs`)
 *   - Native Node MCP stdio server (`lib/fortinet_mcp_stdio.mjs`) injected into ACP harnesses
 *   - `t3code` MIT `effect-acp` bridge (`acp_bridge.mjs`) for OpenCode / Oh My Pi / Custom ACP
 *   - Atomic disk persistence + per-thread files (`data/threads/<id>.json`) + 25s SSE keepalive
 */

import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { AcpHarnessClient } from "./acp_bridge.mjs";
import { anonymizeText } from "./lib/anonymizer.mjs";
import { FortinetFabricClient, PUBLIC_MCP_TOOLS } from "./lib/fortinet_mcp.mjs";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PIPELINE_ROOT = path.resolve(__dirname, "..");
const PUBLIC_DIR = path.join(__dirname, "public");
const ASSETS_DIR = path.join(__dirname, "assets");
const MCP_STDIO_MJS = path.join(__dirname, "lib", "fortinet_mcp_stdio.mjs");

function resolveAsset(filename) {
  const local = path.join(ASSETS_DIR, filename);
  if (fs.existsSync(local)) return local;
  return path.join(PIPELINE_ROOT, filename);
}

const MCP_CONTRACT_FILE = resolveAsset("fortinet_mcp_contract.json");
const SKILLS_CATALOG_FILE = resolveAsset("skills_catalog.json");

// Cached MCP contract (reloaded only if file mtime changes)
let _contractCache = null;
let _contractMtime = 0;
function getMcpContract() {
  const mtime = fs.statSync(MCP_CONTRACT_FILE).mtimeMs;
  if (!_contractCache || mtime !== _contractMtime) {
    _contractCache = JSON.parse(fs.readFileSync(MCP_CONTRACT_FILE, "utf8"));
    _contractMtime = mtime;
  }
  return _contractCache;
}

// Atomic write: temp file + rename so crashes never corrupt state
function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

function readJsonFile(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {}
  return typeof fallback === "function" ? fallback() : fallback;
}

const DEFAULT_SETTINGS = {
  harness: "opencode",
  model: "",
  api_base: "http://localhost:8000/v1",
  direct_model: "thinkingmachines/Inkling-2-Mini",
  api_key: "",
  custom_acp_cmd: "",
  custom_acp_args: [],
  mask_locally: true,
  redact_words: [],
  theme: "dark",
};

const DEFAULT_ROUTINES = [
  {
    id: "cis-76-80-hardening",
    name: "CIS & 7.6/8.0 Hardening Sweep",
    schedule_minutes: 0,
    enabled: false,
    tool: "fortinet_security_audit",
    args: { device_ids: ["fgt-eval-76"], frameworks: ["CIS", "Fortinet-7.6-8.0"], include_remediation_cli: true },
    last_run_at: null,
    last_status: null,
    last_summary: null,
  },
  {
    id: "fabric-inventory-check",
    name: "Fabric Inventory & Token Check",
    schedule_minutes: 0,
    enabled: false,
    tool: "fortinet_inventory_list",
    args: { product_filter: "all" },
    last_run_at: null,
    last_status: null,
    last_summary: null,
  },
];

const AGENT_PERSONAS = [
  {
    id: "general",
    name: "General Security Fabric",
    badge: "Fabric",
    systemAddendum: "Act as the converged Fortinet Security Fabric engineer across FortiGate, FortiManager, FortiAnalyzer, FortiSwitch, FortiAP, and FortiExtender (7.6 & 8.0).",
    suggestedPrompts: [
      "Give me a health & firmware overview of all devices in the active project",
      "Explain the key breaking changes when upgrading our Fabric from 7.6.9 to 8.0.3",
      "Check which managed FortiSwitches and FortiAPs are currently offline or mismatched",
    ],
  },
  {
    id: "device_mgmt",
    name: "Device Management Agent",
    badge: "Ops",
    systemAddendum: "Focus on device inventory, HA sync state, firmware upgrade pre-checks, FortiManager ADOM device sync, and backup snapshots.",
    suggestedPrompts: [
      "Run a pre-upgrade readiness check across FortiAnalyzer, FortiManager, and FortiGate",
      "Take a named pre-change backup snapshot on fgt-eval-76",
      "Check FortiManager ADOM device sync status and pending revisions",
    ],
  },
  {
    id: "policy_audit",
    name: "Firewall Policy & CIS Audit",
    badge: "Audit",
    systemAddendum: "Focus on CIS Benchmark, Fortinet 7.6/8.0 Best Practices, PSIRT exposure, shadowed/unused policies, open WAN admin, and weak VPN/TLS ciphers. Always output Severity + exact safe CLI remediation.",
    suggestedPrompts: [
      "Run a full CIS & 7.6/8.0 hardening audit on fgt-eval-76",
      "Find any-to-any firewall policies without UTM or logging enabled",
      "Audit all IPsec phase1-interface tunnels for weak IKEv1/DH/cipher settings",
    ],
  },
  {
    id: "cli_script",
    name: "CLI & Jinja2 Script Lab",
    badge: "CLI",
    systemAddendum: "Focus on exact FortiOS/FMG/FAZ/FortiSwitch 7.6 & 8.0 CLI blocks, FortiManager Jinja2 templates, and fortinetdev Terraform / Ansible IaC.",
    suggestedPrompts: [
      "Generate a FortiManager Jinja2 CLI template for dual-WAN SD-WAN SLA health checks",
      "Convert our firewall address & policy setup into fortinetdev Terraform HCL",
      "Write exact FortiOS 8.0 CLI to harden WAN allowaccess and admin trusthosts",
    ],
  },
  {
    id: "provisioning",
    name: "SD-WAN & VPN Provisioning",
    badge: "Provision",
    systemAddendum: "Focus on designing and safely staging (dry_run=true / FMG Install Preview) IPsec ADVPN overlays, SD-WAN rules, FortiLink VLANs, and FortiAP SSIDs.",
    suggestedPrompts: [
      "Stage (dry_run) a new IKEv2 IPsec site-to-site tunnel with AES256GCM + DH19",
      "Design a Lowest-Cost (SLA) SD-WAN failover rule between wan1 and FortiExtender LTE",
      "Prepare a FortiManager policy package update with Install Preview diff first",
    ],
  },
  {
    id: "troubleshoot",
    name: "VPN / SD-WAN / Log Troubleshooter",
    badge: "Debug",
    systemAddendum: "Focus on hypothesis-driven root-cause analysis using FortiGate Monitor API, allowlisted read-only diagnose commands, FortiAnalyzer 7.6/8.0 Log IDs, and TAC Knowledge Base patterns.",
    suggestedPrompts: [
      "Investigate why branch IPsec tunnel is flapping and inspect Monitor + FAZ logs",
      "Generate exact diagnose debug flow commands for blocked HTTPS traffic from 10.10.5.42",
      "Search FortiAnalyzer deny logs and active high-severity alerts over the last 24h",
    ],
  },
];

// Non-blocking harness detection with 60s cache (0ms event-loop blocking!)
let _harnessCache = null;
let _harnessFetchedAt = 0;
async function checkBinary(cmd, isWinCmd = false) {
  try {
    const res =
      process.platform === "win32" && isWinCmd
        ? await execFileAsync(process.env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `${cmd}.cmd`, "--version"], {
            encoding: "utf8",
            windowsHide: true,
            timeout: 4000,
          })
        : await execFileAsync(cmd, ["--version"], {
            encoding: "utf8",
            windowsHide: true,
            timeout: 4000,
          });
    return { available: true, version: (res.stdout || res.stderr || "").trim().split("\n")[0] };
  } catch {
    return { available: false, version: "" };
  }
}

async function detectHarnesses(force = false) {
  if (!force && _harnessCache && Date.now() - _harnessFetchedAt < 60_000) {
    return _harnessCache;
  }
  const [opencode, omp] = await Promise.all([checkBinary("opencode", true), checkBinary("omp", false)]);
  _harnessCache = {
    opencode,
    omp,
    direct: { available: true, version: "built-in OpenAI/GX10 + Fortinet MCP" },
  };
  _harnessFetchedAt = Date.now();
  return _harnessCache;
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
      if (raw.length > 5_000_000) reject(new Error("Body too large"));
    });
    req.on("end", () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

export function createStudioServer({
  port = Number(process.env.FORTIAGENT_PORT || 4760),
  dataDir = path.join(__dirname, "data"),
  skillsDir = path.join(__dirname, "skills"),
  tokenResolver = null,
  secretStore = null, // optional { set(key, value), remove(key), listKeys() } from Electron safeStorage!
  desktopIpcSecret = null, // when set by Electron, /api/approve requires this IPC-only secret header!
} = {}) {
  const DATA_DIR = dataDir;
  const SKILLS_DIR = skillsDir;
  const THREADS_DIR = path.join(DATA_DIR, "threads");
  const PROJECTS_FILE = path.join(DATA_DIR, "projects.json");
  const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");
  const LEGACY_THREADS_FILE = path.join(DATA_DIR, "threads.json");
  const ARTIFACTS_FILE = path.join(DATA_DIR, "artifacts.json");
  const ROUTINES_FILE = path.join(DATA_DIR, "routines.json");

  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(THREADS_DIR, { recursive: true });
  fs.mkdirSync(SKILLS_DIR, { recursive: true });

  // Seed default projects.json
  if (!fs.existsSync(PROJECTS_FILE)) {
    const example = path.join(PIPELINE_ROOT, "mcp_server", "projects.example.json");
    if (fs.existsSync(example)) fs.copyFileSync(example, PROJECTS_FILE);
    else {
      writeJsonAtomic(PROJECTS_FILE, {
        active_project: "nas-eval-lab",
        projects: {
          "nas-eval-lab": {
            description: "Local Fortinet 7.6 & 8.0 lab",
            devices: {
              "fgt-eval-76": { product: "fortigate", version: "7.6.9", host: "https://192.0.2.10", token_env: "FGT_EVAL_76_TOKEN", vdom: "root", verify_ssl: true, role: "lab-firewall" },
              "fmg-eval-76": { product: "fortimanager", version: "7.6.9", host: "https://192.0.2.20", token_env: "FMG_EVAL_76_TOKEN", adom: "root", verify_ssl: true, role: "lab-manager" },
              "faz-eval-76": { product: "fortianalyzer", version: "7.6.9", host: "https://192.0.2.30", token_env: "FAZ_EVAL_76_TOKEN", adom: "root", verify_ssl: true, role: "lab-analyzer" },
            },
          },
        },
      });
    }
  }
  if (!fs.existsSync(SETTINGS_FILE)) writeJsonAtomic(SETTINGS_FILE, DEFAULT_SETTINGS);
  if (!fs.existsSync(ARTIFACTS_FILE)) writeJsonAtomic(ARTIFACTS_FILE, []);
  if (!fs.existsSync(ROUTINES_FILE)) writeJsonAtomic(ROUTINES_FILE, DEFAULT_ROUTINES);

  // Migrate legacy monolithic threads.json -> atomic per-thread files in data/threads/<id>.json
  function safeThreadFilename(tid) {
    return `${String(tid).replace(/[^a-zA-Z0-9._-]/g, "_")}.json`;
  }
  if (fs.existsSync(LEGACY_THREADS_FILE)) {
    const legacy = readJsonFile(LEGACY_THREADS_FILE, []);
    if (Array.isArray(legacy)) {
      for (const t of legacy) {
        if (!t?.id) continue;
        const dst = path.join(THREADS_DIR, safeThreadFilename(t.id));
        if (!fs.existsSync(dst)) writeJsonAtomic(dst, t);
      }
    }
    try { fs.unlinkSync(LEGACY_THREADS_FILE); } catch {}
  }

  function listThreads() {
    const files = fs.readdirSync(THREADS_DIR).filter((f) => f.endsWith(".json"));
    const items = [];
    for (const f of files) {
      const t = readJsonFile(path.join(THREADS_DIR, f), null);
      if (t?.id) items.push(t);
    }
    items.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
    return items.slice(0, 100);
  }

  function saveOneThread(thread) {
    const next = { ...thread, updatedAt: Date.now() };
    writeJsonAtomic(path.join(THREADS_DIR, safeThreadFilename(next.id)), next);
    return next;
  }

  function deleteOneThread(tid) {
    const p = path.join(THREADS_DIR, safeThreadFilename(tid));
    if (fs.existsSync(p)) fs.unlinkSync(p);
  }

  // Seed skills on first boot
  if (fs.existsSync(SKILLS_CATALOG_FILE)) {
    const catalog = JSON.parse(fs.readFileSync(SKILLS_CATALOG_FILE, "utf8"));
    for (const sk of catalog.skills || []) {
      const mdPath = path.join(SKILLS_DIR, `${sk.id}.md`);
      if (fs.existsSync(mdPath)) continue;
      const content = [
        "---",
        `id: ${sk.id}`,
        `name: ${sk.name}`,
        `products: [${(sk.products || []).join(", ")}]`,
        `tools: [${(sk.workflow_tools || []).join(", ")}]`,
        "---",
        "",
        `# ${sk.name}`,
        "",
        "## Goal",
        sk.goal || "",
        "",
        "## Standard Procedure (Fortinet 7.6 & 8.0)",
        "1. Run `fortinet_inventory_list` to confirm device firmware train (`7.6.x` or `8.0.x`) and active VDOM/ADOM.",
        "2. Run `fortinet_schema_lookup` and read-only GET/Monitor checks before proposing any configuration change.",
        "3. Create a safety checkpoint with `fortinet_backup_snapshot` before mutations.",
        "4. Present exact CLI / CMDB diff with `dry_run=true` (or `preview_only=true` on FortiManager) and wait for human approval.",
        "",
      ].join("\n");
      fs.writeFileSync(mdPath, content, "utf8");
    }
  }

  function syncAgentsMd() {
    const skillFiles = fs.readdirSync(SKILLS_DIR).filter((f) => f.endsWith(".md")).sort();
    const projects = readJsonFile(PROJECTS_FILE, { active_project: "", projects: {} });
    const active = projects.active_project;
    const devices = projects.projects?.[active]?.devices || {};
    const devLines = Object.entries(devices)
      .map(([id, d]) => `- \`${id}\` (${d.product} ${d.version}, role=${d.role || "managed"}, host=${d.host})`)
      .join("\n");
    const skillLines = skillFiles.map((f) => `- \`skills/${f}\``).join("\n");
    const md = `# FortiAgent Studio — Active Workspace Context (Fortinet 7.6 & 8.0)

You are operating inside **FortiAgent Studio**, a converged Fortinet Security Fabric NOC/SOC agent workspace covering **FortiGate, FortiManager, FortiAnalyzer, FortiSwitch, FortiAP, and FortiExtender (strictly versions 7.6 & 8.0)**.

## Active Project: \`${active}\`
${devLines || "- No devices registered yet."}

## Mandatory Safety & Syntax Guardrails
1. Always inspect inventory & live schema (\`fortinet_inventory_list\`, \`fortinet_schema_lookup\`, \`fortigate_cmdb_get\`) before mutating.
2. FortiOS firewall policy \`action\` is ALWAYS \`accept\` or \`deny\` (never \`permit\`). CMDB list fields use \`[{"name": "..."}]\`.
3. Never mutate with \`dry_run=false\` or push FortiManager packages without showing the diff/Install Preview and receiving explicit human approval.
4. Never use deprecated \`<=7.4\` syntax.

## Installed Fortinet Skills
${skillLines}
`;
    fs.writeFileSync(path.join(__dirname, "AGENTS.md"), md, "utf8");
  }
  syncAgentsMd();

  // Pure in-memory cryptographic secrets (NEVER written to disk, NEVER passed to ACP agents!)
  const APPROVAL_HMAC_KEY = crypto.randomBytes(32).toString("hex");
  const OPERATOR_COOKIE_NAME = "fortiagent_op_session";
  const OPERATOR_COOKIE_VALUE = crypto.randomBytes(24).toString("base64url");

  function hasValidOperatorCookie(req) {
    const cookieHeader = String(req.headers.cookie || "");
    for (const part of cookieHeader.split(";")) {
      const [k, ...rest] = part.trim().split("=");
      if (k === OPERATOR_COOKIE_NAME) {
        const v = rest.join("=");
        if (v.length === OPERATOR_COOKIE_VALUE.length && crypto.timingSafeEqual(Buffer.from(v), Buffer.from(OPERATOR_COOKIE_VALUE))) {
          return true;
        }
      }
    }
    return false;
  }

  function mintHumanApprovalToken(fingerprintSha256) {
    if (!fingerprintSha256) return null;
    const exp = Math.floor(Date.now() / 1000) + 60;
    const nonce = crypto.randomBytes(12).toString("base64url");
    const sig = crypto.createHmac("sha256", APPROVAL_HMAC_KEY).update(`${exp}:${nonce}:${fingerprintSha256}`).digest("hex");
    return `approved.${exp}.${nonce}.${sig}`;
  }

  const fabricClient = new FortinetFabricClient(PROJECTS_FILE, {
    tokenResolver,
    approvalHmacKey: "", // Never passed by default; live apply passes key explicitly ONLY from /api/approve!
  });

  // Allowlisted async tool invocation (used directly ONLY by /api/approve and read-only connectivity test!)
  async function callFortinetMcpTool(toolName, toolArgs = {}, { allowLiveApproval = false } = {}) {
    const { tools } = getMcpContract();
    const def = tools.find((t) => t.name === toolName);
    if (!def || !PUBLIC_MCP_TOOLS.has(toolName) || String(toolName).startsWith("_")) {
      return { error: `Unknown or disallowed MCP tool: ${toolName}` };
    }
    try {
      const opts = allowLiveApproval ? { approvalHmacKey: APPROVAL_HMAC_KEY } : {};
      return await fabricClient[toolName](toolArgs || {}, opts);
    } catch (e) {
      return { error: e.message || String(e) };
    }
  }

  // Single centralized preview-only gate used by EVERY caller except /api/approve (/api/mcp/call, Routines, Direct loop)
  async function callToolPreviewOnly(toolName, toolArgs = {}) {
    const { tools } = getMcpContract();
    const def = tools.find((t) => t.name === toolName);
    if (!def || !PUBLIC_MCP_TOOLS.has(toolName) || String(toolName).startsWith("_")) {
      return { error: `Unknown or disallowed MCP tool: ${toolName}` };
    }
    const safe = { ...(toolArgs || {}) };
    delete safe.confirm_token;
    const isReadOrBackup =
      def.read_only === true ||
      toolName === "fortinet_backup_snapshot" ||
      (toolName === "fortiswitch_api" && (safe.operation === "cmdb_get" || safe.operation === "monitor_get"));
    if (!isReadOrBackup) {
      if (toolName === "fmg_install_preview_and_push") safe.preview_only = true;
      else safe.dry_run = true;
    }
    return callFortinetMcpTool(toolName, safe, { allowLiveApproval: false });
  }

  // SSE clients + 25s keepalive heartbeat
  const sseClients = new Set();
  function broadcast(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try { res.write(payload); } catch { sseClients.delete(res); }
    }
  }
  const keepaliveTimer = setInterval(() => {
    for (const res of sseClients) {
      try { res.write(": keepalive\n\n"); } catch { sseClients.delete(res); }
    }
  }, 25_000);
  keepaliveTimer.unref();

  // Approvals & Active Run State
  const pendingApprovals = new Map();
  let activeRun = null;
  function announcePermission(req) {
    const entry = { ...req, session_id: req.session_id || activeRun?.session_id || null };
    pendingApprovals.set(req.permissionId, entry);
    broadcast("permission_request", entry);
  }
  function beginRun(session_id, harness) {
    activeRun = { session_id, harness, started_at: Date.now(), cancelled: false, abort: new AbortController() };
    return activeRun;
  }
  function endRun(run) {
    if (activeRun === run) activeRun = null;
  }

  async function selectAcpSession(client, threadId) {
    if (!threadId) return false;
    client.threadSessions ??= new Map();
    const known = client.threadSessions.get(threadId);
    if (known) {
      client.sessionId = known;
      return false;
    }
    if (client.threadSessions.size > 0) await client.openSession();
    client.threadSessions.set(threadId, client.sessionId);
    return true;
  }

  function withHistory(text, history) {
    const past = String(history || "").slice(-16000);
    return past ? `Earlier conversation in this chat, for context only:\n<history>\n${past}\n</history>\n\n${text}` : text;
  }

  let activeAcp = null;
  let activeAcpKey = "";

  async function ensureAcp(harness, model, customCommand = null) {
    const key = `${harness}:${model}:${customCommand?.cmd || ""}:${(customCommand?.args || []).join(" ")}`;
    if (activeAcp && activeAcpKey === key && activeAcp.proc) return activeAcp;
    if (activeAcp) activeAcp.stop();

    const client = new AcpHarnessClient({
      harness,
      cwd: __dirname,
      mcpServerPath: MCP_STDIO_MJS,
      mcpContractPath: MCP_CONTRACT_FILE,
      projectsFile: PROJECTS_FILE,
      model,
      customCommand,
    });

    client.on("session_ready", (info) => broadcast("status", { state: "connected", ...info }));
    client.on("stderr", (txt) => broadcast("log", { source: harness, text: txt }));
    client.on("update", (u) => broadcast("acp_update", u));
    client.on("permission_request", (req) => announcePermission(req));
    client.on("exit", (info) => {
      for (const id of pendingApprovals.keys()) if (id.startsWith("acp_perm_")) pendingApprovals.delete(id);
      broadcast("status", { state: "disconnected", harness, ...info });
    });

    await client.start();
    activeAcp = client;
    activeAcpKey = key;
    return client;
  }

  // Server-side Async Routine Executor (runs on demand or via 60s background ticker)
  async function executeRoutineById(routineId) {
    const routines = readJsonFile(ROUTINES_FILE, DEFAULT_ROUTINES);
    const r = routines.find((x) => x.id === routineId);
    if (!r) return null;
    const startedAt = new Date().toISOString();
    const result = await callToolPreviewOnly(r.tool || "fortinet_inventory_list", r.args || {});
    const failed =
      Boolean(result?.error) ||
      result?.status === "error" ||
      (Array.isArray(result?.audit_results) && result.audit_results.some((a) => a.status !== "ok"));
    r.last_run_at = startedAt;
    r.last_status = failed ? "error" : "ok";
    const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
    r.last_summary = failed
      ? result?.error || result?.audit_results?.[0]?.errors?.[0]?.error || "Check returned errors"
      : Array.isArray(result?.audit_results)
        ? `${plural(result.audit_results.reduce((n, a) => n + (a.findings_count || 0), 0), "finding")} across ${plural(result.audit_results.length, "device")}`
        : Array.isArray(result?.devices)
          ? `${plural(result.devices.length, "device")} checked`
          : "Completed";
    r.last_result = result;
    writeJsonAtomic(ROUTINES_FILE, routines);
    broadcast("routine_run", { routine: r, result });
    return { routine: r, result };
  }

  const routineTimer = setInterval(() => {
    const routines = readJsonFile(ROUTINES_FILE, DEFAULT_ROUTINES);
    const now = Date.now();
    for (const r of routines) {
      if (!r.enabled || !r.schedule_minutes || r.schedule_minutes < 1) continue;
      const lastMs = r.last_run_at ? Date.parse(r.last_run_at) : 0;
      if (!lastMs || now - lastMs >= r.schedule_minutes * 60_000) {
        executeRoutineById(r.id).catch(() => {});
      }
    }
  }, 60_000);
  routineTimer.unref();

  async function testDeviceConnection(deviceId) {
    const t0 = Date.now();
    const projects = readJsonFile(PROJECTS_FILE, { active_project: "", projects: {} });
    const dev = projects.projects?.[projects.active_project]?.devices?.[deviceId];
    if (!dev) return { ok: false, device_id: deviceId, error: `Unknown device '${deviceId}'` };
    const tokenEnv = dev.token_env || "";
    const tokenConfigured = fabricClient._hasToken(dev, deviceId);
    if (!tokenConfigured) {
      return {
        ok: false,
        device_id: deviceId,
        product: dev.product,
        version: dev.version,
        host: dev.host,
        token_env: tokenEnv,
        token_configured: false,
        latency_ms: Date.now() - t0,
        error: `API token '${tokenEnv || "FGT_TOKEN"}' is not set in environment or OS Keychain.`,
      };
    }
    let res;
    if (dev.product === "fortigate" || dev.product === "fortiswitch") {
      res = await callFortinetMcpTool("fortigate_monitor_get", { device_id: deviceId, path: "system", name: "status", vdom: dev.vdom || "root" });
    } else if (dev.product === "fortimanager") {
      res = await callFortinetMcpTool("fmg_jsonrpc_get", { device_id: deviceId, url: "/sys/status" });
    } else {
      res = await callFortinetMcpTool("faz_alerts_and_events", { device_id: deviceId, adom: dev.adom || "root", query_type: "log_rate_status" });
    }
    const hasErr = Boolean(res?.error) || res?.status === "error" || (res?.http_status && res.http_status >= 400);
    return {
      ok: !hasErr,
      device_id: deviceId,
      product: dev.product,
      version: res?.version || dev.version,
      host: dev.host,
      token_env: tokenEnv,
      token_configured: true,
      http_status: res?.http_status || (hasErr ? null : 200),
      latency_ms: Date.now() - t0,
      error: hasErr ? res?.error || `HTTP ${res?.http_status}` : null,
      raw: res,
    };
  }

  // Direct OpenAI-compatible (ASUS GX10 vLLM/Ollama) + Fortinet MCP loop
  const directHistories = new Map();
  const pendingDirectApprovals = new Map();

  async function runDirectAgentTurn({ sessionId, message, personaId, apiBase, model, apiKey, history, signal }) {
    const contract = getMcpContract();
    const tools = contract.tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.input_schema },
    }));
    const persona = AGENT_PERSONAS.find((p) => p.id === personaId) || AGENT_PERSONAS[0];
    const systemPrompt = `${fs.readFileSync(path.join(__dirname, "AGENTS.md"), "utf8")}\n\nActive Persona: ${persona.name}\n${persona.systemAddendum}`;

    let hist = directHistories.get(sessionId);
    if (!hist) {
      message = withHistory(message, history);
      hist = [{ role: "system", content: systemPrompt }];
      directHistories.set(sessionId, hist);
    } else {
      hist[0] = { role: "system", content: systemPrompt };
    }
    hist.push({ role: "user", content: message });

    const toolByName = new Map(contract.tools.map((t) => [t.name, t]));
    for (let step = 0; step < 6; step++) {
      signal?.throwIfAborted();
      const resp = await fetch(`${apiBase.replace(/\/$/, "")}/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey || "local"}` },
        body: JSON.stringify({ model, messages: hist, tools, temperature: 0.2 }),
        signal,
      });
      if (!resp.ok) {
        const errTxt = await resp.text();
        throw new Error(`Model endpoint HTTP ${resp.status}: ${errTxt.slice(0, 400)}`);
      }
      const data = await resp.json();
      const msg = data.choices?.[0]?.message || {};
      hist.push(msg);

      if (msg.content) {
        broadcast("assistant_chunk", { sessionId, text: msg.content, final: !(msg.tool_calls?.length) });
      }
      if (!msg.tool_calls?.length) {
        return { ok: true, content: msg.content || "" };
      }

      for (const tc of msg.tool_calls) {
        const fnName = tc.function?.name;
        let fnArgs = {};
        try { fnArgs = JSON.parse(tc.function?.arguments || "{}"); } catch {}
        broadcast("tool_call", { sessionId, id: tc.id, name: fnName, args: fnArgs });

        const toolDef = toolByName.get(fnName);
        const isMutatingCall =
          Boolean(toolDef && toolDef.read_only === false) &&
          !(fnName === "fortiswitch_api" && (fnArgs.operation === "cmdb_get" || fnArgs.operation === "monitor_get")) &&
          fnName !== "fortinet_backup_snapshot";

        const toolResult = await callToolPreviewOnly(fnName, fnArgs);
        broadcast("tool_result", { sessionId, id: tc.id, name: fnName, result: toolResult });

        if (
          toolDef &&
          (isMutatingCall ||
            toolResult?.dry_run === true ||
            toolResult?.status === "blocked_confirmation_required" ||
            toolResult?.preview_only === true)
        ) {
          const permId = `direct_perm_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          pendingDirectApprovals.set(permId, {
            sessionId,
            toolName: fnName,
            toolArgs: fnArgs,
            fingerprintSha256: toolResult?.fingerprint_sha256 || null,
          });
          announcePermission({
            permissionId: permId,
            session_id: sessionId,
            mode: "direct_mcp",
            toolCall: {
              title: `${fnName} (${fnArgs.action || fnArgs.method || fnArgs.operation || "apply"})`,
              kind: "execute",
              rawInput: fnArgs,
              diff: toolResult,
            },
          });
        }

        hist.push({ role: "tool", tool_call_id: tc.id, name: fnName, content: JSON.stringify(toolResult) });
      }
    }
    return { ok: true };
  }

  // Shared human-approval executor (called by /api/approve OR directly by Electron ipcMain!)
  async function executeApproval(permission_id, approved) {
    pendingApprovals.delete(permission_id);

    if (pendingDirectApprovals.has(permission_id)) {
      const entry = pendingDirectApprovals.get(permission_id);
      pendingDirectApprovals.delete(permission_id);
      if (!approved) {
        broadcast("approval_resolved", { permission_id, approved: false, message: "Rejected by operator." });
        return { status: 200, body: { ok: true, approved: false } };
      }
      const confirmToken = mintHumanApprovalToken(entry.fingerprintSha256);
      if (!confirmToken) {
        const errRes = { status: "error", error: "Preview fingerprint missing; re-run preview before approving." };
        broadcast("approval_resolved", { permission_id, approved: false, result: errRes });
        return { status: 409, body: { ok: false, approved: false, result: errRes } };
      }
      const execArgs = { ...entry.toolArgs, confirm_token: confirmToken };
      if ("dry_run" in execArgs || entry.toolName.includes("mutate") || entry.toolName === "fortiswitch_api") execArgs.dry_run = false;
      if (entry.toolName === "fmg_install_preview_and_push") execArgs.preview_only = false;
      const execRes = await callFortinetMcpTool(entry.toolName, execArgs, { allowLiveApproval: true });
      broadcast("approval_resolved", { permission_id, approved: true, result: execRes });
      return { status: 200, body: { ok: true, approved: true, result: execRes } };
    }

    if (activeAcp && activeAcp.resolvePermission(permission_id, Boolean(approved))) {
      broadcast("approval_resolved", { permission_id, approved: Boolean(approved) });
      return { status: 200, body: { ok: true, approved: Boolean(approved) } };
    }
    return { status: 404, body: { error: "Permission request not found or already resolved." } };
  }

  let actualPort = port;
  const allowedHosts = () => new Set([`127.0.0.1:${actualPort}`, `localhost:${actualPort}`]);
  const allowedOrigins = () => new Set([`http://127.0.0.1:${actualPort}`, `http://localhost:${actualPort}`]);

  const server = http.createServer(async (req, res) => {
    const hostHeader = String(req.headers.host || "").toLowerCase();
    if (!allowedHosts().has(hostHeader)) {
      return sendJson(res, 403, { error: "Forbidden host header." });
    }
    const originHeader = req.headers.origin;
    if (originHeader && !allowedOrigins().has(String(originHeader).toLowerCase())) {
      return sendJson(res, 403, { error: "Forbidden cross-origin request." });
    }
    if (req.method === "POST") {
      const ct = String(req.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
      if (ct !== "application/json") {
        return sendJson(res, 415, { error: "Content-Type must be application/json." });
      }
    }

    const url = new URL(req.url || "/", `http://127.0.0.1:${actualPort}`);
    const pathname = url.pathname;

    try {
      // --- SSE Live Event Stream ---
      if (req.method === "GET" && pathname === "/api/events") {
        const harnesses = await detectHarnesses();
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(`event: hello\ndata: ${JSON.stringify({ ok: true, harnesses })}\n\n`);
        sseClients.add(res);
        req.on("close", () => sseClients.delete(res));
        return;
      }

      // --- Bootstrap State ---
      if (req.method === "GET" && pathname === "/api/state") {
        const [harnesses, projects] = await Promise.all([
          detectHarnesses(url.searchParams.get("refresh") === "1"),
          Promise.resolve(readJsonFile(PROJECTS_FILE, { active_project: "", projects: {} })),
        ]);
        const contract = getMcpContract();
        const skills = fs
          .readdirSync(SKILLS_DIR)
          .filter((f) => f.endsWith(".md"))
          .sort()
          .map((f) => {
            const raw = fs.readFileSync(path.join(SKILLS_DIR, f), "utf8");
            const id = f.replace(/\.md$/, "");
            const nameM = raw.match(/^name:\s*(.+)$/m);
            const prodM = raw.match(/^products:\s*\[([^\]]*)\]/m);
            return {
              id,
              name: nameM ? nameM[1].trim() : id,
              products: prodM ? prodM[1].split(",").map((s) => s.trim()).filter(Boolean) : [],
              markdown: raw,
            };
          });
        return sendJson(res, 200, {
          desktop: Boolean(desktopIpcSecret),
          keychain: Boolean(secretStore),
          keychainKeys: secretStore ? secretStore.listKeys() : [],
          harnesses,
          projects,
          projectsData: projects,
          settings: readJsonFile(SETTINGS_FILE, DEFAULT_SETTINGS),
          threads: listThreads(),
          artifacts: readJsonFile(ARTIFACTS_FILE, []),
          routines: readJsonFile(ROUTINES_FILE, DEFAULT_ROUTINES),
          pendingApprovals: [...pendingApprovals.values()],
          activeRun: activeRun && { session_id: activeRun.session_id, harness: activeRun.harness, started_at: activeRun.started_at },
          personas: AGENT_PERSONAS,
          skills,
          mcpTools: contract.tools.map((t) => ({ name: t.name, category: t.category, read_only: t.read_only, description: t.description, input_schema: t.input_schema })),
        });
      }

      // --- Settings Persistence ---
      if (req.method === "GET" && pathname === "/api/settings") {
        return sendJson(res, 200, readJsonFile(SETTINGS_FILE, DEFAULT_SETTINGS));
      }
      if (req.method === "POST" && pathname === "/api/settings") {
        const body = await readJsonBody(req);
        const next = { ...readJsonFile(SETTINGS_FILE, DEFAULT_SETTINGS), ...body };
        writeJsonAtomic(SETTINGS_FILE, next);
        return sendJson(res, 200, { ok: true, settings: next });
      }

      // --- Persistent Per-Thread Storage ---
      if (req.method === "GET" && pathname === "/api/threads") {
        return sendJson(res, 200, { threads: listThreads() });
      }
      if (req.method === "POST" && pathname === "/api/threads") {
        const body = await readJsonBody(req);
        if (Array.isArray(body.threads)) {
          for (const t of body.threads) if (t?.id) saveOneThread(t);
          return sendJson(res, 200, { ok: true, count: body.threads.length });
        }
        if (body.id) saveOneThread(body);
        return sendJson(res, 200, { ok: true, threads: listThreads() });
      }
      if (req.method === "DELETE" && pathname.startsWith("/api/threads/")) {
        const tid = decodeURIComponent(pathname.slice("/api/threads/".length));
        deleteOneThread(tid);
        directHistories.delete(tid);
        return sendJson(res, 200, { ok: true, id: tid });
      }

      // --- Persistent Artifacts ---
      if (req.method === "GET" && pathname === "/api/artifacts") {
        return sendJson(res, 200, { artifacts: readJsonFile(ARTIFACTS_FILE, []) });
      }
      if (req.method === "POST" && pathname === "/api/artifacts") {
        const body = await readJsonBody(req);
        const list = readJsonFile(ARTIFACTS_FILE, []);
        const idx = list.findIndex((a) => a.id === body.id);
        if (idx >= 0) list[idx] = { ...list[idx], ...body, updatedAt: Date.now() };
        else list.unshift({ ...body, updatedAt: Date.now() });
        writeJsonAtomic(ARTIFACTS_FILE, list.slice(0, 100));
        return sendJson(res, 200, { ok: true, artifacts: list });
      }
      if (req.method === "DELETE" && pathname.startsWith("/api/artifacts/")) {
        const aid = decodeURIComponent(pathname.slice("/api/artifacts/".length));
        const list = readJsonFile(ARTIFACTS_FILE, []).filter((a) => a.id !== aid);
        writeJsonAtomic(ARTIFACTS_FILE, list);
        return sendJson(res, 200, { ok: true, id: aid });
      }

      // --- Server-Side Scheduled Routines ---
      if (req.method === "GET" && pathname === "/api/routines") {
        return sendJson(res, 200, { routines: readJsonFile(ROUTINES_FILE, DEFAULT_ROUTINES) });
      }
      if (req.method === "POST" && pathname === "/api/routines") {
        const body = await readJsonBody(req);
        const list = readJsonFile(ROUTINES_FILE, DEFAULT_ROUTINES);
        const id = String(body.id || body.name || `routine-${Date.now()}`).toLowerCase().replace(/[^a-z0-9-_]/g, "-");
        const entry = {
          id,
          name: body.name || id,
          schedule_minutes: Number(body.schedule_minutes || 0),
          enabled: Boolean(body.enabled),
          tool: body.tool || "fortinet_inventory_list",
          args: body.args || {},
          last_run_at: body.last_run_at || null,
          last_status: body.last_status || null,
          last_summary: body.last_summary || null,
        };
        const idx = list.findIndex((r) => r.id === id);
        if (idx >= 0) list[idx] = { ...list[idx], ...entry };
        else list.unshift(entry);
        writeJsonAtomic(ROUTINES_FILE, list);
        return sendJson(res, 200, { ok: true, routine: entry, routines: list });
      }
      if (req.method === "POST" && pathname.startsWith("/api/routines/") && pathname.endsWith("/run")) {
        const rid = decodeURIComponent(pathname.slice("/api/routines/".length, -"/run".length));
        const out = await executeRoutineById(rid);
        if (!out) return sendJson(res, 404, { error: `Routine '${rid}' not found.` });
        return sendJson(res, 200, { ok: true, ...out });
      }
      if (req.method === "DELETE" && pathname.startsWith("/api/routines/")) {
        const rid = decodeURIComponent(pathname.slice("/api/routines/".length));
        const list = readJsonFile(ROUTINES_FILE, DEFAULT_ROUTINES).filter((r) => r.id !== rid);
        writeJsonAtomic(ROUTINES_FILE, list);
        return sendJson(res, 200, { ok: true, id: rid });
      }

      // --- Live Device Connectivity Test ---
      if (req.method === "POST" && pathname === "/api/devices/test") {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await testDeviceConnection(body.device_id));
      }

      // --- Projects & Devices CRUD ---
      const projectRoutes = { "/api/projects": null, "/api/projects/active": "set_active", "/api/projects/device": "upsert_device" };
      if (req.method === "POST" && Object.hasOwn(projectRoutes, pathname)) {
        const body = await readJsonBody(req);
        body.action ||= projectRoutes[pathname];
        const data = readJsonFile(PROJECTS_FILE, { active_project: "", projects: {} });
        if (body.action === "set_active" && body.project_id && data.projects[body.project_id]) {
          data.active_project = body.project_id;
        } else if (body.action === "create_project" && body.project_id) {
          const pid = body.project_id.toLowerCase().replace(/[^a-z0-9-_]/g, "-");
          data.projects[pid] = { description: body.description || "", devices: {} };
          data.active_project = pid;
        } else if (body.action === "upsert_device" && body.device_id) {
          const pid = body.project_id || data.active_project;
          data.projects[pid].devices[body.device_id] = {
            product: body.product || "fortigate",
            version: body.version || "7.6.9",
            host: body.host || "https://192.168.1.99",
            token_env: body.token_env || "FGT_TOKEN",
            vdom: body.vdom || "root",
            adom: body.adom || "root",
            verify_ssl: body.verify_ssl !== false,
            role: body.role || "managed",
          };
        } else if (body.action === "delete_device" && body.device_id) {
          const pid = body.project_id || data.active_project;
          delete data.projects[pid]?.devices?.[body.device_id];
        }
        writeJsonAtomic(PROJECTS_FILE, data);
        syncAgentsMd();
        return sendJson(res, 200, { ok: true, projects: data });
      }

      // --- Custom Skills CRUD ---
      if (req.method === "POST" && pathname === "/api/skills") {
        const body = await readJsonBody(req);
        const id = String(body.id || body.name || "custom-skill").toLowerCase().replace(/[^a-z0-9-_]/g, "-");
        const mdPath = path.join(SKILLS_DIR, `${id}.md`);
        if (body.action === "delete") {
          if (fs.existsSync(mdPath)) fs.unlinkSync(mdPath);
        } else {
          fs.writeFileSync(mdPath, String(body.markdown || `# ${id}\n`), "utf8");
        }
        syncAgentsMd();
        return sendJson(res, 200, { ok: true, id });
      }
      if (req.method === "DELETE" && pathname.startsWith("/api/skills/")) {
        const id = decodeURIComponent(pathname.slice("/api/skills/".length)).toLowerCase().replace(/[^a-z0-9-_]/g, "-");
        const mdPath = path.join(SKILLS_DIR, `${id}.md`);
        if (!fs.existsSync(mdPath)) return sendJson(res, 404, { error: `Skill '${id}' not found.` });
        fs.unlinkSync(mdPath);
        syncAgentsMd();
        return sendJson(res, 200, { ok: true, id });
      }

      // --- Direct Fortinet MCP Tool Call (Always Preview-Only & Allowlisted!) ---
      if (req.method === "POST" && pathname === "/api/mcp/call") {
        const body = await readJsonBody(req);
        const result = await callToolPreviewOnly(body.tool, body.args || {});
        return sendJson(res, result?.error?.startsWith("Unknown or disallowed") ? 400 : 200, result);
      }

      // --- Local Privacy Anonymizer (Native Node ESM — ~1ms, Zero Python!) ---
      if (req.method === "POST" && pathname === "/api/anonymize") {
        const body = await readJsonBody(req);
        const result = anonymizeText(body.text || "", body.redact_words || []);
        return sendJson(res, 200, result);
      }

      // --- Agent Chat Dispatch ---
      if (req.method === "POST" && pathname === "/api/chat") {
        const body = await readJsonBody(req);
        const savedSettings = readJsonFile(SETTINGS_FILE, DEFAULT_SETTINGS);
        const harness = body.harness || savedSettings.harness || "opencode";
        const persona = AGENT_PERSONAS.find((p) => p.id === body.persona) || AGENT_PERSONAS[0];
        let text = String(body.message || "");
        const shouldMask = body.mask_locally !== undefined ? Boolean(body.mask_locally) : Boolean(savedSettings.mask_locally);
        if (shouldMask) {
          const masked = anonymizeText(text, body.redact_words || savedSettings.redact_words || []);
          if (!masked || typeof masked.scrubbed !== "string" || (Array.isArray(masked.leaks) && masked.leaks.length > 0)) {
            return sendJson(res, 500, {
              error: "Local privacy masking failed or detected residual sensitive data; message was NOT sent.",
              details: masked?.leaks || "anonymizer_failed",
            });
          }
          text = masked.scrubbed;
        }

        const run = beginRun(body.session_id || "default", harness);
        const session_id = run.session_id;

        if (harness === "direct") {
          runDirectAgentTurn({
            sessionId: session_id,
            message: text,
            personaId: persona.id,
            apiBase: body.api_base || savedSettings.api_base || "http://localhost:8000/v1",
            model: body.model || savedSettings.direct_model || "thinkingmachines/Inkling-2-Mini",
            apiKey: body.api_key || savedSettings.api_key || "local",
            history: body.history,
            signal: run.abort.signal,
          })
            .then(() => broadcast("direct_done", { session_id, harness }))
            .catch((err) => {
              if (run.cancelled) broadcast("direct_done", { session_id, harness, cancelled: true });
              else broadcast("error", { session_id, harness, message: err.cause?.message ? `${err.message}: ${err.cause.message}` : err.message });
            })
            .finally(() => endRun(run));
          return sendJson(res, 202, { ok: true, harness: "direct" });
        }

        const customCmd =
          harness === "custom" && (body.custom_acp_cmd || savedSettings.custom_acp_cmd)
            ? { cmd: body.custom_acp_cmd || savedSettings.custom_acp_cmd, args: body.custom_acp_args || savedSettings.custom_acp_args || [] }
            : null;
        const effModel = body.model !== undefined && body.model !== "" ? body.model : savedSettings.model || "";
        const enriched = `[Active FortiAgent Persona: ${persona.name}]\n${persona.systemAddendum}\n\nUser request:\n${text}`;
        ensureAcp(harness, effModel, customCmd)
          .then(async (client) => {
            const fresh = await selectAcpSession(client, body.session_id);
            if (run.cancelled) return { stopReason: "cancelled" };
            return client.prompt(fresh ? withHistory(enriched, body.history) : enriched);
          })
          .then((resObj) => broadcast("acp_done", { session_id, harness, result: resObj }))
          .catch((err) => broadcast("error", { session_id, harness, message: err.message }))
          .finally(() => endRun(run));
        return sendJson(res, 202, { ok: true, harness });
      }

      // --- Cancel Active Run ---
      if (req.method === "POST" && pathname === "/api/cancel") {
        const run = activeRun;
        if (!run) return sendJson(res, 200, { ok: true, cancelled: false });
        run.cancelled = true;
        for (const [id, reqEntry] of pendingApprovals) {
          if (reqEntry.session_id !== run.session_id) continue;
          pendingApprovals.delete(id);
          pendingDirectApprovals.delete(id);
          activeAcp?.resolvePermission(id, false);
          broadcast("approval_resolved", { permission_id: id, approved: false, message: "Cancelled with the run." });
        }
        if (run.harness === "direct") run.abort.abort();
        else await activeAcp?.cancel();
        return sendJson(res, 200, { ok: true, cancelled: true });
      }

      // --- Human-in-the-Loop Approval / Rejection ---
      if (req.method === "POST" && pathname === "/api/approve") {
        // In Electron desktop mode, HTTP /api/approve is strictly gated behind IPC-only secret!
        if (desktopIpcSecret) {
          const supplied = String(req.headers["x-fortiagent-ipc"] || "");
          if (supplied.length !== desktopIpcSecret.length || !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(desktopIpcSecret))) {
            return sendJson(res, 403, { error: "Approvals in Desktop mode must originate from the native IPC operator channel." });
          }
        } else {
          const originH = String(req.headers.origin || "").toLowerCase();
          if (!allowedOrigins().has(originH) || !hasValidOperatorCookie(req)) {
            return sendJson(res, 403, { error: "Operator browser session required to approve live actions." });
          }
        }
        const body = await readJsonBody(req);
        const out = await executeApproval(body.permission_id, body.approved);
        return sendJson(res, out.status, out.body);
      }

      // --- Static Frontend Assets ---
      const relPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const safePath = path.normalize(path.join(PUBLIC_DIR, relPath));
      if (!safePath.startsWith(PUBLIC_DIR) || !fs.existsSync(safePath) || fs.statSync(safePath).isDirectory()) {
        res.writeHead(404);
        res.end("Not Found");
        return;
      }
      const ext = path.extname(safePath);
      const headers = { "Content-Type": MIME[ext] || "application/octet-stream" };
      if (pathname === "/" || pathname === "/index.html") {
        headers["Set-Cookie"] = `${OPERATOR_COOKIE_NAME}=${OPERATOR_COOKIE_VALUE}; Path=/; HttpOnly; SameSite=Strict`;
      }
      res.writeHead(200, headers);
      fs.createReadStream(safePath).pipe(res);
    } catch (err) {
      sendJson(res, 500, { error: err.message || String(err) });
    }
  });

  // Pre-warm harness cache asynchronously on startup (zero blocking!)
  detectHarnesses(true).catch(() => {});

  return {
    server,
    executeApproval,
    start: () =>
      new Promise((resolve) => {
        server.listen(port, "127.0.0.1", () => {
          actualPort = server.address().port;
          resolve({ port: actualPort, url: `http://127.0.0.1:${actualPort}` });
        });
      }),
    stop: () => {
      clearInterval(keepaliveTimer);
      clearInterval(routineTimer);
      activeAcp?.stop();
      for (const res of sseClients) {
        try { res.end(); } catch {}
      }
      sseClients.clear();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

// Auto-start when invoked directly (`node server.mjs`)
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const studio = createStudioServer();
  studio.start().then(({ url }) => {
    console.log(`FortiAgent Studio listening on ${url}`);
  });
}
