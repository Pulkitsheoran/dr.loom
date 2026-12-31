# P6 — G6 Exit & Release Candidate Evidence Map (in progress)

- **Status:** `ACTIVE — IN PROGRESS` (started `2026-12-30`, `ADR-038`; `>= 2027-01-27` end of 4-week minimum)
- **Supported matrix (target 1.0):** Bun `1.5.0` control plane & CI, SQLite
  forward-only `v14`, Git-checkout install (`1A`), bundle-only `systemd --user`
  staging/pilot target, loopback-only dashboard. *(Deferred past 1.0: `1B`
  standalone packaging, Option C app SQLite migrations, remote/auth dashboard.)*

## G6 exit criteria → evidence

| Criterion (`ROADMAP.md §P6`) | Required evidence | State |
| --- | --- | --- |
| Observation duration (≥4 active weeks) | Dated entries in [pilot-attempts.md](pilot-attempts.md) (`2026-12-30` → `>= 2027-01-27`) | **IN PROGRESS** (day 1: `2026-12-30`) |
| Supervised attempts (≥30, full denominator) | Attempt ledger + exclusions + P3 baseline comparison (`bun run baseline` recorded `2026-12-30`, 8/8 lanes 0 failures, `34–39 ms` median) | **IN PROGRESS** (`7 / 30`: `5` offline, `2` live OpenRouter) |
| 3 representative workloads | Existing change (Loom), greenfield TS/Bun utility, `systemd --user` deploy/recovery | **IN PROGRESS** (`3 / 3` active: `existing`, `greenfield`, `deploy-recovery`) |
| Blind non-author operator drill | [operator-drill.md](operator-drill.md) (`1A` install, status/resume, backup/restore) | **PENDING** |
| Pre-GA RC prep (`4A`) | `G4 R-003` cleanup (`--reason promote`, unused `confirm --artifact-root`) done (PR #68 `9b1c069`); rootfs `0cdf75fb…` Bun `1.4.4`→`1.5.0` rebuild pending | **IN PROGRESS** (`1 / 2`) |
| Mandatory deterministic, integration, deploy & golden suites green on RC | Fresh CI + coverage (`>= 97.13% / 93.93%`) + `drill` + `p4-deploy-golden` + live staging deploy | **PENDING** |
| Zero open Critical/High security, data-loss, false-completion, or control failures | `bun audit` + `gitleaks` (`dir`+`git`) + fresh Trivy scan + defect register | **PENDING** |
| Independent boundary review & sign-off | `ishan-reviewer` report + Ishan disposition + product-owner & operator sign-off | **PENDING** |
| Release notes, limitations, support matrix & runbooks | Published alongside frozen RC artifact | **PENDING** |

## Maintenance deadlines during P6

| Item | Date / trigger | Action |
| --- | --- | --- |
| Trivy `0.77.0` DB `c75e2e02…` | **`2026-12-31T07:18:06Z`** | `wp1scan9` (DB `c75e2e029219c485155279b0aaa13a5056faaafc23a1349d1429d949f1337a22`, `scan9.json` `799d35e6d2ccaaf1b2a84bf6e92bf835adff367a56d9c9d550d492cd78d37cc2`, 239 findings, 0 fixable) refreshed `2026-12-30`; rescan daily / before `NextUpdate` |
| Named HIGH CVE exception (`CVE-2026-146838`) | **`2027-01-11`** | Re-evaluate unfixed `libc-bin`/`libc6` exceptions |
| OpenRouter fixture allowance | **`2027-02-05T00:00:00Z`** | Extend or retire before expiry (`ADR-038`) |
