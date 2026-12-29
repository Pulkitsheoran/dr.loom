# P6 — Private Pilot, Release Candidate & GA Activation Packet (APPROVED & PROMOTED)

- **Status:** `APPROVED & PROMOTED (2026-12-29)` — owner approved
  `1A / 2A / 3A / 4A / 5=2026-12-30`; active contract promoted to `SPEC.md`
  and `ADR-038` (`decisions.md`). Does **not** authorize production traffic,
  PII, secrets, or paid billing.
- **Baseline:** `master` at `31ab8b6` (G5 CLOSED, private beta ceiling,
  `ADR-037`) + maintenance refresh `43043d0` (rebased onto `31ab8b6` on
  `feat/p6-pilot-activation`: Trivy `wp1scan8` DB `bfbb0142…`, `gitleaks 8.30.1`
  clean across `451` commits per `SPEC.md` / `decisions.md`, `bun audit` clean).
- **Source contract:** [ROADMAP.md §P6](../../ROADMAP.md#L698-L745) and
  [ADR-037](../../decisions.md) binding conditions.

---

## 1. Objective and scope

Replace design and synthetic-drill confidence with **evidence from real
supported work** across **≥4 active weeks** and **≥30 recorded supervised
workflow attempts** (including failures and handoffs, not just successes),
culminating in a frozen release candidate and **G6 exit / first production 1.0**
for the explicitly supported configuration matrix only.

- **In scope (once authorized):**
  - 3 representative non-sensitive staging repositories/workloads:
    1. Existing-project code change (bugfix / bounded refactor).
    2. Greenfield slice (new module/endpoint + tests).
    3. Recovery & controlled deployment slice (bundle swap + rollback /
       reconciliation on `systemd --user` staging).
  - Append-only pilot attempt ledger (outcome, denominator, workload scope,
    provider/model/policy pins, intervention count, cost/tokens, recovery time,
    exclusions).
  - Independent **non-author operator drill** using only
    [docs/runbooks.md](../../docs/runbooks.md) (`1A` install, status/resume,
    backup/restore — closes the deferred blind observation from `ADR-037`).
  - Root-cause triage + regression tests for every pilot finding, rehearsal of
    supported upgrade path, and frozen RC build.
- **Explicitly out of scope (unless separately owner-authorized):**
  - Real production traffic or customer/PII/secret-bearing repositories.
  - Option C app SQLite migration/backup-restore target adapter.
  - Remote / public / multi-tenant dashboard hosting.
  - Unbounded live provider billing or unpinned model upgrades.

## 2. Environment and upstream state

- **Control plane & CI:** Bun `1.5.0`, SQLite forward-only schema `v14`, MIT
  license, zero runtime npm dependencies, Git-checkout install (`1A`).
- **Isolated worker rootfs:** pinned `0cdf75fb…` (Bun `1.4.4`; alignment to
  `1.5.0` required on next rebuild before GA).
- **Latest security state (`43043d0`):**
  - Trivy `0.77.0` DB `bfbb0142…` (`NextUpdate 2026-12-30T07:14:17Z`,
    `scan8.json` `ecfa0beb…`): **231 findings, 0 fixable** (`+2` unfixed
    `UNKNOWN` `perl-base`, `2` `MEDIUM→LOW` `libssl3`/`openssl`).
  - `gitleaks 8.30.1`: clean (`7.80 MB` tree, `451 commits`).
  - `bun audit`: 0 vulnerabilities (14 packages).
- **Active maintenance / decision deadlines:**
  - OpenRouter fixture allowance: **`2027-02-05T00:00:00Z`** (extended from
    `2027-01-08T00:00:00Z` for the P6 pilot under `ADR-038`).
  - Named HIGH CVE exception (`CVE-2026-146838`, `libc-bin`/`libc6`):
    **`2027-01-11`**.
  - Trivy DB rescan cadence: daily / before `NextUpdate`.

## 3. Architecture and file manifest (proposed upon activation)

Zero schema changes required to start the pilot unless Owner Decision #4
selects a pre-GA feature:

- `SPEC.md` — promote this packet into the active P6 phase section once
  approved.
- `decisions.md` — record owner P6 authorization ADR (pilot repos, staging
  targets, provider/model/budget pin, and pre-GA deferral list).
- `research/pilot/` *(created on activation)*:
  - `pilot-attempts.md` — sanitized append-only log of all ≥30 attempts (no
    secrets, prompts, internal IPs, or raw credentials).
  - `operator-drill.md` — blind non-author runbook drill record (`1A` install,
    status/resume, backup/restore).
  - `p6-g6-evidence-map.md` — final RC/GA evidence map vs P3 baselines.
- Existing runtime/test code unchanged unless pilot findings require regression
  fixes (each tracked as a scoped `fix/*` PR with red-before-green tests).

## 4. Test, attempt, and G6 exit matrix

| Dimension | Minimum bar | Evidence required |
| --- | --- | --- |
| Observation duration | **≥4 active weeks** | Dated start/end entries in pilot log (no compression) |
| Sample size | **≥30 supervised attempts** | Full denominator incl. failures, refusals, handoffs, exclusions |
| Workload coverage | **3 repos / 3 classes** | Existing change, greenfield slice, recovery/deploy |
| Baseline comparison | vs **P3 baseline** (`bun run baseline`) | Completion, quality, cost, intervention, recovery rates |
| Safety gates | **100% deterministic pass** | Zero auth/kill/fencing/false-completion bypasses (never averaged with quality) |
| Independent operator | **≥1 non-author human** | Blind `docs/runbooks.md` drill: `1A` install, status/resume, backup/restore |
| Release candidate | **Frozen input pins** | Full CI + coverage + `drill` + deploy golden + `bun audit` + `gitleaks` + fresh Trivy |
| Sign-off | **Product owner + operator** | Explicit attributable sign-off for **each** supported config |

## 5. Security, observability, and edge cases

- Staging-only, non-sensitive repos during the pilot; zero customer data, PII,
  or production credentials.
- Every attempt pins exact commit SHA, Bun version, model ID, policy config
  hash, and budget cap (`cost-tokens` / `tool-calls`).
- A single safety regression, lost audit attribution, or failed recovery
  **immediately pauses pilot admission** (`loom kill engage`), preserves the
  store for root-cause analysis, and requires a regression test + fresh
  verification before resuming.
- Sanitize all committed pilot logs (no raw prompts, internal hostnames, IPs,
  or env values); run `gitleaks` before every PR.
- Keep `fixture:` / `synthetic: true` outbox labels clearly distinguished from
  any non-synthetic target promoted for GA.

## 6. Blast radius and rollback plan

- **Pilot execution:** isolated throwaway/staging workspaces and dedicated
  SQLite stores per pilot repo; zero impact on production systems.
- **Abort / rollback:** engage kill latch on the affected pilot run, preserve
  DB + evidence hashes for diagnosis, restore prior bundle on staging target
  via `loom deploy`, and revert any offending `fix/*` PR cleanly.
- **Promotion rule:** lab → internal alpha → private beta (`G5`, done) →
  release candidate → GA (`G6`). Never point production at a moving branch or
  `latest`.

## 7. Definition of done (G6 exit / 1.0)

1. Owner explicitly approves the 5 activation decisions below and promotes this
   draft into `SPEC.md` + `decisions.md`.
2. ≥4 active weeks and ≥30 supervised attempts recorded across all 3 pilot
   workloads with P3 baseline comparison and full denominator.
3. Non-author blind runbook drill completed (`1A` install, status/resume,
   backup/restore).
4. Root-cause regression fixes merged for every pilot defect; no open
   Critical/High security, data-loss, false-completion, or control failure.
5. Fresh RC verification green on pinned Bun `1.5.0`: `fmt`/`lint`, `check`,
   `test --coverage` (non-regression vs `97.13% / 93.93%`), `drill`,
   `p4-deploy-golden.ts`, live staging deploy drill, `bun audit`, `gitleaks`
   (`dir` + `git`), fresh Trivy scan (and rootfs Bun `1.4.4`→`1.5.0` aligned if
   in GA matrix).
6. Release notes, limitations, support matrix, runbooks, independent boundary
   review, and product-owner + deployment-operator sign-off recorded.

---

## Owner decisions (resolved 2026-12-29: `1A / 2A / 3A / 4A / 5=2026-12-30`)

| # | Decision | Options | Recommended |
| --- | --- | --- | --- |
| **1** | **Pilot cohort (3 repos/workloads)** | **A:** Loom itself (existing) + 1 small greenfield TS/Bun utility repo + the `systemd --user` staging deploy target. **B:** 3 external non-sensitive repos you supply. | **A** (fastest start, zero external onboarding risk; swap in your own repos if preferred) |
| **2** | **Provider / model / budget pin** *(OpenRouter allowance expires `2027-01-08`)* | **A:** Renew/extend OpenRouter free-tier fixture cap through end of P6 (`+5 weeks`, e.g., `2027-02-05T00:00:00Z`) with hard `cost-tokens` cap. **B:** Switch to an offline/local model only. **C:** Approve a capped paid provider budget. | **A** (zero cash spend, continuous with P3–P5 baselines; confirm exact expiry/cap) |
| **3** | **Non-author operator for blind drill** | **A:** Schedule Ishan (or another non-author human) to run `1A` install, status/resume, and backup/restore unassisted from `docs/runbooks.md` during week 1. **B:** Leave open until available (blocks G6 exit). | **A** (closes the `ADR-037` deferral early) |
| **4** | **Pre-GA backlog scope before RC** | **A:** Keep P6 start lean (fold only `G4 R-003` `--reason promote` / `confirm --artifact-root` cleanup + rootfs `1.4.4`→`1.5.0` rebuild into RC prep; keep `1B` standalone installer & Option C deferred past 1.0 unless demanded). **B:** Build `1B` + Option C before starting P6. | **A** (avoids delaying the 4-week operational clock) |
| **5** | **Pilot start date & formal authorization** | Specify `YYYY-MM-DD` start date (earliest `2026-12-30`; 4-week minimum ends `>= 2027-01-27`) and explicit authorization to begin non-sensitive staging pilot execution. | Start **`2026-12-30`**, non-sensitive staging only |
