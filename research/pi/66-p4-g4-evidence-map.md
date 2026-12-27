# P4 — G4 evidence map (rebased to `master` `eeca8f2` + 2026-12-27 closure packet)

Updated **2026-12-27** on `chore/trivy-refresh-2026-12-27` (from `master`
`eeca8f2` after PR #58 merged). This map links every G4 exit criterion and P4
ordered-work item ([ROADMAP.md](../../ROADMAP.md#L632-L656)) to exact evidence
and the 2026-12-27 approval conditions. Advisory report
[2026-12-20-p4-g4-gate-109ad41.md](../reviews/2026-12-20-p4-g4-gate-109ad41.md)
was approved (`6c7e953`, owner-relayed). Owner approved **G4 closure**
(bundle-only `systemd --user` staging profile) **effective upon merge of
`chore/trivy-refresh-2026-12-27`**; no production authority is granted.

## Owner scope dispositions (2026-12-20)

- **Slice 3 order:** **Option B** (this evidence map + negative drills) →
  **Option A** (separate PR for the thin `loom deploy ...` CLI).
- **Option C (deferred):** G4 is scoped to **bundle-only** swaps for the first
  supported target profile (`systemd --user` + atomic directory/symlink swap).
  App SQLite migration/backup-restore adapters are deferred until a supported
  target profile ships app schema migrations alongside bundles.

## G4 exit criteria → evidence

| G4 exit criterion (ROADMAP P4) | Evidence | State |
| --- | --- | --- |
| Exact-hash artifact staged and confirmed | Immutable manifest builder & byte re-verify (`src/deploy.ts`, PR #54 `42a838d`); `createSystemdDeployAdapter` with `artifactRoot` / `releasesDir` containment, `fsyncSync` durability, atomic `current` symlink swap, and loopback `http://` probe (`src/deploy-systemd.ts`, PR #55 `8b020e9`); live staging VM rehearsal `p4-staging-systemd-verified` (`v1Sha 0c46286da8f0`, unit `active`, health `v1-ok` HTTP 200); live staging VM `loom deploy` CLI rehearsal R-002 at `109ad41` (`execute` `applied`, `confirm` `confirmed: true`, `status` `0c37b5372199…`, unit `active`, health `cli-v1-ok` HTTP 200). | **Evidenced on staging VM (adapter + CLI)** |
| Missing/changed approval, evidence, or epoch rejects execution | `tests/deploy.test.ts` (PR #54 `42a838d`): cross-intent isolation, grant thread/scope separation, dispatch-time grant recheck, byte re-verify before authorize, validated evidence refs, active kill block, stale lease/epoch via `writeGate`. `tests/deploy-systemd.test.ts` (PR #55 `8b020e9`): `targetStore` binding, `serviceName` validation, `http://` loopback-only `healthUrl`, required `healthUrl`/`probe`, `artifactRoot` and symlinked `releases/` containment. | **Evidenced at unit/integration level** |
| Failed deployment and failed confirmation produce correct recovery/incident evidence | Live VM (PR #55 `8b020e9`): unhealthy `v2` (HTTP 500) → `confirm: failed` → `rollbackOpened: true` → `v1` restored. Portable (`tests/deploy-systemd.test.ts`): live digest drift returns `{ healthy: false, manifestSha256: <actual> }` → `confirm: failed` with measured digest → rollback restores `v1`; `restart` exit non-zero returns `outcome: "unknown"` → blocks `confirmDeploy` until `reconcileDeploy("not-applied", actor: "human:ops")` → settles failure and opens rollback (`cdd5cdf`). Live VM `--restart-fail` (`4dcb77d`): `{"outcome":"p4-staging-restart-fail-verified","reconciled":"not-applied","rollbackOpened":true}` (note: `current` symlink flips before `restart`, so `not-applied` describes the unapplied service effect and opens rollback). | **Evidenced on staging VM** |
| Restore succeeds on chosen target | Live VM bundle swap restore (`v1` restored after unhealthy `v2`, PR #55 `8b020e9`); synthetic bundle + schema restore (`tests/deploy.test.ts`, `tests/evals/p4-deploy-golden.ts`, PR #54 `42a838d`). | **Evidenced for bundle-only target** (Option C app schema migrations deferred) |
| Double-failed restore escalates to a human instead of looping | Synthetic target (`tests/deploy.test.ts`, `tests/evals/p4-deploy-golden.ts`, PR #54 `42a838d`): `escalated: true`, `needs-human`, dispatch-time incident-wide retry fence. Portable on `createSystemdDeployAdapter` (`tests/deploy-systemd.test.ts`, `cdd5cdf`): double-failed rollback escalates and fences a pre-proposed sibling rollback at `executeDeploy`. Live VM `--double-fail` (`4dcb77d`): `{"outcome":"p4-staging-double-fail-verified","escalated":true,"siblingFenced":true}`. | **Evidenced on staging VM** |
| Staging vs production authorization separation | `tests/deploy.test.ts` (PR #54 `42a838d`): separate staging/prod grant scopes, human-only prod `authorizeDeploy`, staging confirmation grants no prod authority. | **Evidenced at unit/integration level** (real prod-like pilot remains separately owner-authorized) |

## P4 ordered-work coverage

1. **Immutable manifests + narrow target ops** — `buildDeployManifest` (`src/deploy.ts`) and `createSystemdDeployAdapter` (`src/deploy-systemd.ts`, argv-only `systemctl --user`, no shell interpolation, no credentials in bundles/receipts).
2. **R-19 five gates** — `proposeDeploy`, `verifyDeploy`, `authorizeDeploy`, `executeDeploy`, `confirmDeploy` (`src/deploy.ts`, schema v14 append-only tables `deploy_artifacts`, `deploy_chains`, `deploy_gate_events`). Human-only Gate 3 in Slice 1/2.
3. **Target reconciliation for retry/timeout/late completion** — `reconcileDeploy` (`src/deploy.ts`, requires `human:` actor via `reconcileOutbox`), `not-applied` settlement under active kill, deterministic per-step intents and target reservation preventing interleaving.
4. **Restore/rollback through the same gates** — rollback plans bound to the failed chain's settled steps; `bundle` step ID reserved; `confirmDeploy` orders current hash by confirm event; double-failed rollback escalates to `needs-human` with dispatch-time fence.
5. **Migrations & backup-restore** — synthetic paired up/down migration and `SQLITE_FULL` fault rollback evidenced in PR #54 (`tests/deploy.test.ts`); real target app migration/backup-restore adapter **deferred** (Option C, 2026-12-20).
6. **Test targets then real staging** — staging VM verified live for default `v1` → unhealthy `v2` → `v1` restore (PR #55 `8b020e9`), `--double-fail`, and `--restart-fail` (`4dcb77d`), plus end-to-end `loom deploy` CLI against an active `systemd --user` unit (`109ad41`, R-002); production-like pilot requires separate owner authorization.

## G4 closure conditions (owner-approved 2026-12-27, effective on merge)

1. **Bundle-only scope:** `systemd --user` staging profile only; **Option C** (app-schema migrations) remains deferred.
2. **No production extension:** a production-like pilot requires separate explicit owner authorization.
3. **LOW findings tracked into P5 / pre-pilot:** CLI `promote`, unused `confirm --artifact-root`, missing safe diagnostics (**R-003**); symlink-before-restart runbook wording and `fixture:`/`synthetic: true` retirement (**R-004**); future multi-store `deriveCurrentDeployHash` scoping, terminal `verify`/`authorize` hygiene, and `defaultProbe` body drain (**R-005**).
4. **CVE exception review date preserved:** `2027-01-11` for reclassified unfixed HIGH `CVE-2026-146838` (`libc-bin`/`libc6`).
5. **Merge before finalizing:** `chore/trivy-refresh-2026-12-27` (Bun `1.5.0`, OpenRouter extension to `2027-01-08T00:00:00Z`, Trivy DB `a109e73f…`, and disposition `6c7e953`) merges to `master` before G4 closure is final.

## Recurring maintenance (not G4 design blockers)

- **Trivy DB freshness:** DB `a109e73f…` (`229` findings, `0` fixable against rootfs `0cdf75fb…`, `NextUpdate 2026-12-28T01:17:07Z`; supersedes `0f2f1ad7…`; +2 unfixed MEDIUM `CVE-2026-120664`, 2 unfixed MEDIUM→HIGH `CVE-2026-146838`).
- **Provider allowance expiry:** OpenRouter fixture allowance expires `2027-01-08T00:00:00Z` (extended 2026-12-27).
