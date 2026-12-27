# P5 — G5 evidence map and closure packet (pending independent review)

Prepared **2026-12-27** on `feat/p5-drills-g5-packet` (from `master`
`dcbd669` after PR #61 merged). This packet maps every P5 work package and G5
exit criterion ([ROADMAP.md](../../ROADMAP.md#L668-L699)) to exact merged
evidence and lists the remaining gates required before declaring **G5 CLOSED**.

> **Status:** **NOT YET CLOSED.** Independent review (`ishan-reviewer` +
> Ishan's explicit human disposition) and explicit owner approval of G5 closure
> are still pending. No production-like pilot authority is implied; P6 remains
> separately owner-authorized.

## G5 exit criteria → evidence

| G5 exit criterion (ROADMAP P5) | Evidence | State |
| --- | --- | --- |
| Read-only dashboard & CLI projections (bounded pagination, `asOf`, no write authority, escaping, keyboard-accessible, local bind) | `src/dashboard.ts`, `src/index.ts`, `src/cli.ts` (`loom dashboard`), `tests/dashboard.test.ts` — PR #61 (`dcbd669`): loopback-only bind, `GET`/`HEAD` only (`405`), strict `default-src 'none'` CSP, `nosniff`, `no-store`, `escapeHtml`, `503` missing DB without creation. | **Merged & verified** |
| Operator hardening & runbooks (R-003/R-004/R-005, install/recovery/kill/deploy/restore/maintenance) | `src/cli.ts` safe R-003 diagnostics, `src/deploy.ts` terminal guards, `src/deploy-systemd.ts` `defaultProbe` body drain, `docs/runbooks.md` (incl. R-004 symlink-before-restart recovery and §7 retention/troubleshooting) — PR #60 (`644d4d6`) + this PR. | **Merged & verified** |
| Reproducible install, exact runtime pins, frozen lockfile, zero runtime deps, license & CI pinning | `package.json` (`MIT`, zero runtime `dependencies`), `bun.lock`, `.github/workflows/ci.yml` (`bun-version: 1.5.0`, `bun install --frozen-lockfile`, `bun audit`), verified by `tests/p5-drills.test.ts`. **Note:** pinned container rootfs `0cdf75fb…` stays Bun `1.4.4` until rebuilt. | **Evidenced** |
| Fresh install, upgrade from prior schema, backup/restore on separate target, failed-upgrade rollback | `tests/schema-v2.test.ts` (v2–v14 migrations) + `tests/p5-drills.test.ts`: fresh install CLI/dashboard smoke, WAL-checkpointed SHA-256 backup/restore preserving run/task/deploy/audit rows, legacy `v1` → `v14` upgrade, and faulted migration recovery from verified backup copy. | **Evidenced (portable drills)** |
| Storage-failure / read-only / corrupt / missing DB / operator-disconnect drills | `tests/p5-drills.test.ts` + `src/dashboard.ts` `openExistingDb` `503` catch: `0o444` read-only DB refuses writes while audit/dashboard stay readable; corrupt DB returns `503` without host-path leak (bug caught and fixed in this PR) and exits non-zero on CLI; missing DB is never created (`loom audit` exits `0` informational); expired lease closes admission with no dashboard running while `loom kill status` stays actionable. | **Evidenced (portable drills)** |
| Retention, archival, secret handling, deletion/export policy | `docs/runbooks.md` §7 (append-only ledger, no raw prompts/secrets stored, SHA-256 archival outside runtime DB, disposable-scratch-only deletion). Automated scans: `gitleaks` `dir` + `git` clean, `bun audit` clean. | **Documented & scanned** |
| Drift/calibration & price/policy provenance | `docs/runbooks.md` §5 recurring maintenance table + `tests/evals/p3-baseline.ts` (`bun run baseline`); OpenRouter fixture allowance explicitly bounded (`2027-01-08T00:00:00Z`). | **Documented** |
| Independent review & owner G5 closure approval | **Pending** — dispatch `ishan-reviewer` on the merged/fixed artifact and record Ishan's explicit human disposition + owner G5 closure approval. | **Open gate** |

## Support matrix (private-beta ceiling)

- **Control plane & CI:** Bun `1.5.0`, SQLite forward-only schema `v14`, MIT
  license, zero runtime npm dependencies.
- **Staging deploy target:** bundle-only `systemd --user` profile (G4 closed at
  `5d1fe24`; Option C app SQLite migrations remain deferred).
- **Isolated worker rootfs:** pinned `0cdf75fb…` (Bun `1.4.4`; rebuild required
  before aligning with Bun `1.5.0`).
- **Dashboard:** local loopback-only (`127.0.0.1` / `::1` / `[::1]`); remote
  public hosting and authentication remain out of scope.

## Recurring maintenance & open dates

| Item | Next date / trigger | Action |
| --- | --- | --- |
| Trivy `0.77.0` DB `a109e73f…` | **`2026-12-28T01:17:07Z`** | Refresh DB and rescan pinned rootfs `0cdf75fb…`. |
| OpenRouter fixture allowance | **`2027-01-08T00:00:00Z`** | Owner decision to extend or retire `GATEWAY_FIXTURE_ALLOWANCE_EXPIRES_AT`. |
| Named HIGH CVE exception (`CVE-2026-146838`) | **`2027-01-11`** | Re-evaluate unfixed `libc-bin`/`libc6` exceptions. |
| Rootfs / Bun alignment | Next rootfs rebuild | Rebuild `0cdf75fb…`, re-qualify lab + Trivy baseline, then bump `1.4.4` → `1.5.0` pins. |

## Deferred items carried into pre-pilot / P6

- CLI `loom deploy propose --reason promote` and unused `confirm --artifact-root`
  cleanup (remaining **R-003**).
- `fixture:` / `synthetic: true` retirement once a non-synthetic target profile
  is authorized (remaining **R-004**).
- Multi-store `deriveCurrentDeployHash` filtering if one environment hosts
  multiple target stores (remaining **R-005**).
- **Option C** app SQLite migration/backup-restore target adapter.
- Remote/authenticated dashboard hosting (if ever requested).
- Real production-like pilot (P6 — requires separate explicit owner
  authorization and ≥4 active weeks / ≥30 supervised workflow attempts).
