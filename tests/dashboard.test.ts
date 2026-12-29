import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	buildDashboardSnapshot,
	createDashboardServer,
	handleDashboardRequest,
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

test("issue #63 R-001: dashboard rejects non-loopback Host headers (DNS rebinding)", async () => {
	const f = makeDbFixture();
	const srv = createDashboardServer({
		dbPath: f.dbPath,
		hostname: "127.0.0.1",
		port: 0,
	});
	const srv6 = createDashboardServer({
		dbPath: f.dbPath,
		hostname: "::1",
		port: 0,
	});
	try {
		const base = `http://127.0.0.1:${srv.port}`;
		for (const badHost of [
			"evil.example",
			`evil.example:${srv.port}`,
			"127.0.0.1.evil.example",
			"127.0.0.1:notaport",
			"127.0.0.1:99999",
			"bad@127.0.0.1",
		]) {
			const res = await fetch(`${base}/api/snapshot?run=run-alpha`, {
				headers: { Host: badHost },
			});
			expect(res.status).toBe(403);
			expect(res.headers.get("content-security-policy")).toContain(
				"default-src 'none'",
			);
			const text = await res.text();
			expect(text).not.toContain("run-alpha");
		}
		const healthBad = await fetch(`${base}/healthz`, {
			headers: { Host: "evil.example" },
		});
		expect(healthBad.status).toBe(403);

		const okRes = await fetch(`${base}/api/snapshot`, {
			headers: { Host: `127.0.0.1:${srv.port}` },
		});
		expect(okRes.status).toBe(200);

		const base6 = `http://[::1]:${srv6.port}`;
		const ok6 = await fetch(`${base6}/api/snapshot`, {
			headers: { Host: `[::1]:${srv6.port}` },
		});
		expect(ok6.status).toBe(200);
		const bad6 = await fetch(`${base6}/api/snapshot`, {
			headers: { Host: "evil.example" },
		});
		expect(bad6.status).toBe(403);
	} finally {
		srv.stop(true);
		srv6.stop(true);
		f.cleanup();
	}
});

test("issue #63 R-002: snapshot redacts raw outbox payloads, prompts, leases workspace, and domain paths", async () => {
	const f = makeDbFixture();
	const db = s.openDb(f.dbPath);
	const sentinelPrompt = "SENTINEL_SECRET_PROMPT_12345";
	try {
		const now = Date.now();
		const ctx: s.WriteContext = {
			runId: "run-alpha",
			threadId: "main",
			workspace: "/fixture/run-alpha",
			owner: "supervisor",
			epoch: 1,
			nowMs: now,
		};
		db.transaction(() => {
			const aid = "00000000-0000-4000-8000-000000006201";
			const iid = "00000000-0000-4000-8000-000000006202";
			s.openAction(db, {
				runId: ctx.runId,
				threadId: ctx.threadId,
				actionId: aid,
				action: "fixture:gateway",
				actor: "agent:gateway-ledger",
				tier: "standard",
			});
			s.recordVerdict(db, {
				runId: ctx.runId,
				threadId: ctx.threadId,
				actionId: aid,
				actor: "human:ops",
				decision: "allowed",
				evidenceRef: "approval:gateway-fixture",
			});
			s.enqueueOutbox(db, ctx, {
				intentId: iid,
				actionId: aid,
				kind: "fixture:gateway-call",
				target: "fixture:gateway:fixture.chat",
				payload: JSON.stringify({
					callId: "00000000-0000-4000-8000-000000006203",
					operationId: "fixture.chat",
					body: JSON.stringify({
						model: "fixture-model",
						messages: [{ role: "user", content: sentinelPrompt }],
					}),
					estimateTokens: 100,
				}),
				replay: "reconcile",
			});
		}).immediate();
		s.admitDomain(
			db,
			ctx,
			{
				domainId: "00000000-0000-4000-8000-000000006251",
				endpoint: "crun:///fixture/secret-crun-state",
				config: {
					inputRoot: "/fixture/secret-input-root",
					workspaceRoot: "/fixture/secret-work-root",
					workerSha256: "a".repeat(64),
				},
				deadlineMs: now + 60_000,
				authority: { kind: "root" },
				profileVersion: 2,
				backend: "crun",
				artifactDigest: `sha256:${"c".repeat(64)}`,
				cgroupLeaf: "secret-cgroup-leaf",
			},
			{
				defaultEffect: "deny",
				rules: [
					{
						scope: "global",
						tool: "runner.launch",
						pattern: "*",
						effect: "allow",
					},
				],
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
		const res = await fetch(
			`http://127.0.0.1:${srv.port}/api/snapshot?run=run-alpha`,
		);
		expect(res.status).toBe(200);
		const text = await res.text();
		expect(text).not.toContain(sentinelPrompt);
		expect(text).not.toContain('"payload"');
		expect(text).not.toContain("/fixture/run-alpha");
		expect(text).not.toContain("/fixture/secret-input-root");
		expect(text).not.toContain("/fixture/secret-work-root");
		expect(text).not.toContain("/fixture/secret-crun-state");
		expect(text).not.toContain("secret-cgroup-leaf");

		const parsed = JSON.parse(text) as {
			selectedRun: {
				outbox: Array<{ payloadHash: string; attemptCount: number }>;
				leases: Array<{ workspaceRef: string; expired: boolean }>;
				domains: Array<{ domainId: string; unresolved: boolean }>;
			};
		};
		expect(parsed.selectedRun.outbox[0]?.payloadHash).toMatch(/^[a-f0-9]{64}$/);
		expect(parsed.selectedRun.outbox[0]?.attemptCount).toBe(0);
		expect(parsed.selectedRun.leases[0]?.workspaceRef).toMatch(
			/^ws:[a-f0-9]{12}$/,
		);
		expect(typeof parsed.selectedRun.leases[0]?.expired).toBe("boolean");
		expect(parsed.selectedRun.domains[0]?.domainId).toBe(
			"00000000-0000-4000-8000-000000006251",
		);
		expect(parsed.selectedRun.domains[0]?.unresolved).toBe(true);
	} finally {
		srv.stop(true);
		f.cleanup();
	}
});

test("issue #63 R-003, R-005, and R-009: accurate totals, legacy/killed runs, and HTTP contract fixes", async () => {
	const f = makeDbFixture();
	const db = s.openDb(f.dbPath);
	try {
		const now = Date.now();
		const ctx: s.WriteContext = {
			runId: "run-alpha",
			threadId: "main",
			workspace: "/fixture/run-alpha",
			owner: "supervisor",
			epoch: 1,
			nowMs: now,
		};
		db.transaction(() => {
			for (let i = 1; i <= 5; i++) {
				const aid = `00000000-0000-4000-8000-00000000630${i}`;
				const iid = `00000000-0000-4000-8000-00000000640${i}`;
				s.openAction(db, {
					runId: ctx.runId,
					threadId: ctx.threadId,
					actionId: aid,
					action: "act",
					actor: "agent:builder",
					tier: "standard",
					evidenceRef: `trace:t:${i}`,
				});
				s.recordVerdict(db, {
					runId: ctx.runId,
					threadId: ctx.threadId,
					actionId: aid,
					decision: "allowed",
					actor: "human:ops",
					evidenceRef: `approval:a:${i}`,
				});
				s.enqueueOutbox(db, ctx, {
					intentId: iid,
					actionId: aid,
					kind: "fixture:noop",
					target: `fixture:noop:${i}`,
					payload: JSON.stringify({ i }),
					replay: "reconcile",
				});
			}
		}).immediate();
		// Add legacy-only transitions run and killed-only ghost run.
		db.query(
			"INSERT INTO transitions (run_id, phase, status, resume_point) VALUES (?, ?, ?, ?)",
		).run("legacy-only-run", "plan", "committed", "step-1");
		s.engageKill(db, {
			scope: "run:ghost-killed-run",
			actor: "human:ops",
			reason: "stop ghost",
			evidenceRef: "trace:kill:ghost",
			synthetic: true,
		});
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

		// R-003: true totals and truncation indicator in JSON and HTML.
		const snapRes = await fetch(`${base}/api/snapshot?run=run-alpha&limit=2`);
		expect(snapRes.status).toBe(200);
		const snap = (await snapRes.json()) as {
			runs: { total: number };
			selectedRun: {
				outbox: unknown[];
				totals: {
					tasks: number;
					outbox: number;
					domains: number;
					deployChains: number;
				};
				truncated: {
					tasks: boolean;
					outbox: boolean;
					domains: boolean;
					deployChains: boolean;
				};
			};
		};
		expect(snap.selectedRun.outbox.length).toBe(2);
		expect(snap.selectedRun.totals.outbox).toBe(5);
		expect(snap.selectedRun.truncated.outbox).toBe(true);
		expect(snap.runs.total).toBe(5);

		const html = await (await fetch(`${base}/?run=run-alpha&limit=2`)).text();
		expect(html).toContain("Unresolved outbox:</strong> 5 (showing 2 of 5)");

		// R-005: legacy-only and killed-only runs appear in Runs list.
		const listRes = await fetch(`${base}/api/snapshot?limit=10`);
		const listJson = (await listRes.json()) as {
			runs: {
				total: number;
				items: Array<{ runId: string; legacy: boolean; killed: boolean }>;
			};
		};
		expect(listJson.runs.total).toBe(5);
		const legacyRow = listJson.runs.items.find(
			(r) => r.runId === "legacy-only-run",
		);
		const ghostRow = listJson.runs.items.find(
			(r) => r.runId === "ghost-killed-run",
		);
		expect(legacyRow).toMatchObject({ legacy: true, killed: false });
		expect(ghostRow).toMatchObject({ legacy: true, killed: true });
		const listHtml = await (await fetch(`${base}/?limit=10`)).text();
		expect(listHtml).toContain("legacy-only-run");
		expect(listHtml).toContain("ghost-killed-run");
		expect(listHtml).toContain("(legacy)");

		// R-009: HTTP 405 Allow header and 400 validation errors.
		for (const method of ["PUT", "POST", "DELETE", "OPTIONS"]) {
			const mRes = await fetch(`${base}/api/snapshot`, { method });
			expect(mRes.status).toBe(405);
			expect(mRes.headers.get("allow")).toBe("GET, HEAD");
		}
		for (const badQuery of [
			"run=bad%20id",
			"run=",
			"run=%20%20",
			"run=bad%00id",
		]) {
			const bRes = await fetch(`${base}/api/snapshot?${badQuery}`);
			expect(bRes.status).toBe(400);
		}
	} finally {
		srv.stop(true);
		f.cleanup();
	}
});

test("PR #64 review follow-up: bare ::1, missing/duplicate Host, malformed URL, and direct unit totals", async () => {
	const f = makeDbFixture();
	try {
		// Bare ::1 accepted; missing and comma-joined duplicate Host rejected.
		const bare6 = handleDashboardRequest(
			new Request("http://127.0.0.1/healthz", { headers: { host: "::1" } }),
			{ dbPath: f.dbPath },
		);
		expect(bare6.status).toBe(200);

		const missingHost = handleDashboardRequest(
			{
				method: "GET",
				headers: new Headers(),
				url: "http://127.0.0.1/api/snapshot",
			} as Request,
			{ dbPath: f.dbPath },
		);
		expect(missingHost.status).toBe(403);
		expect(missingHost.headers.get("content-security-policy")).toContain(
			"default-src 'none'",
		);

		const dupHost = handleDashboardRequest(
			{
				method: "GET",
				headers: new Headers({ host: "127.0.0.1, evil.example" }),
				url: "http://127.0.0.1/api/snapshot",
			} as Request,
			{ dbPath: f.dbPath },
		);
		expect(dupHost.status).toBe(403);

		// Malformed URL triggers guarded 400 branch with security headers.
		const badUrl = handleDashboardRequest(
			{
				method: "GET",
				headers: new Headers({ host: "127.0.0.1" }),
				url: "http://[::1",
			} as Request,
			{ dbPath: f.dbPath },
		);
		expect(badUrl.status).toBe(400);
		expect(badUrl.headers.get("content-security-policy")).toContain(
			"default-src 'none'",
		);
		expect(await badUrl.json()).toEqual({
			ok: false,
			error: "Invalid request URL",
		});

		// Direct unit check of totals/truncated across tasks, outbox, domains, and deployChains.
		const { mkdirSync, writeFileSync } = await import("node:fs");
		const db = s.openDb(f.dbPath);
		try {
			const now = Date.now();
			const ctx: s.WriteContext = {
				runId: "run-alpha",
				threadId: "main",
				workspace: "/fixture/run-alpha",
				owner: "supervisor",
				epoch: 1,
				nowMs: now,
			};
			// Seed 2 extra tasks (3 total including task-1 from fixture).
			for (const taskId of ["task-2", "task-3"]) {
				s.createTask(db, ctx, { taskId, kind: "code", role: "developer" });
			}
			// Seed 3 unresolved outbox intents.
			db.transaction(() => {
				for (let i = 1; i <= 3; i++) {
					const aid = `00000000-0000-4000-8000-00000000650${i}`;
					const iid = `00000000-0000-4000-8000-00000000660${i}`;
					s.openAction(db, {
						runId: ctx.runId,
						threadId: ctx.threadId,
						actionId: aid,
						action: "act",
						actor: "agent:builder",
						tier: "standard",
						evidenceRef: `trace:u:${i}`,
					});
					s.recordVerdict(db, {
						runId: ctx.runId,
						threadId: ctx.threadId,
						actionId: aid,
						decision: "allowed",
						actor: "human:ops",
						evidenceRef: `approval:u:${i}`,
					});
					s.enqueueOutbox(db, ctx, {
						intentId: iid,
						actionId: aid,
						kind: "fixture:noop",
						target: `fixture:noop:u:${i}`,
						payload: JSON.stringify({ i }),
						replay: "reconcile",
					});
				}
			}).immediate();
			// Seed 3 domains.
			const allowLaunch: s.PolicyConfig = {
				defaultEffect: "deny",
				rules: [
					{
						scope: "global",
						tool: "runner.launch",
						pattern: "*",
						effect: "allow",
					},
				],
			};
			for (let i = 1; i <= 3; i++) {
				const domainWs = `/fixture/u-ws-${i}`;
				s.acquireWorkspaceLease(db, {
					runId: ctx.runId,
					workspace: domainWs,
					owner: ctx.owner,
					ttlMs: 120_000,
					nowMs: now,
				});
				s.admitDomain(
					db,
					{ ...ctx, workspace: domainWs },
					{
						domainId: `00000000-0000-4000-8000-00000000670${i}`,
						endpoint: `crun:///fixture/u-crun-${i}`,
						config: {
							inputRoot: `/fixture/u-in-${i}`,
							workspaceRoot: `/fixture/u-work-${i}`,
							workerSha256: "a".repeat(64),
						},
						deadlineMs: now + 60_000,
						authority: { kind: "root" },
						profileVersion: 2,
						backend: "crun",
						artifactDigest: `sha256:${"c".repeat(64)}`,
						cgroupLeaf: `u-leaf-${i}`,
					},
					allowLaunch,
				);
			}
			// Seed 3 deploy chains.
			for (let i = 1; i <= 3; i++) {
				const artDir = join(f.root, `u-art-${i}`);
				mkdirSync(artDir, { recursive: true });
				writeFileSync(join(artDir, "index.js"), `export const v=${i};\n`);
				s.proposeDeploy(db, ctx, {
					actionId: `00000000-0000-4000-8000-00000000680${i}`,
					environment: "staging",
					manifest: s.buildDeployManifest(artDir),
					targetStore: `store:u-${i}`,
					reason: "deploy",
					why: `unit totals ${i}`,
					actor: "agent:builder",
				});
			}

			const snap = buildDashboardSnapshot(db, { runId: "run-alpha", limit: 2 });
			expect(snap.selectedRun?.tasks.length).toBe(2);
			expect(snap.selectedRun?.outbox.length).toBe(2);
			expect(snap.selectedRun?.domains.length).toBe(2);
			expect(snap.selectedRun?.deployChains.length).toBe(2);
			expect(snap.selectedRun?.totals).toEqual({
				tasks: 3,
				outbox: 3,
				domains: 3,
				deployChains: 3,
			});
			expect(snap.selectedRun?.truncated).toEqual({
				tasks: true,
				outbox: true,
				domains: true,
				deployChains: true,
			});
			const html = renderDashboardHtml(snap);
			expect(html).toContain("Tasks (showing 2 of 3)");
			expect(html).toContain("Recent deploys (showing 2 of 3)");
			expect(html).toContain("Unresolved outbox:</strong> 3 (showing 2 of 3)");
			expect(html).toContain("Domains (showing 2 of 3)");
			expect(html).toContain("Leases");
			expect(html).toContain("Threads");
			expect(html).toContain("Pending approvals");
			expect(html).toContain("Interrupted actions");
			expect(html).toContain('scope="col"');
			expect(html).toContain('href="#main"');
			expect(html).toContain('id="main"');
			// Pager preserves active ?run= parameter across pagination.
			expect(html).toContain('href="/?run=run-alpha&amp;limit=2&amp;offset=2"');
		} finally {
			db.close();
		}
	} finally {
		f.cleanup();
	}
});

test("R-004/R-006: HTML renders outbox attempts, handles pre-v14 DBs, unclosed IPv6 Host, and query errors", async () => {
	const f = makeDbFixture();
	const db = s.openDb(f.dbPath);
	try {
		const now = Date.now();
		const ctx: s.WriteContext = {
			runId: "run-alpha",
			threadId: "main",
			workspace: "/fixture/run-alpha",
			owner: "supervisor",
			epoch: 1,
			nowMs: now,
		};
		const aid = "00000000-0000-4000-8000-000000006901";
		const iid = "00000000-0000-4000-8000-000000006902";
		const intAid = "00000000-0000-4000-8000-000000006903";
		db.transaction(() => {
			s.openAction(db, {
				runId: ctx.runId,
				threadId: ctx.threadId,
				actionId: intAid,
				action: "interrupted-op",
				actor: "agent:builder",
				tier: "standard",
				evidenceRef: "trace:int:1",
			});
			s.recordVerdict(db, {
				runId: ctx.runId,
				threadId: ctx.threadId,
				actionId: intAid,
				decision: "allowed",
				actor: "human:ops",
				evidenceRef: "approval:int:1",
			});
			s.recordFinish(db, {
				runId: ctx.runId,
				threadId: ctx.threadId,
				actionId: intAid,
				actor: "system:supervisor",
				outcome: "interrupted",
				evidenceRef: "trace:int:done",
			});
			s.openAction(db, {
				runId: ctx.runId,
				threadId: ctx.threadId,
				actionId: aid,
				action: "act",
				actor: "agent:builder",
				tier: "standard",
				evidenceRef: "trace:att:1",
			});
			s.recordVerdict(db, {
				runId: ctx.runId,
				threadId: ctx.threadId,
				actionId: aid,
				decision: "allowed",
				actor: "human:ops",
				evidenceRef: "approval:att:1",
			});
			s.enqueueOutbox(db, ctx, {
				intentId: iid,
				actionId: aid,
				kind: "fixture:noop",
				target: "fixture:noop:att",
				payload: JSON.stringify({ n: 1 }),
				replay: "reconcile",
			});
		}).immediate();
		const policy: s.RelayPolicy = {
			defaultEffect: "deny",
			rules: [
				{
					scope: "global",
					tool: "fixture:*",
					pattern: "fixture:*",
					effect: "allow",
				},
			],
			deadlineMs: now + 60_000,
			authority: { kind: "root" },
		};
		await s.relayBatch(db, ctx, policy, {
			synthetic: true,
			kind: "fixture:noop",
			target: "fixture:noop:att",
			replay: "reconcile",
			execute: async () => ({
				outcome: "unknown",
				evidenceRef: "trace:relay:att",
			}),
		});
		const snap = buildDashboardSnapshot(db, { runId: "run-alpha", limit: 5 });
		expect(snap.selectedRun?.outbox[0]?.latestAttempt?.state).toBe("unknown");
		const html = renderDashboardHtml(snap);
		expect(html).toContain("unknown (supervisor e1)");
		expect(html).toContain("interrupted-op");
		expect(html).toContain('scope="col"');
	} finally {
		db.close();
	}

	// Unclosed bracket Host header returns 403.
	const badBracket = handleDashboardRequest(
		{
			method: "GET",
			headers: new Headers({ host: "[::1" }),
			url: "http://127.0.0.1/healthz",
		} as Request,
		{ dbPath: f.dbPath },
	);
	expect(badBracket.status).toBe(403);

	// Unexpected SQLite error inside buildDashboardSnapshot returns 500 without leaking paths.
	const { Database } = await import("bun:sqlite");
	const brokenDb = join(f.root, "broken.db");
	const raw = new Database(brokenDb);
	raw.exec(
		"PRAGMA user_version = 14; CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL); INSERT INTO schema_migrations VALUES (14, '2026-01-01T00:00:00Z');",
	);
	raw.close();
	const errRes = handleDashboardRequest(
		new Request("http://127.0.0.1/api/snapshot", {
			headers: { host: "127.0.0.1" },
		}),
		{ dbPath: brokenDb },
	);
	expect([500, 503]).toContain(errRes.status);
	expect(await errRes.text()).not.toContain(f.root);
	f.cleanup();
});
