import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	buildDashboardSnapshot,
	createDashboardServer,
} from "../src/dashboard.ts";
import * as s from "../src/index.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const repoRoot = fileURLToPath(new URL("..", import.meta.url));

const legacyV1Sql = `
  CREATE TABLE transitions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    phase TEXT NOT NULL,
    status TEXT NOT NULL,
    resume_point TEXT NOT NULL,
    evidence_ref TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
  CREATE INDEX idx_transitions_run ON transitions (run_id, id);
  CREATE TABLE leases (
    workspace TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    epoch INTEGER NOT NULL,
    acquired_at TEXT NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT NOT NULL,
    action TEXT NOT NULL,
    decision TEXT NOT NULL,
    outcome TEXT NOT NULL,
    evidence_ref TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  );
`;

function sha256File(path: string): string {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function withTempDir<T>(fn: (dir: string) => T): T {
	const dir = mkdtempSync(join(tmpdir(), "loom-p5-drill-"));
	try {
		return fn(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function seedOperatorDb(dbPath: string, artifactDir: string, nowMs: number) {
	mkdirSync(artifactDir, { recursive: true });
	writeFileSync(join(artifactDir, "index.js"), "export const v = 1;\n");
	const db = s.openDb(dbPath);
	try {
		s.initSchema(db);
		const ctx: s.WriteContext = {
			runId: "run-p5",
			threadId: "main",
			workspace: "/fixture/run-p5",
			owner: "supervisor",
			epoch: 1,
			nowMs,
		};
		s.acquireWorkspaceLease(db, {
			runId: ctx.runId,
			workspace: ctx.workspace,
			owner: ctx.owner,
			ttlMs: 120_000,
			nowMs,
		});
		s.initRun(
			db,
			{
				runId: ctx.runId,
				runbook: "p5-drill",
				goal: "Verify backup, restore, and failure safety",
				scale: "small",
				frameworkCommit: "a".repeat(40),
				frameworkVersion: "2.1.0",
				frameworkLockSha256: "b".repeat(64),
			},
			ctx,
		);
		s.createTask(db, ctx, {
			taskId: "task-drill-1",
			kind: "ops",
			role: "developer",
		});
		s.openAction(db, {
			runId: ctx.runId,
			threadId: ctx.threadId,
			actionId: "00000000-0000-4000-8000-000000007001",
			action: "deploy",
			actor: "agent:builder",
			tier: "high-risk",
			evidenceRef: "trace:p5:7001",
		});
		s.proposeDeploy(db, ctx, {
			actionId: "00000000-0000-4000-8000-000000007101",
			environment: "staging",
			manifest: s.buildDeployManifest(artifactDir),
			targetStore: "store:p5-drill",
			reason: "deploy",
			why: "p5 backup drill",
			actor: "agent:builder",
		});
		db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
	} finally {
		db.close();
	}
}

test("fresh install smoke and WAL-checkpointed backup/restore preserve full state on a separate target", async () => {
	const dir = mkdtempSync(join(tmpdir(), "loom-p5-backup-"));
	try {
		const liveDb = join(dir, "live.db");
		const backupDb = join(dir, "backup.db");
		const restoredDb = join(dir, "restored.db");
		seedOperatorDb(liveDb, join(dir, "art"), Date.now());

		// Backup via SQLite checkpoint + byte copy + SHA-256 verification.
		copyFileSync(liveDb, backupDb);
		const backupSha = sha256File(backupDb);
		copyFileSync(backupDb, restoredDb);
		expect(sha256File(restoredDb)).toBe(backupSha);

		const statusRes = Bun.spawnSync(
			[
				process.execPath,
				cli,
				"status",
				"--db",
				restoredDb,
				"--run",
				"run-p5",
				"--json",
			],
			{ stdout: "pipe", stderr: "pipe" },
		);
		expect(statusRes.exitCode).toBe(0);
		expect(JSON.parse(statusRes.stdout.toString())).toMatchObject({
			runId: "run-p5",
		});

		const auditRes = Bun.spawnSync(
			[process.execPath, cli, "audit", "--db", restoredDb, "--json"],
			{ stdout: "pipe", stderr: "pipe" },
		);
		expect(auditRes.exitCode).toBe(0);

		const srv = createDashboardServer({
			dbPath: restoredDb,
			hostname: "127.0.0.1",
			port: 0,
		});
		try {
			const base = `http://127.0.0.1:${srv.port}`;
			const health = await fetch(`${base}/healthz`);
			expect(health.status).toBe(200);
			const snapRes = await fetch(`${base}/api/snapshot?run=run-p5`);
			expect(snapRes.status).toBe(200);
			const snap = (await snapRes.json()) as ReturnType<
				typeof buildDashboardSnapshot
			>;
			expect(snap.runs.total).toBe(1);
			expect(snap.selectedRun?.tasks.length).toBe(1);
			expect(snap.selectedRun?.pendingApprovals.length).toBe(2);
			expect(snap.selectedRun?.deployChains.length).toBe(1);
			expect(sha256File(backupDb)).toBe(backupSha);
		} finally {
			srv.stop(true);
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("legacy v1 upgrades to v14 and failed upgrade recovers cleanly from backup copy", () => {
	withTempDir((dir) => {
		const legacyDb = join(dir, "legacy.db");
		const backupDb = join(dir, "legacy.backup.db");
		const failedDb = join(dir, "failed-upgrade.db");
		const recoveredDb = join(dir, "recovered.db");

		const raw = new Database(legacyDb);
		raw.exec(legacyV1Sql);
		raw
			.query(
				"INSERT INTO transitions (run_id, phase, status, resume_point, evidence_ref) VALUES (?, ?, ?, ?, ?)",
			)
			.run("legacy-run", "plan", "committed", "step-1", "trace:legacy:1");
		raw.close();

		copyFileSync(legacyDb, backupDb);
		const backupSha = sha256File(backupDb);

		// Simulate a mid-upgrade failure: incompatible table prevents schema v2+ commit.
		copyFileSync(backupDb, failedDb);
		const broken = s.openDb(failedDb);
		broken.exec("CREATE TABLE schema_migrations (bad_col TEXT NOT NULL);");
		expect(() => s.initSchema(broken)).toThrow();
		broken.close();

		// Roll back by restoring the untouched verified backup to a clean target and upgrading.
		expect(sha256File(backupDb)).toBe(backupSha);
		copyFileSync(backupDb, recoveredDb);
		const okDb = s.openDb(recoveredDb);
		try {
			s.initSchema(okDb);
			expect(okDb.query("PRAGMA user_version").get()).toEqual({
				user_version: 14,
			});
			const row = okDb
				.query("SELECT run_id, resume_point FROM transitions WHERE run_id = ?")
				.get("legacy-run");
			expect(row).toEqual({ run_id: "legacy-run", resume_point: "step-1" });
		} finally {
			okDb.close();
		}
	});
});

test("storage failures fail closed: read-only DB, corrupt DB, and missing DB never lose data or leak paths", async () => {
	const dir = mkdtempSync(join(tmpdir(), "loom-p5-storage-"));
	const roDb = join(dir, "readonly.db");
	try {
		seedOperatorDb(roDb, join(dir, "art"), Date.now());
		chmodSync(roDb, 0o444);

		// Read-only SQLite rejects mutating writes while preserving readable state.
		const writer = new Database(roDb);
		try {
			expect(() =>
				s.createTask(
					writer,
					{
						runId: "run-p5",
						threadId: "main",
						workspace: "/fixture/run-p5",
						owner: "supervisor",
						epoch: 1,
						nowMs: Date.now(),
					},
					{ taskId: "task-blocked", kind: "ops", role: "developer" },
				),
			).toThrow();
		} finally {
			writer.close();
		}

		const auditRes = Bun.spawnSync(
			[process.execPath, cli, "audit", "--db", roDb, "--json"],
			{ stdout: "pipe", stderr: "pipe" },
		);
		expect(auditRes.exitCode).toBe(0);

		const roSrv = createDashboardServer({
			dbPath: roDb,
			hostname: "127.0.0.1",
			port: 0,
		});
		try {
			const res = await fetch(`http://127.0.0.1:${roSrv.port}/api/snapshot`);
			expect(res.status).toBe(200);
		} finally {
			roSrv.stop(true);
		}

		// Corrupt DB fails closed on CLI and dashboard without exposing host paths.
		const corruptDb = join(dir, "corrupt.db");
		writeFileSync(corruptDb, "not a sqlite database");
		const corruptCli = Bun.spawnSync(
			[process.execPath, cli, "audit", "--db", corruptDb, "--json"],
			{ stdout: "pipe", stderr: "pipe" },
		);
		expect(corruptCli.exitCode).not.toBe(0);

		const corruptSrv = createDashboardServer({
			dbPath: corruptDb,
			hostname: "127.0.0.1",
			port: 0,
		});
		try {
			const res = await fetch(
				`http://127.0.0.1:${corruptSrv.port}/api/snapshot`,
			);
			expect(res.status).toBe(503);
			expect(await res.text()).not.toContain(dir);
		} finally {
			corruptSrv.stop(true);
		}

		// Missing DB is informational and never created by read-only CLI inspection.
		const missingDb = join(dir, "absent.db");
		const missingCli = Bun.spawnSync(
			[process.execPath, cli, "audit", "--db", missingDb, "--json"],
			{ stdout: "pipe", stderr: "pipe" },
		);
		expect(missingCli.exitCode).toBe(0);
		expect(JSON.parse(missingCli.stdout.toString())).toEqual({
			domains: [],
			fenced: false,
		});
		expect(existsSync(missingDb)).toBe(false);
	} finally {
		if (existsSync(roDb)) chmodSync(roDb, 0o644);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("operator disconnect (expired lease) closes admission without requiring dashboard availability", () => {
	withTempDir((dir) => {
		const dbPath = join(dir, "disconnect.db");
		const start = Date.now();
		seedOperatorDb(dbPath, join(dir, "art"), start);

		const db = s.openDb(dbPath);
		try {
			// Simulate operator disconnect past TTL (120s) with no dashboard server running.
			expect(() =>
				s.createTask(
					db,
					{
						runId: "run-p5",
						threadId: "main",
						workspace: "/fixture/run-p5",
						owner: "supervisor",
						epoch: 1,
						nowMs: start + 180_000,
					},
					{ taskId: "task-after-expiry", kind: "ops", role: "developer" },
				),
			).toThrow();
		} finally {
			db.close();
		}

		const killStatus = Bun.spawnSync(
			[
				process.execPath,
				cli,
				"kill",
				"status",
				"--db",
				dbPath,
				"--scope",
				"run:run-p5",
				"--json",
			],
			{ stdout: "pipe", stderr: "pipe" },
		);
		expect(killStatus.exitCode).toBe(0);
		expect(JSON.parse(killStatus.stdout.toString())).toMatchObject({
			blocked: false,
		});
	});
});

test("supply-chain inventory pins runtime, frozen lockfile, license, and zero runtime dependencies", () => {
	const pkg = JSON.parse(
		readFileSync(join(repoRoot, "package.json"), "utf8"),
	) as {
		license?: string;
		dependencies?: Record<string, string>;
		devDependencies?: Record<string, string>;
	};
	expect(pkg.license).toBe("MIT");
	expect(pkg.dependencies).toBeUndefined();
	expect(existsSync(join(repoRoot, "bun.lock"))).toBe(true);

	const ci = readFileSync(join(repoRoot, ".github/workflows/ci.yml"), "utf8");
	expect(ci).toContain("bun-version: 1.5.0");
	expect(ci).toContain("bun install --frozen-lockfile");
	expect(ci).toContain("bun audit");
});

test("read-only parent directory blocks WAL writes and fails closed safely on reopen (R-002/R-006)", () => {
	// Skip permission-bit enforcement when running as UID 0 (root ignores 0o555/0o444).
	if (typeof process.getuid === "function" && process.getuid() === 0) return;
	const dir = mkdtempSync(join(tmpdir(), "loom-p5-rodir-"));
	const roDir = join(dir, "locked");
	mkdirSync(roDir, { recursive: true });
	const dbPath = join(roDir, "store.db");
	try {
		seedOperatorDb(dbPath, join(dir, "art"), Date.now());
		chmodSync(roDir, 0o555);
		const writer = new Database(dbPath);
		try {
			expect(() =>
				s.createTask(
					writer,
					{
						runId: "run-p5",
						threadId: "main",
						workspace: "/fixture/run-p5",
						owner: "supervisor",
						epoch: 1,
						nowMs: Date.now(),
					},
					{ taskId: "task-rodir-blocked", kind: "ops", role: "developer" },
				),
			).toThrow();
		} finally {
			writer.close();
		}
		// Without -shm creation permission in a 0o555 directory, WAL reopen fails closed.
		expect(() => s.openExistingDb(dbPath, true)).toThrow();
		// Writable directory restored -> all committed data remains intact.
		chmodSync(roDir, 0o755);
		const ro = s.openExistingDb(dbPath, true);
		try {
			expect(buildDashboardSnapshot(ro).runs.total).toBe(1);
		} finally {
			ro.close();
		}
	} finally {
		chmodSync(roDir, 0o755);
		rmSync(dir, { recursive: true, force: true });
	}
});

test("gateway outage (HTTP 503 and timeout) fails closed without affecting operator kill status (R-002)", async () => {
	const dir = mkdtempSync(join(tmpdir(), "loom-p5-outage-"));
	const dbPath = join(dir, "outage.db");
	try {
		const now = Date.now();
		seedOperatorDb(dbPath, join(dir, "art"), now);
		const db = s.openDb(dbPath);
		try {
			s.setBudgetLimit(db, {
				runId: "run-p5",
				kind: "cost-tokens",
				limit: 1000,
			});
			const ctx: s.WriteContext = {
				runId: "run-p5",
				threadId: "main",
				workspace: "/fixture/run-p5",
				owner: "supervisor",
				epoch: 1,
				nowMs: now,
			};
			const allowlist = [
				{
					operationId: "fixture.chat",
					host: "openrouter.ai",
					pathTemplate: "/api/v1/chat/completions",
					method: "POST",
				},
			];
			const req = {
				callId: "00000000-0000-4000-8000-000000007901",
				operationId: "fixture.chat",
				body: JSON.stringify({ model: "fixture", messages: [] }),
				estimateTokens: 10,
			};
			await expect(
				s.executeGatewayCall(db, ctx, {
					allowlist,
					allowanceExpiresAt: now + 60_000,
					request: req,
					transport: async () => ({ status: 503, body: "upstream down" }),
				}),
			).rejects.toThrow("Gateway call failed: http-503");

			await expect(
				s.executeGatewayCall(db, ctx, {
					allowlist,
					allowanceExpiresAt: now + 60_000,
					request: { ...req, callId: "00000000-0000-4000-8000-000000007902" },
					timeoutMs: 20,
					transport: async () =>
						new Promise(() => {
							// Never resolves — simulates provider hang.
						}),
				}),
			).rejects.toThrow("Gateway call failed: timeout");

			expect(s.getKillStatus(db, "run-p5").blocked).toBe(false);
		} finally {
			db.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("fresh store initialization, idempotent initSchema reopen, and temp-dir cleanup (R-002)", () => {
	const storeDir = mkdtempSync(join(tmpdir(), "loom-p5-lifecycle-"));
	try {
		const dbPath = join(storeDir, "loom.db");
		// Initialize fresh v14 store and verify read-only CLI audit succeeds.
		const db = s.openDb(dbPath);
		s.initSchema(db);
		db.close();
		expect(
			Bun.spawnSync(
				[process.execPath, cli, "audit", "--db", dbPath, "--json"],
				{
					stdout: "pipe",
					stderr: "pipe",
				},
			).exitCode,
		).toBe(0);

		// Re-running initSchema on an existing v14 store is idempotent (schema upgrade v1->v14 is tested separately above).
		const reopened = s.openDb(dbPath);
		s.initSchema(reopened);
		expect(reopened.query("PRAGMA user_version").get()).toEqual({
			user_version: 14,
		});
		reopened.close();

		// Removing the temporary store directory leaves no stray files there.
		rmSync(storeDir, { recursive: true, force: true });
		expect(existsSync(storeDir)).toBe(false);
	} finally {
		rmSync(storeDir, { recursive: true, force: true });
	}
});
