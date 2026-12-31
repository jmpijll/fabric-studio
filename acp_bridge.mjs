/**
 * ACP (Agent Client Protocol) Bridge for FortiAgent Studio
 * Powered by `effect-acp` (MIT, vendored directly from `pingdotgg/t3code` main).
 *
 * Capabilities inherited from t3code's `effect-acp`:
 *   - Dual ACP v2 + v1 auto-negotiation & response normalization
 *   - Schema-validated JSON-RPC 2.0 over stdio
 *   - Native MCP server injection (`fortinet_mcp_server.py`)
 *   - Streaming `session/update` (v1 flat + v2 grouped + notice variants)
 *   - Bidirectional `session/request_permission` -> pauses & emits UI approval card
 *   - `session/cancel` & `session/set_config_option` support
 *   - Works with any ACP-compliant harness: `opencode acp`, `omp --mode acp`,
 *     or any custom ACP Registry binary (`claude-agent-acp`, `codex-acp`, etc.)
 */

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";

import * as AcpClientMod from "./vendor/effect-acp/src/client.ts";
import * as AcpError from "./vendor/effect-acp/src/errors.ts";

const encoder = new TextEncoder();

export class AcpHarnessClient extends EventEmitter {
  constructor({ harness, cwd, mcpServerPath, mcpContractPath, projectsFile, model, customCommand = null, extraArgs = [] }) {
    super();
    this.harness = harness; // "opencode" | "omp" | "custom"
    this.cwd = cwd;
    this.mcpServerPath = mcpServerPath;
    this.mcpContractPath = mcpContractPath || "";
    this.projectsFile = projectsFile;
    this.model = model || "";
    this.customCommand = customCommand; // optional { cmd, args } for any ACP Registry agent
    this.extraArgs = extraArgs;

    this.proc = null;
    this.scope = null;
    this.client = null;
    this.sessionId = null;
    this.protocolVersion = null;
    this.agentInfo = null;
    this.initialized = false;
    this.pendingPermissions = new Map();
    this._permSeq = 1;
  }

  _commandSpec() {
    if (this.customCommand?.cmd) {
      return { cmd: this.customCommand.cmd, args: [...(this.customCommand.args || []), ...this.extraArgs] };
    }
    if (this.harness === "opencode") {
      if (process.platform === "win32") {
        return {
          cmd: process.env.ComSpec || "cmd.exe",
          args: ["/d", "/s", "/c", "opencode.cmd", "acp", ...this.extraArgs],
        };
      }
      return { cmd: "opencode", args: ["acp", ...this.extraArgs] };
    }
    if (this.harness === "omp") {
      const args = ["--mode", "acp", "--cwd", this.cwd];
      if (this.model) args.push("--model", this.model);
      return { cmd: "omp", args: [...args, ...this.extraArgs] };
    }
    throw new Error(`Unsupported ACP harness: ${this.harness}`);
  }

  _scrubbedAgentEnv() {
    const blocked = new Set(["FORTINET_LIVE_APPLY_GRANT", "FORTINET_APPROVAL_HMAC_KEY", "FORTINET_APPROVAL_STORE"]);
    try {
      const cfg = JSON.parse(fs.readFileSync(this.projectsFile, "utf8"));
      for (const proj of Object.values(cfg.projects || {})) {
        for (const dev of Object.values(proj.devices || {})) {
          if (dev?.token_env) blocked.add(String(dev.token_env));
        }
      }
    } catch {}
    const clean = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (blocked.has(k) || /^(FGT|FMG|FAZ|FSW|FAP|FEX)_.*TOKEN/i.test(k)) continue;
      clean[k] = v;
    }
    clean.FORTINET_MCP_PROJECTS = this.projectsFile;
    return clean;
  }

  async start() {
    if (this.proc && this.client) return;
    const { cmd, args } = this._commandSpec();
    const proc = spawn(cmd, args, {
      cwd: this.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
      env: this._scrubbedAgentEnv(),
    });
    this.proc = proc;

    const stdoutQueue = await Effect.runPromise(Queue.unbounded());
    const exitDeferred = await Effect.runPromise(Deferred.make());

    proc.stdout.on("data", (chunk) => {
      const bytes = chunk instanceof Uint8Array ? chunk : encoder.encode(String(chunk));
      Effect.runSync(Queue.offer(stdoutQueue, bytes));
    });
    proc.stdout.on("end", () => {
      Effect.runSync(Queue.end(stdoutQueue));
    });
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => {
      this.emit("stderr", chunk);
    });
    proc.on("exit", (code, signal) => {
      this.emit("exit", { code, signal });
      Effect.runSync(
        Deferred.succeed(
          exitDeferred,
          new AcpError.AcpProcessExitedError({
            operation: "acp-process",
            code: typeof code === "number" ? code : undefined,
            signal: signal ?? undefined,
          }),
        ),
      );
      this.proc = null;
      this.client = null;
      this.initialized = false;
      this.sessionId = null;
    });

    const stdio = Stdio.make({
      args: Effect.succeed([]),
      stdin: Stream.fromQueue(stdoutQueue),
      stdout: () =>
        Sink.forEach((chunk) =>
          Effect.sync(() => {
            if (!proc.stdin?.writable) return;
            proc.stdin.write(typeof chunk === "string" ? chunk : Buffer.from(chunk));
          }),
        ),
      stderr: () => Sink.drain,
    });

    const scope = await Effect.runPromise(Scope.make());
    this.scope = scope;

    const client = await Effect.runPromise(
      AcpClientMod.make(
        stdio,
        { rawNotifications: false },
        Deferred.await(exitDeferred),
      ).pipe(Scope.provide(scope)),
    );
    this.client = client;

    // Register streaming session/update handler
    await Effect.runPromise(
      client.handleSessionUpdate((notification) =>
        Effect.sync(() => {
          this.emit("update", notification?.update || notification || {});
        }),
      ),
    );

    // Register bidirectional session/request_permission -> pauses until UI approves/denies
    await Effect.runPromise(
      client.handleRequestPermission((req) =>
        Effect.callback((resume) => {
          const options = req.options || [];
          const allowOpt = options.find((o) =>
            /allow|approve/i.test(o.kind || o.optionId || o.name || ""),
          );
          const rejectOpt = options.find((o) =>
            /reject|deny|cancel/i.test(o.kind || o.optionId || o.name || ""),
          );
          const permId = `acp_perm_${this._permSeq++}`;
          this.pendingPermissions.set(permId, {
            allowOptionId: allowOpt?.optionId || "allow_once",
            rejectOptionId: rejectOpt?.optionId || "reject_once",
            resolve: (outcome) => resume(Effect.succeed({ outcome })),
          });
          this.emit("permission_request", {
            permissionId: permId,
            title: req.title,
            description: req.description,
            toolCall: req.toolCall || {},
            options,
          });
        }),
      ),
    );

    // Dual v2/v1 negotiating initialize handshake via t3code effect-acp
    const initRes = await Effect.runPromise(
      client.agent.initialize({
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: "fortiagent-studio", version: "1.0.0" },
      }),
    );
    this.initialized = true;
    this.protocolVersion = initRes.protocolVersion;
    this.agentInfo = initRes.agentInfo || null;
    this.emit("initialized", initRes);

    const sessionRes = await this.openSession();
    this.emit("session_ready", {
      sessionId: this.sessionId,
      harness: this.harness,
      protocolVersion: this.protocolVersion,
      agentInfo: this.agentInfo,
      configOptions: sessionRes?.configOptions || [],
    });
  }

  // Create an ACP session with the Fortinet Security Fabric 14-tool MCP server injected and make it current.
  // Called once by start(), and again for each extra chat thread so threads do not share agent context.
  async openSession() {
    const isJsMcp = String(this.mcpServerPath).endsWith(".mjs") || String(this.mcpServerPath).endsWith(".js");
    const mcpEnv = [{ name: "FORTINET_MCP_PROJECTS", value: path.resolve(this.projectsFile) }];
    if (this.mcpContractPath) {
      mcpEnv.push({ name: "FORTINET_MCP_CONTRACT", value: path.resolve(this.mcpContractPath) });
    }
    const sessionRes = await Effect.runPromise(
      this.client.agent.createSession({
        cwd: this.cwd,
        mcpServers: [
          {
            name: "fortinet-fabric",
            command: isJsMcp ? process.execPath : "python",
            args: [path.resolve(this.mcpServerPath)],
            env: mcpEnv,
          },
        ],
      }),
    );
    this.sessionId = sessionRes?.sessionId || "default";
    if (this.model && this.harness === "opencode") {
      try {
        await this.setConfigOption("model", this.model);
      } catch {
        // Fallback silently if the OpenCode build does not expose a `model` config option
      }
    }
    return sessionRes;
  }

  async prompt(text) {
    if (!this.client || !this.sessionId) {
      await this.start();
    }
    return Effect.runPromise(
      this.client.agent.prompt({
        sessionId: this.sessionId,
        prompt: [{ type: "text", text }],
      }),
    );
  }

  async cancel() {
    if (!this.client || !this.sessionId) return;
    await Effect.runPromise(this.client.agent.cancel({ sessionId: this.sessionId }));
  }

  async setConfigOption(configId, value) {
    if (!this.client || !this.sessionId) return null;
    return Effect.runPromise(
      this.client.agent.setSessionConfigOption({
        sessionId: this.sessionId,
        configId,
        value,
      }),
    );
  }

  resolvePermission(requestId, approved, optionId = null) {
    const entry = this.pendingPermissions.get(String(requestId));
    if (!entry) return false;
    this.pendingPermissions.delete(String(requestId));
    const chosen = optionId || (approved ? entry.allowOptionId : entry.rejectOptionId);
    entry.resolve(
      approved
        ? { outcome: "selected", optionId: chosen || "allow_once" }
        : { outcome: "cancelled" },
    );
    return true;
  }

  stop() {
    for (const [, entry] of this.pendingPermissions) {
      try { entry.resolve({ outcome: "cancelled" }); } catch {}
    }
    this.pendingPermissions.clear();
    if (this.scope) {
      Effect.runPromise(Scope.close(this.scope, Exit.void)).catch(() => {});
      this.scope = null;
    }
    if (this.proc) {
      try { this.proc.kill(); } catch {}
      this.proc = null;
    }
    this.client = null;
    this.initialized = false;
    this.sessionId = null;
  }
}
