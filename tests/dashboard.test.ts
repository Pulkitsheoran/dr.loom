import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	buildDashboardSnapshot,
	createDashboardServer,
	renderDashboardHtml,
} from "../src/dashboard.ts";
import * as s from "../src/index.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function makeDbFixture() {
	const root = mkdtempSync(join(tmpdir(), "loom-dash-"));
	const dbPath = join(root, "loom.db");
	const db = s.openDb(dbPath);
	s.initSchema(db);
	const now = Date.now();
	for (const runId of ["run-alpha", "run-beta", "run-gamma"]) {
		const ctx: s.WriteContext = {
			runId,
			threadId: "main",
			workspace: `/fixture/${runId}`,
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
				runbook: "fixture",
				goal:
					runId === "run-alpha"
						? '<script>alert("xss")</script> Safe & Sound'
						: `Goal for ${runId}`,
				scale: "small",
				frameworkCommit: "a".repeat(40),
				frameworkVersion: "2.1.0",
				frameworkLockSha256: "b".repeat(64),
			},
			ctx,
		);
	}
	const alphaCtx: s.WriteContext = {
		runId: "run-alpha",
		threadId: "main",
		workspace: "/fixture/run-alpha",
		owner: "supervisor",
		epoch: 1,
		nowMs: now,
	};
	s.setBudgetLimit(db, {
		runId: "run-alpha",
		kind: "tool-calls",
		limit: 10,
	});
	s.setBudgetLimit(db, {
		runId: "run-alpha",
		kind: "cost-tokens",
		limit: null,
	});
	s.createTask(db, alphaCtx, {
		taskId: "task-1",
		kind: "code",
		role: "developer",
	});
	s.openAction(db, {
		runId: "run-alpha",
		threadId: "main",
		actionId: "00000000-0000-4000-8000-000000006001",
		action: "deploy",
		actor: "agent:builder",
		tier: "high-risk",
		evidenceRef: "trace:pending:6001",
	});
	db.close();
	return {
		root,
		dbPath,
		cleanup: () => rmSync(root, { recursive: true, force: true }),
	};
}

test("buildDashboardSnapshot paginates runs, surfaces selectedRun details, and validates bounds", () => {
	const f = makeDbFixture();
	const ro = s.openExistingDb(f.dbPath, true);
	try {
		const page1 = buildDashboardSnapshot(ro, { limit: 2, cursor: 0 });
		expect(page1.asOf).toMatch(/^\d{4}-\d{2}-\d{2}T/);
		expect(page1.runs.total).toBe(3);
		expect(page1.runs.items.length).toBe(2);
		expect(page1.runs.nextCursor).toBe(2);
		expect(page1.globalKill.blocked).toBe(false);
		expect(page1.selectedRun).toBeNull();

		const page2 = buildDashboardSnapshot(ro, { limit: 2, cursor: 2 });
		expect(page2.runs.items.length).toBe(1);
		expect(page2.runs.nextCursor).toBeNull();

		const detailed = buildDashboardSnapshot(ro, { runId: "run-alpha" });
		expect(detailed.selectedRun?.runId).toBe("run-alpha");
		expect(detailed.selectedRun?.tasks.length).toBe(1);
		expect(detailed.selectedRun?.pendingApprovals.length).toBe(1);
		expect(
			detailed.selectedRun?.budgets.some((b) => b.mode === "meter-only"),
		).toBe(true);
		expect(detailed.selectedRun?.budgets.some((b) => b.mode === "capped")).toBe(
			true,
		);
		expect(detailed.selectedRun?.deployChains).toEqual([]);

		expect(() => buildDashboardSnapshot(ro, { limit: 0 })).toThrow(/limit/i);
		expect(() => buildDashboardSnapshot(ro, { limit: 51 })).toThrow(/limit/i);
		expect(() => buildDashboardSnapshot(ro, { cursor: -1 })).toThrow(/cursor/i);
	} finally {
		ro.close();
		f.cleanup();
	}
});

test("renderDashboardHtml escapes untrusted text and exposes accessible read-only landmarks", () => {
	const f = makeDbFixture();
	const ro = s.openExistingDb(f.dbPath, true);
	try {
		const snap = buildDashboardSnapshot(ro, {
			runId: "run-alpha",
			limit: 2,
			cursor: 0,
		});
		const html = renderDashboardHtml(snap);
		expect(html).not.toContain('<script>alert("xss")</script>');
		expect(html).toContain(
			"&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;",
		);
		expect(html).toContain("Safe &amp; Sound");
		expect(html).toContain("<main");
		expect(html).toContain("<nav");
		expect(html).toContain("read-only");
		expect(html).toContain("meter-only");
		expect(html).toContain("offset=2");
	} finally {
		ro.close();
		f.cleanup();
	}
});

test("createDashboardServer enforces loopback bind, GET/HEAD only, CSP headers, and clean error states", async () => {
	const f = makeDbFixture();
	const missingDb = join(f.root, "absent.db");
	try {
		expect(() =>
			createDashboardServer({ dbPath: f.dbPath, hostname: "0.0.0.0", port: 0 }),
		).toThrow(/loopback/i);

		const srv = createDashboardServer({
			dbPath: f.dbPath,
			hostname: "127.0.0.1",
			port: 0,
		});
		try {
			const base = `http://127.0.0.1:${srv.port}`;
			const health = await fetch(`${base}/healthz`);
			expect(health.status).toBe(200);
			expect(await health.json()).toMatchObject({ ok: true, readOnly: true });

			const htmlRes = await fetch(`${base}/?run=run-alpha`);
			expect(htmlRes.status).toBe(200);
			expect(htmlRes.headers.get("content-security-policy")).toContain(
				"default-src 'none'",
			);
			expect(htmlRes.headers.get("x-content-type-options")).toBe("nosniff");
			expect(htmlRes.headers.get("cache-control")).toBe("no-store");
			const body = await htmlRes.text();
			expect(body).not.toContain('<script>alert("xss")</script>');

			const headRes = await fetch(`${base}/`, { method: "HEAD" });
			expect(headRes.status).toBe(200);

			const api = await fetch(`${base}/api/snapshot?limit=2&cursor=0`);
			expect(api.status).toBe(200);
			const json = (await api.json()) as {
				runs: { total: number; nextCursor: number | null };
			};
			expect(json.runs.total).toBe(3);
			expect(json.runs.nextCursor).toBe(2);

			const post = await fetch(`${base}/api/snapshot`, { method: "POST" });
			expect(post.status).toBe(405);

			const badLimit = await fetch(`${base}/api/snapshot?limit=abc`);
			expect(badLimit.status).toBe(400);

			const unknownRun = await fetch(`${base}/api/snapshot?run=no-such-run`);
			expect(unknownRun.status).toBe(404);

			const notFound = await fetch(`${base}/nope`);
			expect(notFound.status).toBe(404);
		} finally {
			srv.stop(true);
		}

		const missingSrv = createDashboardServer({
			dbPath: missingDb,
			hostname: "127.0.0.1",
			port: 0,
		});
		try {
			const res = await fetch(
				`http://127.0.0.1:${missingSrv.port}/api/snapshot`,
			);
			expect(res.status).toBe(503);
			expect(await res.text()).not.toContain(f.root);
			expect(existsSync(missingDb)).toBe(false);
		} finally {
			missingSrv.stop(true);
		}
	} finally {
		f.cleanup();
	}
});

test("loom dashboard CLI appears in help and rejects non-loopback host", () => {
	const help = Bun.spawnSync([process.execPath, cli, "help", "--json"], {
		stdout: "pipe",
		stderr: "pipe",
	});
	expect(help.exitCode).toBe(0);
	expect(JSON.parse(help.stdout.toString()).commands).toContain("dashboard");

	const badHost = Bun.spawnSync(
		[
			process.execPath,
			cli,
			"dashboard",
			"--db",
			join(tmpdir(), "missing-dash.db"),
			"--host",
			"0.0.0.0",
			"--json",
		],
		{ stdout: "pipe", stderr: "pipe" },
	);
	expect(badHost.exitCode).toBe(1);
	expect(JSON.parse(badHost.stderr.toString()).reason).toMatch(/loopback/i);
});

test("dashboard covers Previous pager, empty run tables, deploy rows, and HTTP bounds errors", async () => {
	const f = makeDbFixture();
	const artDir = join(f.root, "art");
	const db = s.openDb(f.dbPath);
	try {
		const { mkdirSync, writeFileSync } = await import("node:fs");
		mkdirSync(artDir, { recursive: true });
		writeFileSync(join(artDir, "index.js"), "export const v=1;\n");
		const m1 = s.buildDeployManifest(artDir);
		s.proposeDeploy(
			db,
			{
				runId: "run-beta",
				threadId: "main",
				workspace: "/fixture/run-beta",
				owner: "supervisor",
				epoch: 1,
				nowMs: Date.now(),
			},
			{
				actionId: "00000000-0000-4000-8000-000000006101",
				environment: "staging",
				manifest: m1,
				targetStore: "store:dash-beta",
				reason: "deploy",
				why: "dashboard row test",
				actor: "agent:builder",
			},
		);
	} finally {
		db.close();
	}
	const srv = createDashboardServer({
		dbPath: f.dbPath,
		hostname: "127.0.0.1",
		port: 0,
	});
	try {
		const base = `http://127.0.0.1:${srv.port}`;
		const betaHtml = await (
			await fetch(`${base}/?run=run-beta&limit=2&cursor=2`)
		).text();
		expect(betaHtml).toContain("Previous");
		expect(betaHtml).toContain("No budgets configured");
		expect(betaHtml).toContain("No tasks");
		expect(betaHtml).toContain("00000000-0000-4000-8000-000000006101");
		expect(betaHtml).toContain("propose (recorded)");

		const badBound = await fetch(`${base}/api/snapshot?limit=0`);
		expect(badBound.status).toBe(400);
	} finally {
		srv.stop(true);
		f.cleanup();
	}
});
