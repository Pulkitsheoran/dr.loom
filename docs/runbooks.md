# Loom Operator Runbooks

Operational procedures for the single-tenant, self-hosted Loom control plane
and its **bundle-only `systemd --user` staging profile** (G4 closed
2026-12-27 at `5d1fe24`). **No production authority is implied** by these
runbooks; a production-like pilot requires separate explicit owner
authorization.

Never place credentials, raw `.env` values, private keys, internal IPs, or
hostnames into command logs, PRs, issues, or repo files.

## 1. Runtime pins and verification

| Component | Pinned version | Location / check |
| --- | --- | --- |
| Control plane & CI | **Bun `1.5.0`** | `.github/workflows/ci.yml` (`bun-version: 1.5.0`), `bun --version` |
| Isolated worker rootfs | **Bun `1.4.4`** | Pinned rootfs `0cdf75fb…` (`/usr/local/bin/bun`); **do not** bump `tests/fixtures/runner-access-worker.ts` or `tests/evals/runner-domain.ts` until the rootfs is rebuilt and re-pinned. |
| Secret scanner | **gitleaks `8.30.1`** | Checksum-verified binary under `/tmp/opencode/gitleaks-8.30.1/gitleaks` |
| Vulnerability scanner | **Trivy `0.77.0`** | Staging VM lab cache (`/mnt/loom-data/loom-lab/trivy/trivy`) |

Standard verification gate order:

```bash
bun run fmt && bun run lint
bun run check
bun test --coverage
bun run drill
bun tests/evals/p4-deploy-golden.ts
bun tests/evals/p4-staging-deploy.ts   # skips cleanly without LOOM_LAB_STAGING=1
bun audit
/tmp/opencode/gitleaks-8.30.1/gitleaks dir . --no-banner --redact
/tmp/opencode/gitleaks-8.30.1/gitleaks git . --no-banner --redact
git diff --check
```

## 2. Database backup, restore, and read-only inspection

- Never run `loom status`, `loom audit`, or `loom deploy status` expecting it
  to create a missing DB; `openExistingDb` refuses missing stores.
- Before any schema upgrade or manual maintenance, take a consistent SQLite
  backup (WAL checkpointed / offline copy) to a separate path and record its
  SHA-256.
- Restore only into a **separate disposable path** first and verify with
  `loom audit --db <copy> --json` and `loom status --db <copy> --run <id> --json`
  before pointing any operator workflow at it.
- Runtime SQLite schema migrations are forward-only; rollback from an aborted
  or failed upgrade uses the verified backup copy.

## 3. Kill, audit, and reset

```bash
loom audit --db <db> --json
loom kill status --db <db> --scope run:<id> --json
loom kill engage --db <db> --scope run:<id> --synthetic \
  --actor human:<id> --reason "<why>" --evidence trace:<ref> --json
loom kill plan-reset --db <db> --scope run:<id> --json
```

`kill reset` requires the exact `--snapshot <hash>` returned by `plan-reset`,
`--cleanup-evidence <ref>`, and zero unresolved actions/outbox intents. If
`plan-reset` reports `blocked: true`, reconcile every unresolved domain/intent
first; never clear kill state blindly.

## 4. Controlled deployment, rollback, and reconciliation (`loom deploy`)

All five R-19 gates require an existing DB, a live workspace lease matching
`--run/--thread/--workspace/--owner/--epoch`, and a scoped `deploy:<env>`
grant. Gate 3 (`authorize`) requires a `human:` actor (distinct from proposer
on `prod`).

1. **Propose:** `loom deploy propose --db <db> <ctx> --action <uuid> --env staging --artifact-dir <dir> --target-store <store> --reason deploy --why "<why>" --actor <actor> --json`
2. **Verify:** `loom deploy verify --db <db> <ctx> --action <uuid> --artifact-dir <dir> --actor system:verifier --evidence trace:verify:<id> --json`
3. **Authorize:** `loom deploy authorize --db <db> <ctx> --action <uuid> --actor human:<id> --evidence approval:<id> --json`
4. **Execute:** `loom deploy execute --db <db> <ctx> --action <uuid> --target-store <store> --target-dir <real-dir> --artifact-root <real-root> --artifact-dir <dir> --service <unit.service> --health-url http://127.0.0.1:<port>/health --deadline-ms 30000 --json`
   - `--deadline-ms` is a **positive duration in milliseconds** added to `Date.now()`.
   - `--health-url` must be `http://` loopback only (`127.0.0.1` or `[::1]`).
   - `target-dir`, `artifact-root`, `releases/`, and `releases/<sha>` must be real directories with no symlink components.
5. **Confirm:** `loom deploy confirm --db <db> <ctx> --action <uuid> --target-store <store> --target-dir <real-dir> --artifact-root <real-root> --service <unit.service> --health-url http://127.0.0.1:<port>/health --actor system:health --evidence trace:health:<id> --json`
6. **Inspect status (read-only):** `loom deploy status --db <db> --env staging --json` or `--action <uuid>`.

### Failure & recovery (R-004: symlink-before-restart)

`createSystemdDeployAdapter.applyStep` atomically flips `<target-dir>/current`
to the new staged release **before** running `systemctl --user restart <unit>`.

- If `restart` exits non-zero, `execute` returns `state: "unknown"` — **do not
  assume `current` still points to the prior release.**
- `confirm` refuses to run until every step intent is settled.
- Inspect the live unit (`systemctl --user status <unit>`) and symlink target
  (`readlink -f <target-dir>/current`), then reconcile explicitly as a `human:`
  actor:
  ```bash
  loom deploy reconcile --db <db> <ctx> --action <uuid> \
    --intent <intent-uuid> --attempt <attempt-uuid> \
    --outcome applied|unknown|not-applied \
    --actor human:<id> --evidence trace:reconcile:<id> --json
  ```
- Run `loom deploy confirm` to settle the failure and open rollback (if the
  prior release is healthy), or escalate if rollback also fails
  (`escalated: true`, `needs-human` incident-wide retry fence).
- **Double-failed rollback stops retries.** Do not force a third automated
  rollback; investigate the target host manually and open a new operator-led
  recovery plan.

## 5. Recurring maintenance schedule

| Item | Cadence / next date | Action |
| --- | --- | --- |
| Trivy `0.77.0` DB & rootfs `0cdf75fb…` rescan | Daily / before `NextUpdate` (`2026-12-28T01:17:07Z` for DB `a109e73f…`) | Download DB + rescan into a fresh `/mnt/loom-data/loom-lab/wp1scan<N>` dir under `env -i`; diff severities/fixable count vs prior scan; update `SPEC.md`, `decisions.md`, `research/pi/63-…`, and `research/pi/66-…`. |
| Named HIGH CVE exception review | **`2027-01-11`** | Re-evaluate unfixed HIGH exceptions including reclassified `CVE-2026-146838` (`libc-bin`/`libc6` `2.36-9+deb12u15`). |
| OpenRouter fixture allowance | **`2027-01-08T00:00:00Z`** | Owner decision to extend or retire `GATEWAY_FIXTURE_ALLOWANCE_EXPIRES_AT` (`src/gateway.ts`, `decisions.md`). |
| Rootfs / Bun alignment | On next rootfs rebuild | Rebuild pinned rootfs `0cdf75fb…` with updated Debian/Bun pins, re-run full lab qualification + Trivy baseline, and only then bump `runner-access-worker.ts` / `runner-domain.ts`. |

## 6. Deferred pre-pilot / P5 backlog (tracked from G4 review)

- **R-003 (remaining):** add `--reason promote` to `loom deploy propose` and remove unused `--artifact-root` requirement from `loom deploy confirm` if needed before a pilot.
- **R-004 (remaining):** keep `fixture:` / `synthetic: true` outbox labels until a separately authorized production-qualified deploy profile exists.
- **R-005 (remaining):** add optional `targetStore` filtering to `deriveCurrentDeployHash` if an environment ever hosts multiple target stores.
- **Option C:** app SQLite migration / backup-restore target adapter remains deferred until a target ships app schema migrations alongside bundles.
