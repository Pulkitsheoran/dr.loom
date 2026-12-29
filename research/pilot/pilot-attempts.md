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

- **Recorded attempts:** `0 / 30` (pilot starts `2026-12-30`)
- **By workload:** `existing: 0` | `greenfield: 0` | `deploy-recovery: 0`
- **Excluded attempts (with reason):** `0`
- **Safety regressions / kill pauses:** `0`

## Attempt ledger

| # | Date (UTC) | Workload | Repo ref / SHA | Bun / model / policy pin | Outcome | Interventions | Tokens / cost | Recovery time | Notes / evidence ref |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| *(none yet)* | — | — | — | — | — | — | — | — | Pilot begins `2026-12-30` |

## Exclusions log

| Date (UTC) | Attempt / ref | Reason excluded | Reviewed by |
| --- | --- | --- | --- |
| *(none yet)* | — | — | — |
