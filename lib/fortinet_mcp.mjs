/**
 * Native Async Node.js ESM Fortinet Security Fabric 14-Tool Runtime (7.6 & 8.0).
 * Zero Python dependency! Non-blocking HTTP/HTTPS with per-device TLS verification,
 * OS Keychain / env token lookup, strict read-only CLI allowlist, fail-loud CIS audit,
 * and in-memory HMAC-SHA256 payload+host-bound human approval verification.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";

const HIGH_RISK_PREFIXES = [
  "system/interface",
  "system/admin",
  "system/ha",
  "system/global",
  "router/",
  "system/vdom",
];

const READONLY_CLI_PREFIXES = ["get ", "show ", "diagnose "];
const FORBIDDEN_CLI_TOKENS = [
  "factoryreset",
  "execute ",
  "config ",
  "delete ",
  "purge",
  "reboot",
  "shutdown",
  "format ",
];

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

export function sha256Hex(str) {
  return crypto.createHash("sha256").update(str, "utf8").digest("hex");
}

function httpJsonRequest({ url, method = "GET", headers = {}, body = null, verifySsl = true, timeoutMs = 20000 }) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const isHttps = parsed.protocol === "https:";
    const mod = isHttps ? https : http;
    const reqHeaders = { ...headers };
    let payloadBuf = null;
    if (body !== null && body !== undefined) {
      payloadBuf = Buffer.from(JSON.stringify(body), "utf8");
      reqHeaders["Content-Type"] = "application/json";
      reqHeaders["Content-Length"] = String(payloadBuf.length);
    }

    const req = mod.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: parsed.pathname + parsed.search,
        method: method.toUpperCase(),
        headers: reqHeaders,
        rejectUnauthorized: isHttps ? Boolean(verifySsl) : undefined,
        timeout: timeoutMs,
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          const code = res.statusCode || 0;
          if (code >= 400) {
            return resolve({ status: "error", http_status: code, error: raw.slice(0, 600) });
          }
          try {
            resolve(raw ? JSON.parse(raw) : {});
          } catch {
            resolve({ status: "error", http_status: code, error: `Non-JSON response: ${raw.slice(0, 300)}` });
          }
        });
      },
    );

    req.on("timeout", () => {
      req.destroy(new Error(`Request timed out after ${timeoutMs}ms`));
    });
    req.on("error", (err) => reject(err));
    if (payloadBuf) req.write(payloadBuf);
    req.end();
  });
}

export class FortinetFabricClient {
  constructor(projectsFile, { tokenResolver = null, approvalHmacKey = "" } = {}) {
    this.projectsFile = projectsFile;
    this.tokenResolver = tokenResolver; // optional (envName, deviceId) => string | null (OS Keychain in Electron!)
    this.approvalHmacKey = approvalHmacKey;
  }

  _loadConfig() {
    return JSON.parse(fs.readFileSync(this.projectsFile, "utf8"));
  }

  _activeProject(projectId = null) {
    const cfg = this._loadConfig();
    const pid = projectId || cfg.active_project;
    const projects = cfg.projects || {};
    if (!(pid in projects)) {
      throw new Error(`Unknown project '${pid}'. Available: ${Object.keys(projects).join(", ")}`);
    }
    return { pid, proj: projects[pid] };
  }

  _device(deviceId, projectId = null) {
    const { proj } = this._activeProject(projectId);
    const devs = proj.devices || {};
    if (!(deviceId in devs)) {
      throw new Error(`Unknown device '${deviceId}'. Available: ${Object.keys(devs).join(", ")}`);
    }
    return devs[deviceId];
  }

  _resolveToken(dev, deviceId = "") {
    const envName = dev.token_env || "";
    if (this.tokenResolver) {
      const secret = this.tokenResolver(envName, deviceId);
      if (secret) return secret;
    }
    const tok = envName ? process.env[envName] || "" : "";
    if (!tok) {
      throw new Error(`Missing API token in environment variable '${envName || "FGT_TOKEN"}' (or OS Keychain).`);
    }
    return tok;
  }

  _hasToken(dev, deviceId = "") {
    const envName = dev.token_env || "";
    if (this.tokenResolver && this.tokenResolver(envName, deviceId)) return true;
    return Boolean(envName && process.env[envName]);
  }

  async _rest(dev, deviceId, method, apiPath, payload = null, timeoutMs = 20000) {
    const url = dev.host.replace(/\/+$/, "") + apiPath;
    const token = this._resolveToken(dev, deviceId);
    return httpJsonRequest({
      url,
      method,
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      body: payload,
      verifySsl: dev.verify_ssl !== false,
      timeoutMs,
    });
  }

  async _fmgRpc(dev, deviceId, method, params) {
    const url = dev.host.replace(/\/+$/, "") + "/jsonrpc";
    const token = this._resolveToken(dev, deviceId);
    return httpJsonRequest({
      url,
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      body: { id: 1, method, params },
      verifySsl: dev.verify_ssl !== false,
      timeoutMs: 30000,
    });
  }

  static fingerprintDigest(fp) {
    return sha256Hex(canonicalJson(fp));
  }

  _issuePreviewId() {
    return "prev_" + crypto.randomBytes(18).toString("base64url");
  }

  _verifyConfirmToken(token, expectedFp, overrideHmacKey = "") {
    const key = overrideHmacKey || this.approvalHmacKey || "";
    if (!token || !key) return false;
    const parts = String(token).split(".");
    if (parts.length !== 4 || parts[0] !== "approved") return false;
    const [, expStr, nonce, sig] = parts;
    const exp = Number(expStr);
    if (!Number.isFinite(exp) || Date.now() / 1000 > exp) return false;
    const fpHash = FortinetFabricClient.fingerprintDigest(expectedFp);
    const expectedSig = crypto.createHmac("sha256", key).update(`${exp}:${nonce}:${fpHash}`).digest("hex");
    if (expectedSig.length !== sig.length) return false;
    return crypto.timingSafeEqual(Buffer.from(expectedSig), Buffer.from(sig));
  }

  // --- Tool 1 ---
  async fortinet_inventory_list({ project_id = null, product_filter = "all" } = {}) {
    const { pid, proj } = this._activeProject(project_id);
    const devices = [];
    for (const [device_id, d] of Object.entries(proj.devices || {})) {
      if (product_filter !== "all" && d.product !== product_filter) continue;
      devices.push({
        device_id,
        product: d.product,
        version: d.version,
        host: d.host,
        role: d.role,
        vdom_or_adom: d.vdom || d.adom || "root",
        token_configured: this._hasToken(d, device_id),
      });
    }
    return { project: pid, devices };
  }

  // --- Tool 2 ---
  async fortinet_schema_lookup({ product, version, endpoint, device_id = null } = {}) {
    if ((product === "fortigate" || product === "fortiswitch") && device_id) {
      const dev = this._device(device_id);
      let ep = String(endpoint || "").replace(/^\/+/, "");
      if (!ep.startsWith("api/")) ep = `api/v2/cmdb/${ep}`;
      return this._rest(dev, device_id, "GET", `/${ep}?action=schema`);
    }
    return {
      status: "hint",
      product,
      version,
      endpoint,
      note: "Pass a connected device_id for live ?action=schema introspection, or query local 7.6/8.0 schema index.",
    };
  }

  // --- Tool 3 (STRICTLY NON-COMMITTING ON FORTIMANAGER!) ---
  async fortinet_backup_snapshot({ device_id, reason = "", vdom_or_adom = "root" } = {}) {
    const dev = this._device(device_id);
    if (dev.product === "fortigate") {
      return this._rest(dev, device_id, "POST", `/api/v2/monitor/system/config-revision/save?vdom=${vdom_or_adom}`, {
        comments: String(reason).slice(0, 200),
      });
    }
    if (dev.product === "fortimanager") {
      return {
        status: "unsupported",
        product: "fortimanager",
        device_id,
        reason: "FortiManager workspace commit is a write operation and is never executed by fortinet_backup_snapshot.",
      };
    }
    return { status: "unsupported", product: dev.product };
  }

  // --- Tool 4 ---
  async fortigate_cmdb_get({ device_id, path: p, name, vdom = "root", mkey = null, filter_expr = null, filter = null } = {}) {
    const dev = this._device(device_id);
    let ep = `/api/v2/cmdb/${String(p).replace(/^\/+|\/+$/g, "")}/${String(name).replace(/^\/+|\/+$/g, "")}`;
    if (mkey) ep += `/${mkey}`;
    const qs = [`vdom=${encodeURIComponent(vdom)}`];
    const effFilter = filter_expr || filter;
    if (effFilter) qs.push(`filter=${encodeURIComponent(effFilter)}`);
    return this._rest(dev, device_id, "GET", `${ep}?${qs.join("&")}`);
  }

  // --- Tool 5 (SAFETY-GATED) ---
  async fortigate_cmdb_mutate(
    {
      device_id,
      action,
      path: p,
      name,
      impact_summary = "",
      vdom = "root",
      mkey = null,
      payload = null,
      move_position = null,
      move_target_mkey = null,
      dry_run = true,
      confirm_token = null,
    } = {},
    { approvalHmacKey = "" } = {},
  ) {
    const dev = this._device(device_id);
    const rel = `${String(p).replace(/^\/+|\/+$/g, "")}/${String(name).replace(/^\/+|\/+$/g, "")}`;
    const isHighRisk = action === "delete" || HIGH_RISK_PREFIXES.some((pre) => rel.startsWith(pre));
    const payloadHash = sha256Hex(canonicalJson({ move_position, move_target_mkey, payload }));
    const fp = { action, device_id, host: dev.host, mkey, payload_sha256: payloadHash, rel, vdom };

    if (!dry_run && !this._verifyConfirmToken(confirm_token, fp, approvalHmacKey)) {
      return {
        status: "blocked_confirmation_required",
        high_risk: isHighRisk,
        reason: `Live action '${action}' on '${rel}' requires a valid human-approved token from a prior dry_run=true preview.`,
        impact_summary,
      };
    }

    let currentState = null;
    if (dry_run && mkey) {
      try {
        currentState = await this.fortigate_cmdb_get({ device_id, path: p, name, vdom, mkey });
      } catch (e) {
        currentState = { note: `Could not fetch live current_state: ${e.message}` };
      }
    }

    if (dry_run) {
      return {
        dry_run: true,
        high_risk: isHighRisk,
        impact_summary,
        current_state: currentState,
        proposed: { action, endpoint: `/api/v2/cmdb/${rel}`, mkey, payload },
        preview_id: this._issuePreviewId(),
        fingerprint_sha256: FortinetFabricClient.fingerprintDigest(fp),
        next_step: "Await explicit operator approval in FortiAgent Studio UI before applying live.",
      };
    }

    const ep = `/api/v2/cmdb/${rel}`;
    if (action === "create") return this._rest(dev, device_id, "POST", `${ep}?vdom=${vdom}`, payload || {});
    if (action === "update") return this._rest(dev, device_id, "PUT", `${mkey ? `${ep}/${mkey}` : ep}?vdom=${vdom}`, payload || {});
    if (action === "delete") {
      if (!mkey) throw new Error("mkey is required for delete");
      return this._rest(dev, device_id, "DELETE", `${ep}/${mkey}?vdom=${vdom}`);
    }
    if (action === "move") {
      if (!(mkey && move_position && move_target_mkey)) throw new Error("mkey, move_position, and move_target_mkey are required for move");
      return this._rest(dev, device_id, "PUT", `${ep}/${mkey}?vdom=${vdom}&action=move&${move_position}=${move_target_mkey}`);
    }
    throw new Error(`Unsupported action: ${action}`);
  }

  // --- Tool 6 ---
  async fortigate_monitor_get({ device_id, path: p, name, vdom = "root", params = null } = {}) {
    const dev = this._device(device_id);
    const qs = [`vdom=${encodeURIComponent(vdom)}`];
    if (params && typeof params === "object") {
      for (const [k, v] of Object.entries(params)) qs.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
    }
    return this._rest(
      dev,
      device_id,
      "GET",
      `/api/v2/monitor/${String(p).replace(/^\/+|\/+$/g, "")}/${String(name).replace(/^\/+|\/+$/g, "")}?${qs.join("&")}`,
    );
  }

  // --- Tool 7 (STRICT ALLOWLIST) ---
  async fortigate_cli_readonly({ device_id, commands = [], vdom = "root", max_lines = 200 } = {}) {
    for (const cmd of commands) {
      const cl = String(cmd || "").trim().toLowerCase();
      if (!READONLY_CLI_PREFIXES.some((pre) => cl.startsWith(pre))) {
        return { status: "blocked", reason: `Command rejected (must start with get/show/diagnose): ${cmd}` };
      }
      if (FORBIDDEN_CLI_TOKENS.some((bad) => cl.includes(bad))) {
        return { status: "blocked", reason: `Command contains forbidden write/destructive token: ${cmd}` };
      }
    }
    return {
      status: "validated_readonly",
      device_id,
      vdom,
      max_lines,
      commands,
      note: "Attach SSH transport to execute validated read-only diagnostic commands.",
    };
  }

  // --- Tool 8 ---
  async fmg_jsonrpc_get({ device_id, url, fields = null, loadsub = 1, filter = null } = {}) {
    const dev = this._device(device_id);
    const param = { url, loadsub };
    if (fields) param.fields = fields;
    if (filter) param.filter = filter;
    return this._fmgRpc(dev, device_id, "get", [param]);
  }

  // --- Tool 9 (SAFETY-GATED + WORKSPACE LOCK) ---
  async fmg_jsonrpc_mutate(
    { device_id, method, url, adom = "root", impact_summary = "", data = null, auto_workspace_lock = true, dry_run = true, confirm_token = null } = {},
    { approvalHmacKey = "" } = {},
  ) {
    const dev = this._device(device_id);
    const dataHash = sha256Hex(canonicalJson(data));
    const fp = { adom, data_sha256: dataHash, device_id, host: dev.host, method, url };

    if (dry_run) {
      return {
        dry_run: true,
        impact_summary,
        planned_steps: [
          auto_workspace_lock ? `LOCK /dvmdb/adom/${adom}/workspace/lock` : "no lock",
          `${String(method).toUpperCase()} ${url}`,
          auto_workspace_lock ? `COMMIT /dvmdb/adom/${adom}/workspace/commit` : "no commit",
          auto_workspace_lock ? `UNLOCK /dvmdb/adom/${adom}/workspace/unlock` : "no unlock",
        ],
        data,
        preview_id: this._issuePreviewId(),
        fingerprint_sha256: FortinetFabricClient.fingerprintDigest(fp),
      };
    }

    if (!this._verifyConfirmToken(confirm_token, fp, approvalHmacKey)) {
      return {
        status: "blocked_confirmation_required",
        reason: `Live FortiManager '${method}' on '${url}' requires a valid human-approved token from a prior dry_run=true preview.`,
      };
    }

    if (auto_workspace_lock) await this._fmgRpc(dev, device_id, "exec", [{ url: `/dvmdb/adom/${adom}/workspace/lock` }]);
    try {
      const res = await this._fmgRpc(dev, device_id, method, [{ url, data: data || {} }]);
      if (auto_workspace_lock) await this._fmgRpc(dev, device_id, "exec", [{ url: `/dvmdb/adom/${adom}/workspace/commit` }]);
      return res;
    } finally {
      if (auto_workspace_lock) {
        try { await this._fmgRpc(dev, device_id, "exec", [{ url: `/dvmdb/adom/${adom}/workspace/unlock` }]); } catch {}
      }
    }
  }

  // --- Tool 10 ---
  async fmg_install_preview_and_push(
    { device_id, adom = "root", scope = [], pkg = null, preview_only = true, confirm_token = null } = {},
    { approvalHmacKey = "" } = {},
  ) {
    const dev = this._device(device_id);
    const fp = { adom, device_id, host: dev.host, pkg, scope };
    if (preview_only) {
      const res = await this._fmgRpc(dev, device_id, "exec", [
        { url: "/securityconsole/install/package", data: { adom, pkg, scope, flags: ["preview"] } },
      ]);
      return {
        preview_only: true,
        fmg_response: res,
        preview_id: this._issuePreviewId(),
        fingerprint_sha256: FortinetFabricClient.fingerprintDigest(fp),
      };
    }
    if (!this._verifyConfirmToken(confirm_token, fp, approvalHmacKey)) {
      return { status: "blocked_confirmation_required", reason: "Run preview_only=true first and confirm diff." };
    }
    return this._fmgRpc(dev, device_id, "exec", [{ url: "/securityconsole/install/package", data: { adom, pkg, scope } }]);
  }

  // --- Tool 11 ---
  async faz_log_search({ device_id, adom = "root", logtype = "traffic", time_range = {}, filter_expr = "", filter = "", device_filter = "", limit = 100 } = {}) {
    const dev = this._device(device_id);
    const param = {
      url: `/logview/adom/${adom}/logsearch`,
      apiver: 3,
      logtype,
      "time-range": time_range,
      filter: filter_expr || filter,
      limit,
    };
    if (device_filter) param.device = [{ devname: device_filter }];
    return this._fmgRpc(dev, device_id, "add", [param]);
  }

  // --- Tool 12 ---
  async faz_alerts_and_events({ device_id, adom = "root", query_type = "alerts", severity_min = null } = {}) {
    const dev = this._device(device_id);
    const urlMap = {
      alerts: `/eventmgmt/adom/${adom}/alerts/count`,
      incidents: `/incidentmgmt/adom/${adom}/incidents/count`,
      event_handlers: `/cli/adom/${adom}/config/system/alert-event`,
      log_rate_status: "/sys/status",
    };
    const param = { url: urlMap[query_type] || "/sys/status" };
    if (severity_min) param.filter = `severity>=${severity_min}`;
    return this._fmgRpc(dev, device_id, "get", [param]);
  }

  // --- Tool 13 ---
  async fortiswitch_api(
    { device_id, operation = "monitor_get", path: p, name, mkey = null, payload = null, dry_run = true, impact_summary = "", confirm_token = null } = {},
    opts = {},
  ) {
    if (operation === "cmdb_get") return this.fortigate_cmdb_get({ device_id, path: p, name, mkey });
    if (operation === "monitor_get") return this.fortigate_monitor_get({ device_id, path: p, name });
    return this.fortigate_cmdb_mutate(
      { device_id, action: "update", path: p, name, impact_summary: impact_summary || "FortiSwitch update", mkey, payload, dry_run, confirm_token },
      opts,
    );
  }

  // --- Tool 14 (FAIL-LOUD CIS & 7.6/8.0 HARDENING AUDIT) ---
  async fortinet_security_audit({ device_ids = [], frameworks = ["CIS"], include_remediation_cli = true } = {}) {
    const report = [];
    for (const devId of device_ids) {
      const dev = this._device(devId);
      const findings = [];
      const errors = [];
      let checksRun = 0;

      const checkedGet = async (pathSeg, nameSeg) => {
        let res;
        try {
          res = await this.fortigate_cmdb_get({ device_id: devId, path: pathSeg, name: nameSeg });
        } catch (e) {
          errors.push({ endpoint: `${pathSeg}/${nameSeg}`, error: e.message });
          return null;
        }
        if (res?.status === "error" || (res?.http_status && Number(res.http_status) >= 400)) {
          errors.push({ endpoint: `${pathSeg}/${nameSeg}`, http_status: res.http_status, error: res.error || "HTTP error querying device" });
          return null;
        }
        checksRun += 1;
        return res?.results || [];
      };

      if (dev.product === "fortigate") {
        const ifaces = await checkedGet("system", "interface");
        if (ifaces) {
          for (const inf of ifaces) {
            const acc = String(inf.allowaccess || "");
            if (acc.split(/\s+/).some((p) => p === "http" || p === "telnet")) {
              findings.push({
                severity: "CRITICAL",
                control: "CIS 2.1.1 / Fortinet Best Practices",
                object: `interface:${inf.name}`,
                finding: `Cleartext management protocol enabled (${acc})`,
                remediation_cli: include_remediation_cli
                  ? `config system interface\n  edit "${inf.name}"\n    set allowaccess https ssh ping\n  next\nend`
                  : "",
              });
            }
          }
        }
        const admins = await checkedGet("system", "admin");
        if (admins) {
          for (const adm of admins) {
            if (!adm.trusthost1 || adm.trusthost1 === "0.0.0.0 0.0.0.0") {
              findings.push({
                severity: "HIGH",
                control: "CIS 2.4.1 / Trusted Hosts",
                object: `admin:${adm.name}`,
                finding: "Admin account has no trusted host restriction (0.0.0.0/0)",
                remediation_cli: include_remediation_cli
                  ? `config system admin\n  edit "${adm.name}"\n    set trusthost1 10.0.0.0 255.0.0.0\n  next\nend`
                  : "",
              });
            }
          }
        }
        const policies = await checkedGet("firewall", "policy");
        if (policies) {
          for (const pol of policies) {
            if ((pol.status || "enable") === "enable" && pol.action === "accept" && pol.logtraffic === "disable") {
              findings.push({
                severity: "MEDIUM",
                control: "CIS 4.2 / Policy Logging",
                object: `policy:${pol.policyid}`,
                finding: "Accepted firewall policy has logging disabled",
                remediation_cli: include_remediation_cli
                  ? `config firewall policy\n  edit ${pol.policyid}\n    set logtraffic all\n  next\nend`
                  : "",
              });
            }
          }
        }
      } else {
        errors.push({
          endpoint: "audit",
          error: `Live automated CIS checks currently support fortigate (got ${dev.product}); use FMG/FAZ/FortiSwitch tools.`,
        });
      }

      const auditStatus = errors.length === 0 ? "ok" : checksRun === 0 ? "error" : "partial_error";
      report.push({
        device_id: devId,
        product: dev.product,
        version: dev.version,
        status: auditStatus,
        checks_run: checksRun,
        checks_failed: errors.length,
        errors,
        frameworks,
        findings_count: findings.length,
        findings,
      });
    }
    const overall = report.every((r) => r.status === "ok") ? "ok" : "error";
    return { status: overall, audit_results: report };
  }
}

export const PUBLIC_MCP_TOOLS = new Set([
  "fortinet_inventory_list",
  "fortinet_schema_lookup",
  "fortinet_backup_snapshot",
  "fortigate_cmdb_get",
  "fortigate_cmdb_mutate",
  "fortigate_monitor_get",
  "fortigate_cli_readonly",
  "fmg_jsonrpc_get",
  "fmg_jsonrpc_mutate",
  "fmg_install_preview_and_push",
  "faz_log_search",
  "faz_alerts_and_events",
  "fortiswitch_api",
  "fortinet_security_audit",
]);
