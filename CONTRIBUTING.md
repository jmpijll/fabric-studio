# Contributing to Fabric Studio

Thank you for your interest in contributing!

## Branching Workflow

- **`main`** contains stable tagged releases only (`v0.1.0`, `v0.2.0`, …).
- **`dev`** is the default integration branch for day-to-day development.
- Open pull requests against **`dev`** using focused feature branches (`feat/...`, `fix/...`, `docs/...`).

## Development Checks

Before opening a pull request, make sure all checks pass:

```bash
pnpm install
node --check server.mjs
node --check acp_bridge.mjs
node scripts/audit_design_system.mjs --static
pnpm start # in one terminal
pnpm test:security
pnpm test:audit
```

## Privacy & Trademark Guidelines

- Never commit proprietary vendor specs (such as private FNDN API exports), real customer configs, IP addresses, or API tokens.
- Keep all tests self-contained and portable across Windows, macOS, and Linux.
