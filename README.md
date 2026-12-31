# Fabric Studio

**An open-source, local-first agentic workspace for Fortinet Security Fabric operations (7.6 & 8.0)** — covering **FortiGate, FortiManager, FortiAnalyzer, FortiSwitch, FortiAP, and FortiExtender**.

> **Status: Pre-release (Active Development on `dev`)**
> `main` is reserved for tagged, verified releases (`v0.1.0+`). Active development happens on the [`dev`](https://github.com/jmpijll/fabric-studio/tree/dev) branch.

---

## Why Fabric Studio?

Fabric Studio is built for network and security engineers who want a fast, transparent, zero-lock-in workspace for investigating, auditing, and safely staging changes across Fortinet Security Fabric environments:

- **Bring your own agent harness (ACP) or local model:** Hot-swap between **OpenCode** (`opencode acp`), **Oh My Pi** (`omp --mode acp`), any custom **Agent Client Protocol (ACP)** agent, or a **Direct OpenAI-compatible local endpoint** (vLLM / Ollama / GB10 / GX10).
- **Zero-Python native Node.js 14-tool Security Fabric MCP server:** CMDB GET/mutate, Monitor API, allowlisted read-only CLI diagnostics, FortiManager JSON-RPC & Install Preview, FortiAnalyzer log/alert queries, FortiSwitch API, and automated CIS / 7.6 & 8.0 hardening audits.
- **Safety-first human-in-the-loop architecture:**
  - Every mutating call is forced into `dry_run` / `preview_only` with exact CLI/CMDB diffs before anything touches a live device.
  - Live mutations require human approval backed by pure in-memory HMAC-SHA256 tokens bound to both the payload hash and target device host.
  - Built-in deterministic **local privacy masker** scrubs IPs (RFC1918 / RFC 5737 TEST-NET), Fortinet serial numbers, emails, MACs, PEM keys, `ENC` secrets, and custom organization words before any prompt leaves your machine (fail-closed).
- **Cross-platform Desktop & Web UI:** Runs natively as a **Windows / macOS / Linux** Electron app (with OS Keychain encrypted token storage via `safeStorage`, system tray for background scheduled Routines, and IPC-only human approvals) or as a local browser app.
- **Strict, self-audited Design System:** 111 tokens, Dark / Light / System themes, keyboard-first (`Ctrl+K` command palette, `/` skills, `@` devices), and an automated static + headless browser design-system audit suite.

---

## Repository Structure & Branching

- **`main`** — Stable tagged releases only (`v0.1.0`, `v0.2.0`, …). Releases trigger automated cross-platform builds (Windows `.exe`, macOS `.dmg`, Linux `.AppImage` / `.deb`).
- **`dev`** — Active integration branch where features, UI refinements, and tests land via pull requests before release cut.

## Quick Start (from `dev`)

Requires **Node.js 22+** (tested on Node 26) and **pnpm**.

```bash
git clone -b dev https://github.com/jmpijll/fabric-studio.git
cd fabric-studio
pnpm install

# Run as a local web app (http://127.0.0.1:4760)
pnpm start

# Or launch the native Desktop app (Windows / macOS / Linux)
pnpm desktop
```

### Tests & Verification

```bash
# Backend security & approval-gate regression suite (11 tests)
pnpm test:security

# Static design-system checks (8,557 checks)
node scripts/audit_design_system.mjs --static

# Full static + headless Chrome browser audit (requires running server)
pnpm test:audit
```

### Building Native Installers

```bash
pnpm dist:win    # Windows NSIS installer & portable .exe
pnpm dist:mac    # macOS .dmg
pnpm dist:linux  # Linux .AppImage & .deb
```

---

## Acknowledgements & License

- Licensed under the **MIT License** — see [LICENSE](LICENSE).
- Uses MIT-licensed `effect-acp` bindings vendored from [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code) (see `vendor/effect-acp/LICENSE` & `UPSTREAM.json`).

### Disclaimer

*Fabric Studio is an independent open-source project and is not affiliated with, sponsored by, or endorsed by Fortinet, Inc. Fortinet, FortiOS, FortiGate, FortiManager, FortiAnalyzer, FortiSwitch, FortiAP, FortiExtender, and FortiAgent are registered trademarks of Fortinet, Inc.*
