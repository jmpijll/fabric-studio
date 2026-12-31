# Security Policy

Fabric Studio interacts with network security infrastructure (FortiGate, FortiManager, FortiAnalyzer, FortiSwitch, FortiAP, FortiExtender). Security is a core design invariant.

## Built-in Safety Architecture

1. **Human-in-the-loop by default:** All mutating MCP tools default to `dry_run=true` / `preview_only=true`. Live execution requires an explicit operator approval and an ephemeral, in-memory HMAC-SHA256 token bound to both the canonical payload hash and target device host.
2. **No plaintext secrets in repository or project configs:** Project files store only token reference names (`token_env`). In Desktop mode, tokens are encrypted at rest via the OS Keychain (`safeStorage`); in Web mode, tokens are read from environment variables and stripped from spawned ACP agent environments.
3. **Local privacy masking (fail-closed):** Sensitive IPs, Fortinet serials, emails, MACs, PEM keys, `ENC` blocks, and custom org terms are deterministically anonymized locally before prompts leave the host. If masking fails or detects residual leaks, the prompt is not sent.
4. **Localhost HTTP boundary:** Strict `Host`, `Origin`, and `Content-Type: application/json` enforcement prevents DNS rebinding and cross-site request forgery. In Desktop mode, live approvals are restricted exclusively to the sandboxed Electron IPC channel.

## Operational Guidance

- Never commit `data/`, `secrets.enc.json`, or real firewall configs/tokens.
- If running a shell-capable ACP agent (such as OpenCode or Oh My Pi) alongside live production firewall write tokens on the same OS user account, disable the agent's shell/network tools or run it in an isolated sandbox/account.

## Reporting a Vulnerability

Please report security vulnerabilities privately via GitHub Security Advisories on this repository rather than opening a public issue.
