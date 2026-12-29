import { mkdtempSync, rmSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import {
	buildDashboardSnapshot,
	renderDashboardHtml,
} from "../../src/dashboard.ts";
import * as s from "../../src/index.ts";

const AUDIT_ROWS = 100_000;
const SAMPLES = 20;

const dir = mkdtempSync(join(tmpdir(), "loom-p5-bench-"));
try {
	const dbPath = join(dir, "bench.db");
	const db = s.openDb(dbPath);
	s.initSchema(db);
	const now = Date.now();
	const runId = "run-bench";
	const ctx: s.WriteContext = {
		runId,
		threadId: "main",
		workspace: "/fixture/bench",
		owner: "supervisor",
		epoch: 1,
		nowMs: now,
	};
	s.acquireWorkspaceLease(db, {
		runId,
		workspace: ctx.workspace,
		owner: ctx.owner,
		ttlMs: 120_000,
		nowMs: now,
	});
	s.initRun(
		db,
		{
			runId,
			runbook: "p5-bench",
			goal: "100k-audit read latency benchmark",
			scale: "standard",
			frameworkCommit: "a".repeat(40),
			frameworkVersion: "2.1.0",
			frameworkLockSha256: "b".repeat(64),
		},
		ctx,
	);
	const insert = db.prepare(
		"INSERT INTO audit (run_id, thread_id, action_id, action, actor, tier, decision, outcome, evidence_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
	);
	const seedStart = performance.now();
	db.transaction(() => {
		const groups = Math.floor(AUDIT_ROWS / 3);
		for (let i = 0; i < groups; i++) {
			const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
			insert.run(
				runId,
				"main",
				id,
				"bench:op",
				"agent:bench",
				"standard",
				"pending",
				"pending",
				`trace:req:${i}`,
			);
			insert.run(
				runId,
				"main",
				id,
				"bench:op",
				"human:bench",
				"standard",
				"allowed",
				"pending",
				`approval:ok:${i}`,
			);
			insert.run(
				runId,
				"main",
				id,
				"bench:op",
				"system:bench",
				"standard",
				"allowed",
				"completed",
				`trace:done:${i}`,
			);
		}
		for (let i = groups * 3; i < AUDIT_ROWS; i++) {
			const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
			insert.run(
				runId,
				"main",
				id,
				"bench:op",
				"agent:bench",
				"standard",
				"pending",
				"pending",
				`trace:tail:${i}`,
			);
		}
	})();
	const seedMs = Math.round(performance.now() - seedStart);
	db.close();

	const ro = s.openExistingDb(dbPath, true);
	try {
		const snapMs: number[] = [];
		const htmlMs: number[] = [];
		for (let i = 0; i < SAMPLES; i++) {
			const t0 = performance.now();
			const snap = buildDashboardSnapshot(ro, { runId, limit: 20 });
			const t1 = performance.now();
			renderDashboardHtml(snap);
			const t2 = performance.now();
			snapMs.push(t1 - t0);
			htmlMs.push(t2 - t1);
		}
		const pct = (xs: number[], p: number) => {
			const sorted = [...xs].sort((a, b) => a - b);
			return Number(
				(
					sorted[
						Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)
					] ?? 0
				).toFixed(2),
			);
		};
		const result = {
			auditRows: AUDIT_ROWS,
			samples: SAMPLES,
			bun: Bun.version,
			cpuModel: cpus()[0]?.model ?? "unknown",
			cpuCount: cpus().length,
			seedMs,
			snapshotP50Ms: pct(snapMs, 0.5),
			snapshotP95Ms: pct(snapMs, 0.95),
			snapshotMaxMs: pct(snapMs, 1),
			htmlP95Ms: pct(htmlMs, 0.95),
			targetP95Ms: 1000,
			ok: pct(snapMs, 0.95) <= 1000,
		};
		console.log(JSON.stringify(result));
		if (!result.ok) process.exit(1);
	} finally {
		ro.close();
	}
} finally {
	rmSync(dir, { recursive: true, force: true });
}
