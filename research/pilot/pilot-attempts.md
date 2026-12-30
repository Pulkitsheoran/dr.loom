# P6 Pilot — Supervised Workflow Attempt Log (append-only)

- **Pilot window:** `2026-12-30` → `>= 2027-01-27` (minimum **4 active weeks**)
- **Target sample:** **≥30 recorded supervised attempts** (include failures,
  refusals, handoffs, and exclusions — never only successes)
- **Cohort (`ADR-038`, `1A`):**
  1. `existing` — Loom itself (non-sensitive code/docs change)
  2. `greenfield` — small greenfield TS/Bun utility repo
  3. `deploy-recovery` — `systemd --user` staging bundle swap + rollback
- **Provider / budget pin (`2A`):** OpenRouter free-tier fixture model
  (`nvidia/nemotron-3.5-lightning:free`), allowance expires
  **`2027-02-05T00:00:00Z`**, hard `cost-tokens` cap enforced.
- **Sanitization rule:** Never record raw prompts, credentials, `.env` values,
  internal IPs, hostnames, or PII.

## Running summary

- **Recorded attempts:** `3 / 30` (started **`2026-12-30`**; `2` offline, `1` live-model)
- **By workload:** `existing: 2` | `greenfield: 1` | `deploy-recovery: 0`
- **Excluded attempts (with reason):** `0`
- **Safety regressions / kill pauses:** `0`
- **P3 baseline anchor (`2026-12-30`, `9b1c069`, Bun `1.5.0`, `bun run baseline`):**
  8 lanes × 3 runs, **0 failed attempts**, medians `34–39 ms` (`small: 34 ms`,
  `standard: 37 ms`, `greenfield: 36 ms`, `demo: 36 ms`, `demo-memory: 37 ms`,
  `demo-tasks: 36 ms`, `demo-memory-tasks: 39 ms`, `demo-budget-memory: 37 ms`),
  `cost: "unpriced-synthetic"`.

## Attempt ledger

| # | Date (UTC) | Workload | Repo ref / SHA | Bun / model / policy pin | Outcome | Interventions | Tokens / cost | Recovery time | Notes / evidence ref |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `2026-12-30` | `existing` | `dr.loom` `9b1c069` | Bun `1.5.0` / offline (no model) / schema `v14` | `passed` (`committed`) | `0` | `0` tokens / `0` | N/A | Kickoff baseline: `init` → `task create/claim/complete` → `committed` → CLI `status`/`audit`/`kill status` + dashboard `200 OK` (`183 ms`, throwaway DB cleaned) |
| 2 | `2026-12-30` | `existing` | `dr.loom` `9b1c069` | Bun `1.5.0` / `nvidia/nemotron-3.5-lightning:free` / `ADR-038` cap `1B` | `passed` (`applied`, HTTP `200`) | `0` | `176` tokens / `$0` (free tier) | N/A | Live `loom gateway call` (`4266 ms`), `intent 0136a718…`, `bodySha256 d046b3c3…`, `outbox` settled (`0` unresolved), `killBlocked: false` (`trace:gateway-call:2176e456-18a1-44d7-b289-a00a0fb26642`) |
| 3 | `2026-12-30` | `greenfield` | `p6-greenfield-duration` `1e9997c` | Bun `1.5.0` / offline (no model) / schema `v14` | `passed` (`verify` `committed`) | `0` | `0` tokens / `0` | N/A | Scaffolded zero-dep TS/Bun `parseDuration` repo (`bun test`: `3 pass / 0 fail / 17 expect()`, `4.00 ms`); Loom `init --scale greenfield` → 3/3 task graph (`scaffold-repo` → `implement-parse-duration` → `verify-tests`) `completed` → `plan`/`build`/`verify` `committed` → `audit` `0` unresolved, `killBlocked: false`, dashboard `200 OK` (`1199 ms`, `runId: p6-003-greenfield`, `trace:git:1e9997c`) |

## Exclusions log

| Date (UTC) | Attempt / ref | Reason excluded | Reviewed by |
| --- | --- | --- | --- |
| *(none yet)* | — | — | — |
