/**
 * Backend Security & Approval Gate Regression Tests for Fabric Studio (11 tests, zero-Python).
 * Works across Windows, macOS, and Linux CI with relative paths only.
 */

import http from "node:http";
import crypto from "node:crypto";
import path from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { AcpHarnessClient } from "../acp_bridge.mjs";
import { FortinetFabricClient } from "../lib/fortinet_mcp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STUDIO_ROOT = path.resolve(__dirname, "..");
const PROJECTS_FILE = path.join(STUDIO_ROOT, "data", "projects.json");
const PORT = Number(process.env.FORTIAGENT_PORT || 4760);

function rawRequest({ method = "GET", path: reqPath = "/", headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: PORT, method, path: reqPath, headers }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (raw += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: raw }));
    });
    req.on("error", reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

// 1. Forged Host header -> 403
const rHost = await rawRequest({ method: "GET", path: "/api/state", headers: { Host: "evil.example:4760" } });
assert.equal(rHost.status, 403);
console.log("PASS 01: Forged Host rejected (HTTP 403)");

// 2. Forged Origin header -> 403
const rOrigin = await rawRequest({
  method: "POST",
  path: "/api/chat",
  headers: { Host: `127.0.0.1:${PORT}`, Origin: "https://evil.example", "Content-Type": "application/json" },
  body: JSON.stringify({ harness: "custom", custom_acp_cmd: "calc.exe", message: "pwn" }),
});
assert.equal(rOrigin.status, 403);
console.log("PASS 02: Cross-origin POST rejected (HTTP 403)");

// 3. POST without application/json -> 415
const rCt = await rawRequest({
  method: "POST",
  path: "/api/chat",
  headers: { Host: `127.0.0.1:${PORT}`, "Content-Type": "text/plain" },
  body: '{"message":"hi"}',
});
assert.equal(rCt.status, 415);
console.log("PASS 03: Non-JSON POST rejected (HTTP 415)");

// 4. Unauthenticated /api/approve (missing Origin or HttpOnly operator cookie) -> 403
const rApproveNoAuth = await rawRequest({
  method: "POST",
  path: "/api/approve",
  headers: { Host: `127.0.0.1:${PORT}`, "Content-Type": "application/json" },
  body: JSON.stringify({ permission_id: "fake", approved: true }),
});
assert.equal(rApproveNoAuth.status, 403);
console.log("PASS 04: Unauthenticated /api/approve rejected (HTTP 403)");

// 5. /api/mcp/call strips forged confirm_token and forces dry_run=true
const rMcp = await rawRequest({
  method: "POST",
  path: "/api/mcp/call",
  headers: { Host: `127.0.0.1:${PORT}`, Origin: `http://127.0.0.1:${PORT}`, "Content-Type": "application/json" },
  body: JSON.stringify({
    tool: "fortigate_cmdb_mutate",
    args: {
      device_id: "fgt-eval-76",
      action: "update",
      path: "firewall",
      name: "address",
      mkey: "web-srv",
      payload: { subnet: "10.0.0.10 255.255.255.255" },
      impact_summary: "test bypass",
      dry_run: false,
      confirm_token: "x",
    },
  }),
});
assert.equal(rMcp.status, 200);
assert.equal(JSON.parse(rMcp.body).dry_run, true);
console.log("PASS 05: /api/mcp/call stripped forged confirm_token & forced dry_run=true");

// 6. Unlisted / private method names rejected (HTTP 400)
for (const badTool of ["_active_project", "_rest", "_token", "nonexistent_tool"]) {
  const rBad = await rawRequest({
    method: "POST",
    path: "/api/mcp/call",
    headers: { Host: `127.0.0.1:${PORT}`, Origin: `http://127.0.0.1:${PORT}`, "Content-Type": "application/json" },
    body: JSON.stringify({ tool: badTool, args: {} }),
  });
  assert.equal(rBad.status, 400);
}
console.log("PASS 06: Private/unlisted tool names (_active_project, _rest, _token) rejected (HTTP 400)");

// 7. Routine saved with dry_run:false forced to preview-only
const testRid = "sec-test-mutate-routine";
try {
  await rawRequest({
    method: "POST",
    path: "/api/routines",
    headers: { Host: `127.0.0.1:${PORT}`, Origin: `http://127.0.0.1:${PORT}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      id: testRid,
      name: "Security Test Mutate Routine",
      schedule_minutes: 0,
      enabled: false,
      tool: "fortigate_cmdb_mutate",
      args: {
        device_id: "fgt-eval-76",
        action: "update",
        path: "firewall",
        name: "address",
        mkey: "web-srv",
        payload: { subnet: "10.0.0.10 255.255.255.255" },
        impact_summary: "routine bypass attempt",
        dry_run: false,
      },
    }),
  });
  const rRun = await rawRequest({
    method: "POST",
    path: `/api/routines/${testRid}/run`,
    headers: { Host: `127.0.0.1:${PORT}`, Origin: `http://127.0.0.1:${PORT}`, "Content-Type": "application/json" },
    body: "{}",
  });
  assert.equal(rRun.status, 200);
  assert.equal(JSON.parse(rRun.body).result?.dry_run, true);
  console.log("PASS 07: Routine with dry_run:false forced to preview-only");
} finally {
  await rawRequest({
    method: "DELETE",
    path: `/api/routines/${testRid}`,
    headers: { Host: `127.0.0.1:${PORT}`, Origin: `http://127.0.0.1:${PORT}` },
  });
}

// 8. ACP bridge scrubs device API tokens & approval secrets from spawned agent environment
process.env.FGT_EVAL_76_TOKEN = "super-secret-fgt-token";
process.env.FORTINET_APPROVAL_HMAC_KEY = "super-secret-hmac";
const acpDummy = new AcpHarnessClient({
  harness: "opencode",
  cwd: STUDIO_ROOT,
  mcpServerPath: path.join(STUDIO_ROOT, "lib", "fortinet_mcp_stdio.mjs"),
  projectsFile: PROJECTS_FILE,
});
const scrubbedEnv = acpDummy._scrubbedAgentEnv();
assert.equal(scrubbedEnv.FGT_EVAL_76_TOKEN, undefined);
assert.equal(scrubbedEnv.FORTINET_APPROVAL_HMAC_KEY, undefined);
delete process.env.FGT_EVAL_76_TOKEN;
delete process.env.FORTINET_APPROVAL_HMAC_KEY;
console.log("PASS 08: ACP bridge scrubs device tokens & HMAC key from agent process env");

// 9. Native Node MCP client preview cannot self-approve (no disk token store)
const client = new FortinetFabricClient(PROJECTS_FILE);
const preview = await client.fortigate_cmdb_mutate({
  device_id: "fgt-eval-76",
  action: "update",
  path: "system",
  name: "admin",
  impact_summary: "harden admin",
  mkey: "admin",
  payload: { trusthost1: "10.0.0.0 255.0.0.0" },
  dry_run: true,
});
assert.equal("confirm_token" in preview, false);
assert.ok(preview.preview_id.startsWith("prev_"));
const selfApply = await client.fortigate_cmdb_mutate({
  device_id: "fgt-eval-76",
  action: "update",
  path: "system",
  name: "admin",
  impact_summary: "harden admin",
  mkey: "admin",
  payload: { trusthost1: "10.0.0.0 255.0.0.0" },
  dry_run: false,
  confirm_token: preview.preview_id,
});
assert.equal(selfApply.status, "blocked_confirmation_required");
console.log("PASS 09: Preview cannot self-approve (zero-Python in-memory HMAC)");

// 10. Valid in-memory HMAC rejects tampered payload AND redirected device host
const hmacKey = "unit-test-hmac-key";
const exp = Math.floor(Date.now() / 1000) + 60;
const nonce = "n123";
const sig = crypto.createHmac("sha256", hmacKey).update(`${exp}:${nonce}:${preview.fingerprint_sha256}`).digest("hex");
const validTok = `approved.${exp}.${nonce}.${sig}`;

const tampered = await client.fortigate_cmdb_mutate(
  {
    device_id: "fgt-eval-76",
    action: "update",
    path: "system",
    name: "admin",
    impact_summary: "harden admin",
    mkey: "admin",
    payload: { trusthost1: "0.0.0.0 0.0.0.0" },
    dry_run: false,
    confirm_token: validTok,
  },
  { approvalHmacKey: hmacKey },
);
assert.equal(tampered.status, "blocked_confirmation_required");

// Simulate host redirection via overridden _device()
const redirectedClient = new FortinetFabricClient(PROJECTS_FILE);
const origDev = redirectedClient._device.bind(redirectedClient);
redirectedClient._device = (id) => ({ ...origDev(id), host: "https://198.51.100.99" });
const redirected = await redirectedClient.fortigate_cmdb_mutate(
  {
    device_id: "fgt-eval-76",
    action: "update",
    path: "system",
    name: "admin",
    impact_summary: "harden admin",
    mkey: "admin",
    payload: { trusthost1: "10.0.0.0 255.0.0.0" },
    dry_run: false,
    confirm_token: validTok,
  },
  { approvalHmacKey: hmacKey },
);
assert.equal(redirected.status, "blocked_confirmation_required");
console.log("PASS 10: In-memory HMAC rejects tampered payload AND redirected device host");

// 11. FortiManager snapshot NEVER calls _fmgRpc / workspace/commit
let fmgCalls = 0;
client._fmgRpc = async () => { fmgCalls += 1; return {}; };
const snap = await client.fortinet_backup_snapshot({ device_id: "fmg-eval-76", reason: "pre-change" });
assert.equal(snap.status, "unsupported");
assert.equal(fmgCalls, 0);
console.log("PASS 11: FortiManager fortinet_backup_snapshot never calls workspace/commit");

console.log("ALL 11 BACKEND SECURITY REGRESSION TESTS PASSED!");
