# P6 — Blind Non-Author Operator Runbook Drill (`ADR-037` / `ADR-038`)

- **Status:** `PENDING` (scheduled for pilot week 1, starting `2026-12-30`)
- **Rule:** Must be performed by a **human operator other than the implementing
  developer**, using **only** [docs/runbooks.md](../../docs/runbooks.md) and
  zero conversation history / step-by-step coaching.

## Drill checklist

1. **Install (`1A`):** Fresh Git checkout + `bun install --frozen-lockfile` +
   fresh DB init (no stray files outside target directory).
2. **Status / resume:** Locate last committed phase/resume point, kill state,
   active lease, pending approval, unresolved outbox intent, and unresolved
   domain count (target `<= 05:00`).
3. **Backup & restore:** Take a WAL-checkpointed backup with SHA-256, restore
   into a **separate** path, and verify via `loom audit` + `loom status` /
   `loom dashboard`.
4. **Uninstall:** Clean removal of throwaway install/data directories.

## Record (fill upon completion)

- **Date (UTC):** `PENDING`
- **Operator (non-author):** `PENDING`
- **Commit SHA / Bun version:** `PENDING`
- **Elapsed time (orientation step):** `PENDING` (target `<= 05:00`)
- **Install / status-resume / backup-restore / uninstall results:** `PENDING`
- **Runbook gaps or friction found:** `PENDING`
- **Follow-up PRs required:** `PENDING`
