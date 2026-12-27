import type { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { deriveCurrentDeployHash } from "./deploy.ts";
import { getRunStatus } from "./runs.ts";
import {
	auditUnresolvedDomains,
	getKillStatus,
	listTasks,
	openExistingDb,
} from "./store.ts";

export interface DashboardRunSummary {
	runId: string;
	goal: string;
	scale: string;
	runbook: string;
	createdAt: string;
	killed: boolean;
}

export interface DashboardDeploySummary {
	actionId: string;
	environment: string;
	manifestSha256: string;
	reason: string;
	targetStore: string;
	latestGate: string | null;
	latestOutcome: string | null;
	createdAt: string;
}

export interface DashboardSnapshot {
	asOf: string;
	globalKill: ReturnType<typeof getKillStatus>;
	unresolvedDomains: ReturnType<typeof auditUnresolvedDomains>;
	deploy: {
		staging: string | null;
		prod: string | null;
	};
	runs: {
		items: DashboardRunSummary[];
		total: number;
		limit: number;
		offset: number;
		nextCursor: number | null;
	};
	selectedRun: {
		runId: string;
		goal: string | null;
		legacy: boolean;
		kills: ReturnType<typeof getKillStatus>;
		threads: ReturnType<typeof getRunStatus>["threads"];
		tasks: ReturnType<typeof listTasks>;
		leases: ReturnType<typeof getRunStatus>["leases"];
		budgets: ReturnType<typeof getRunStatus>["budgets"];
		pendingApprovals: ReturnType<typeof getRunStatus>["openActions"];
		interruptedActions: ReturnType<typeof getRunStatus>["interruptedActions"];
		outbox: ReturnType<typeof getRunStatus>["outbox"];
		domains: ReturnType<typeof getRunStatus>["domains"];
		deployChains: DashboardDeploySummary[];
	} | null;
}

export interface DashboardQueryOptions {
	runId?: string;
	limit?: number;
	cursor?: number;
}

export interface DashboardServerOptions {
	dbPath: string;
	hostname?: string;
	port?: number;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "[::1]"]);
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

const SECURITY_HEADERS: Record<string, string> = {
	"content-security-policy":
		"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
	"x-content-type-options": "nosniff",
	"cache-control": "no-store",
	"referrer-policy": "no-referrer",
};

function validateBounds(limit?: number, cursor?: number) {
	const lim = limit ?? DEFAULT_LIMIT;
	const off = cursor ?? 0;
	if (!Number.isSafeInteger(lim) || lim < 1 || lim > MAX_LIMIT)
		throw new Error(`Invalid limit; expected integer 1..${MAX_LIMIT}`);
	if (!Number.isSafeInteger(off) || off < 0)
		throw new Error("Invalid cursor; expected non-negative integer");
	return { limit: lim, offset: off };
}

function escapeHtml(value: unknown): string {
	return String(value ?? "")
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");
}

function readRecentDeployChains(
	db: Database,
	runId: string,
	limit: number,
): DashboardDeploySummary[] {
	const table = db
		.query<{ name: string }, []>(
			"SELECT name FROM sqlite_master WHERE type='table' AND name='deploy_chains'",
		)
		.get();
	if (!table) return [];
	return db
		.query<DashboardDeploySummary, [string, number]>(
			`SELECT
				c.action_id AS actionId,
				c.environment,
				c.manifest_sha256 AS manifestSha256,
				c.reason,
				c.target_store AS targetStore,
				(SELECT e.gate FROM deploy_gate_events e WHERE e.chain_action_id = c.action_id ORDER BY e.id DESC LIMIT 1) AS latestGate,
				(SELECT e.outcome FROM deploy_gate_events e WHERE e.chain_action_id = c.action_id ORDER BY e.id DESC LIMIT 1) AS latestOutcome,
				c.created_at AS createdAt
			 FROM deploy_chains c
			 WHERE c.run_id = ?
			 ORDER BY c.created_at DESC, c.action_id DESC
			 LIMIT ?`,
		)
		.all(runId, limit);
}

export function buildDashboardSnapshot(
	db: Database,
	options: DashboardQueryOptions = {},
): DashboardSnapshot {
	const { limit, offset } = validateBounds(options.limit, options.cursor);
	const asOf = new Date().toISOString();
	return db.transaction(() => {
		const globalKill = getKillStatus(db);
		const unresolvedDomains = auditUnresolvedDomains(db);
		const hasDeploy = db
			.query<{ name: string }, []>(
				"SELECT name FROM sqlite_master WHERE type='table' AND name='deploy_chains'",
			)
			.get();
		const deploy = {
			staging: hasDeploy ? deriveCurrentDeployHash(db, "staging") : null,
			prod: hasDeploy ? deriveCurrentDeployHash(db, "prod") : null,
		};
		const totalRow = db
			.query<{ total: number }, []>("SELECT count(*) AS total FROM runs")
			.get();
		const total = totalRow?.total ?? 0;
		const rows = db
			.query<Omit<DashboardRunSummary, "killed">, [number, number]>(
				"SELECT run_id AS runId, goal, scale, runbook, created_at AS createdAt FROM runs ORDER BY created_at DESC, run_id ASC LIMIT ? OFFSET ?",
			)
			.all(limit, offset);
		const items: DashboardRunSummary[] = rows.map((row) => ({
			...row,
			killed: getKillStatus(db, row.runId).blocked,
		}));
		const nextCursor =
			offset + items.length < total ? offset + items.length : null;

		let selectedRun: DashboardSnapshot["selectedRun"] = null;
		if (options.runId) {
			const status = getRunStatus(db, options.runId);
			const tasks = listTasks(db, options.runId).slice(0, limit);
			const pendingApprovals = status.openActions.filter(
				(action) =>
					action.decision === "pending" || action.decision === "escalated",
			);
			selectedRun = {
				runId: status.runId,
				goal: status.run?.goal ?? null,
				legacy: status.legacy,
				kills: status.kills,
				threads: status.threads,
				tasks,
				leases: status.leases,
				budgets: status.budgets,
				pendingApprovals,
				interruptedActions: status.interruptedActions,
				outbox: status.outbox.slice(0, limit),
				domains: status.domains.slice(0, limit),
				deployChains: readRecentDeployChains(db, options.runId, limit),
			};
		}

		return {
			asOf,
			globalKill,
			unresolvedDomains,
			deploy,
			runs: { items, total, limit, offset, nextCursor },
			selectedRun,
		};
	})();
}

export function renderDashboardHtml(snapshot: DashboardSnapshot): string {
	const runRows = snapshot.runs.items
		.map(
			(r) =>
				`<tr><td><a href="/?run=${encodeURIComponent(r.runId)}&amp;limit=${snapshot.runs.limit}&amp;offset=${snapshot.runs.offset}">${escapeHtml(r.runId)}</a></td><td>${escapeHtml(r.goal)}</td><td>${escapeHtml(r.scale)}</td><td>${r.killed ? "KILLED" : "clear"}</td><td>${escapeHtml(r.createdAt)}</td></tr>`,
		)
		.join("");
	const prevOffset = Math.max(0, snapshot.runs.offset - snapshot.runs.limit);
	const pager = [
		snapshot.runs.offset > 0
			? `<a href="/?limit=${snapshot.runs.limit}&amp;offset=${prevOffset}">Previous</a>`
			: "",
		snapshot.runs.nextCursor !== null
			? `<a href="/?limit=${snapshot.runs.limit}&amp;offset=${snapshot.runs.nextCursor}">Next</a>`
			: "",
	]
		.filter(Boolean)
		.join(" | ");

	const sel = snapshot.selectedRun;
	const detailSection = sel
		? `<section aria-label="Selected run">
<h2>Run: ${escapeHtml(sel.runId)}</h2>
<p><strong>Goal:</strong> ${escapeHtml(sel.goal ?? "(legacy)")} | <strong>Kill:</strong> ${sel.kills.blocked ? "BLOCKED" : "clear"} | <strong>Pending approvals:</strong> ${sel.pendingApprovals.length} | <strong>Unresolved outbox:</strong> ${sel.outbox.length}</p>
<table><caption>Budgets</caption><thead><tr><th>Kind</th><th>Used</th><th>Limit</th><th>Mode</th></tr></thead><tbody>${
				sel.budgets.length
					? sel.budgets
							.map(
								(b) =>
									`<tr><td>${escapeHtml(b.kind)}</td><td>${b.used}</td><td>${b.limit ?? "unbounded"}</td><td>${escapeHtml(b.mode)}</td></tr>`,
							)
							.join("")
					: '<tr><td colspan="4">No budgets configured</td></tr>'
			}</tbody></table>
<table><caption>Tasks</caption><thead><tr><th>Task</th><th>Role</th><th>Status</th></tr></thead><tbody>${
				sel.tasks.length
					? sel.tasks
							.map(
								(t) =>
									`<tr><td>${escapeHtml(t.taskId)}</td><td>${escapeHtml(t.role)}</td><td>${escapeHtml(t.state)}</td></tr>`,
							)
							.join("")
					: '<tr><td colspan="3">No tasks</td></tr>'
			}</tbody></table>
<table><caption>Recent deploys</caption><thead><tr><th>Action</th><th>Env</th><th>Manifest</th><th>Gate</th></tr></thead><tbody>${
				sel.deployChains.length
					? sel.deployChains
							.map(
								(d) =>
									`<tr><td>${escapeHtml(d.actionId)}</td><td>${escapeHtml(d.environment)}</td><td>${escapeHtml(d.manifestSha256.slice(0, 12))}</td><td>${escapeHtml(d.latestGate ?? "-")} (${escapeHtml(d.latestOutcome ?? "-")})</td></tr>`,
							)
							.join("")
					: '<tr><td colspan="4">No deploy chains</td></tr>'
			}</tbody></table>
</section>`
		: "";

	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Loom — Read-Only Operator Dashboard</title>
<style>
:root{color-scheme:light dark;font-family:system-ui,sans-serif;line-height:1.45}
body{max-width:68rem;margin:0 auto;padding:1rem 1.25rem}
header,section{margin-bottom:1.25rem}
table{width:100%;border-collapse:collapse;margin:.5rem 0 1rem}
caption{text-align:left;font-weight:600;margin-bottom:.25rem}
th,td{border:1px solid #7774;padding:.4rem .55rem;text-align:left;vertical-align:top}
a:focus-visible{outline:2px solid currentColor;outline-offset:2px}
.badge{font-size:.875rem;font-weight:600}
</style>
</head>
<body>
<header>
<h1>Loom Operator Status</h1>
<p class="badge">read-only (no write authority) — data as of ${escapeHtml(snapshot.asOf)}</p>
<nav aria-label="Primary"><a href="/">Runs</a> | <a href="/api/snapshot">JSON snapshot</a> | <a href="/healthz">Health</a></nav>
</header>
<main>
<section aria-label="Global status">
<p><strong>Global kill:</strong> ${snapshot.globalKill.blocked ? "BLOCKED" : "clear"} | <strong>Unresolved domains:</strong> ${snapshot.unresolvedDomains.domains.length} | <strong>Staging deploy:</strong> ${escapeHtml(snapshot.deploy.staging?.slice(0, 12) ?? "none")} | <strong>Prod deploy:</strong> ${escapeHtml(snapshot.deploy.prod?.slice(0, 12) ?? "none")}</p>
</section>
<section aria-label="Runs">
<table><caption>Runs (${snapshot.runs.total} total)</caption><thead><tr><th>Run ID</th><th>Goal</th><th>Scale</th><th>Kill</th><th>Created</th></tr></thead><tbody>${
		runRows || '<tr><td colspan="5">No runs recorded</td></tr>'
	}</tbody></table>
<nav aria-label="Pagination">${pager || "Page 1"}</nav>
</section>
${detailSection}
</main>
</body>
</html>`;
}

function parseIntParam(raw: string | null): number | undefined {
	if (raw === null) return undefined;
	if (!/^\d+$/.test(raw)) throw new Error("Invalid numeric query parameter");
	return Number(raw);
}

export function createDashboardServer(options: DashboardServerOptions) {
	const hostname = options.hostname ?? "127.0.0.1";
	if (!LOOPBACK_HOSTS.has(hostname))
		throw new Error("Dashboard must bind to a loopback address only");
	const port = options.port ?? 0;

	const reply = (
		body: string | null,
		status: number,
		contentType: string,
		isHead = false,
	) =>
		new Response(isHead ? null : body, {
			status,
			headers: { ...SECURITY_HEADERS, "content-type": contentType },
		});

	return Bun.serve({
		hostname,
		port,
		fetch(req) {
			const isHead = req.method === "HEAD";
			if (req.method !== "GET" && !isHead)
				return reply(
					JSON.stringify({ ok: false, error: "Method not allowed; read-only" }),
					405,
					"application/json; charset=utf-8",
					isHead,
				);
			const url = new URL(req.url);
			if (url.pathname === "/healthz")
				return reply(
					JSON.stringify({
						ok: true,
						readOnly: true,
						asOf: new Date().toISOString(),
					}),
					200,
					"application/json; charset=utf-8",
					isHead,
				);
			if (url.pathname !== "/" && url.pathname !== "/api/snapshot")
				return reply(
					JSON.stringify({ ok: false, error: "Not found" }),
					404,
					"application/json; charset=utf-8",
					isHead,
				);
			if (!existsSync(options.dbPath))
				return reply(
					JSON.stringify({ ok: false, error: "Database unavailable" }),
					503,
					"application/json; charset=utf-8",
					isHead,
				);
			let limit: number | undefined;
			let cursor: number | undefined;
			try {
				limit = parseIntParam(url.searchParams.get("limit"));
				cursor = parseIntParam(
					url.searchParams.get("cursor") ?? url.searchParams.get("offset"),
				);
			} catch {
				return reply(
					JSON.stringify({ ok: false, error: "Invalid query parameters" }),
					400,
					"application/json; charset=utf-8",
					isHead,
				);
			}
			const runId = url.searchParams.get("run") ?? undefined;
			let db: Database;
			try {
				db = openExistingDb(options.dbPath, true);
			} catch {
				return reply(
					JSON.stringify({ ok: false, error: "Database unavailable" }),
					503,
					"application/json; charset=utf-8",
					isHead,
				);
			}
			try {
				const snapshot = buildDashboardSnapshot(db, {
					...(runId ? { runId } : {}),
					...(limit !== undefined ? { limit } : {}),
					...(cursor !== undefined ? { cursor } : {}),
				});
				if (url.pathname === "/api/snapshot")
					return reply(
						JSON.stringify(snapshot),
						200,
						"application/json; charset=utf-8",
						isHead,
					);
				return reply(
					renderDashboardHtml(snapshot),
					200,
					"text/html; charset=utf-8",
					isHead,
				);
			} catch (err) {
				const msg = err instanceof Error ? err.message : "";
				if (msg === "No such run; init first")
					return reply(
						JSON.stringify({ ok: false, error: "Run not found" }),
						404,
						"application/json; charset=utf-8",
						isHead,
					);
				if (/^Invalid (limit|cursor)/.test(msg))
					return reply(
						JSON.stringify({ ok: false, error: msg }),
						400,
						"application/json; charset=utf-8",
						isHead,
					);
				return reply(
					JSON.stringify({ ok: false, error: "Read-only query failed" }),
					500,
					"application/json; charset=utf-8",
					isHead,
				);
			} finally {
				db.close();
			}
		},
	});
}
