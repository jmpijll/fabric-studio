#!/usr/bin/env node
/**
 * Zero-dependency Native Node.js MCP (Model Context Protocol) Stdio Server
 * Exposes all 14 Fortinet Security Fabric 7.6 & 8.0 tools to OpenCode / Oh My Pi / any ACP agent
 * with ZERO Python dependency!
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { FortinetFabricClient, PUBLIC_MCP_TOOLS } from "./fortinet_mcp.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONTRACT_FILE =
  process.env.FORTINET_MCP_CONTRACT ||
  path.resolve(__dirname, "..", "..", "fortinet_mcp_contract.json");
const PROJECTS_FILE =
  process.env.FORTINET_MCP_PROJECTS ||
  path.resolve(__dirname, "..", "data", "projects.json");

const contract = JSON.parse(fs.readFileSync(CONTRACT_FILE, "utf8"));
const client = new FortinetFabricClient(PROJECTS_FILE);

function writeMsg(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function handleRequest(msg) {
  const { id, method, params = {} } = msg;
  if (method === "initialize") {
    return writeMsg({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "fortinet-fabric-mcp", version: "2.0.0" },
      },
    });
  }
  if (method === "notifications/initialized" || method === "ping") {
    if (id !== undefined) writeMsg({ jsonrpc: "2.0", id, result: {} });
    return;
  }
  if (method === "tools/list") {
    return writeMsg({
      jsonrpc: "2.0",
      id,
      result: {
        tools: contract.tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.input_schema,
        })),
      },
    });
  }
  if (method === "tools/call") {
    const toolName = String(params.name || "");
    const toolArgs = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
    if (!PUBLIC_MCP_TOOLS.has(toolName)) {
      return writeMsg({
        jsonrpc: "2.0",
        id,
        result: { isError: true, content: [{ type: "text", text: JSON.stringify({ error: `Unknown tool: ${toolName}` }) }] },
      });
    }
    try {
      const out = await client[toolName](toolArgs);
      return writeMsg({
        jsonrpc: "2.0",
        id,
        result: { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] },
      });
    } catch (err) {
      return writeMsg({
        jsonrpc: "2.0",
        id,
        result: { isError: true, content: [{ type: "text", text: JSON.stringify({ error: err.message || String(err) }) }] },
      });
    }
  }
  if (id !== undefined) {
    writeMsg({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
  }
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      handleRequest(msg).catch((e) => {
        if (msg?.id !== undefined) writeMsg({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: e.message } });
      });
    } catch {}
  }
});
