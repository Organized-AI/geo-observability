---
description: Project harness — status, credentials, Cloudflare tokens, devices
---
# Harness

1. Read `harness/generated/STATUS.md`, `OBSERVABILITY.md` and `NEXT.md`.
2. Run `node harness/cli.mjs status`.
3. Before infrastructure changes, run `node harness/cli.mjs cf whoami` and
   `node harness/cli.mjs doctor`.
4. Use `node harness/cli.mjs secrets set|get|list` and
   `node harness/cli.mjs cf token create --profile <name> --dry-run`.
   Never print or commit a credential value.
5. When a fact changes (resource id, status, new blocker), edit
   `harness/project.json`, then run `node harness/cli.mjs sync`.
6. For the Pi: `node harness/cli.mjs devices check` and
   `node harness/cli.mjs obs check`.
