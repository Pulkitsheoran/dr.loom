import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { deriveCurrentDeployHash } from "./deploy.ts";
import { getRunStatus } from "./runs.ts";
import type {
	DomainRecord,
	Lease,
	OutboxAttempt,
	OutboxRecord,
} from "./store.ts";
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
	legacy: boolean;
}

export interface DashboardLeaseSummary {
	runId: string | null;
	workspaceRef: string;
	owner: string;
	epoch: number;
	acquiredAt: string;
	expiresAt: number;
	expired: boolean;
}

export interface DashboardOutboxSummary {
	id: number;
	intentId: string;
	actionId: string;
	runId: string;
	threadId: string;
	kind: string;
	target: string;
	payloadHash: string;
	replay: OutboxRecord["replay"];
	state: OutboxRecord["state"];
	createdAt: string;
	attemptCount: number;
	latestAttempt: {
		attemptId: string;
		owner: string;
		epoch: number;
		state: OutboxAttempt["state"];
		evidenceRef: string;
	} | null;
}

export interface DashboardDomainSummary {
	domainId: string;
	runId: string;
	threadId: string;
	owner: string;
	epoch: number;
	profileVersion: number;
	backend: string | null;
	artifactDigest: string | null;
	containerId: string | null;
	unresolved: boolean;
	deadlineMs: number;
	createdAt: string;
	lastKind: string | null;
	reconciled: boolean;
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
		leases: DashboardLeaseSummary[];
		budgets: ReturnType<typeof getRunStatus>["budgets"];
		pendingApprovals: ReturnType<typeof getRunStatus>["openActions"];
		interruptedActions: ReturnType<typeof getRunStatus>["interruptedActions"];
		outbox: DashboardOutboxSummary[];
		domains: DashboardDomainSummary[];
		deployChains: DashboardDeploySummary[];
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

function hashWorkspaceRef(workspace: string): string {
	const digest = createHash("sha256").update(workspace).digest("hex");
	return `ws:${digest.slice(0, 12)}`;
}

function projectLease(lease: Lease, nowMs: number): DashboardLeaseSummary {
	return {
		runId: lease.runId,
		workspaceRef: hashWorkspaceRef(lease.workspace),
		owner: lease.owner,
		epoch: lease.epoch,
		acquiredAt: lease.acquiredAt,
		expiresAt: lease.expiresAt,
		expired: lease.expiresAt <= nowMs,
	};
}

function projectOutbox(record: OutboxRecord): DashboardOutboxSummary {
	const last = record.attempts.at(-1) ?? null;
	return {
		id: record.id,
		intentId: record.intentId,
		actionId: record.actionId,
		runId: record.runId,
		threadId: record.threadId,
		kind: record.kind,
		target: record.target,
		payloadHash: record.payloadHash,
		replay: record.replay,
		state: record.state,
		createdAt: record.createdAt,
		attemptCount: record.attempts.length,
		latestAttempt: last
			? {
					attemptId: last.attemptId,
					owner: last.owner,
					epoch: last.epoch,
					state: last.state,
					evidenceRef: last.evidenceRef,
				}
			: null,
	};
}

function projectDomain(domain: DomainRecord): DashboardDomainSummary {
	return {
		domainId: domain.domainId,
		runId: domain.runId,
		threadId: domain.threadId,
		owner: domain.owner,
		epoch: domain.epoch,
		profileVersion: domain.profileVersion,
		backend: domain.backend,
		artifactDigest: domain.artifactDigest,
		containerId: domain.containerId,
		unresolved: domain.unresolved,
		deadlineMs: domain.deadlineMs,
		createdAt: domain.createdAt,
		lastKind: domain.events.at(-1)?.kind ?? null,
		reconciled: domain.reconciliation !== null,
	};
}

function readRecentDeployChains(
	db: Database,
	runId: string,
	limit: number,
): { items: DashboardDeploySummary[]; total: number } {
	const totalRow = db
		.query<{ total: number }, [string]>(
			"SELECT count(*) AS total FROM deploy_chains WHERE run_id = ?",
		)
		.get(runId);
	const items = db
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
	return { items, total: totalRow?.total ?? 0 };
}

const ALL_RUNS_CTE = `WITH all_runs AS (
	SELECT run_id AS runId, goal, scale, runbook, created_at AS createdAt, 0 AS legacy
	FROM runs
	UNION ALL
	SELECT d.run_id AS runId, '(legacy)' AS goal, 'legacy' AS scale, 'legacy' AS runbook, d.created_at AS createdAt, 1 AS legacy
	FROM (
		SELECT run_id, MIN(created_at) AS created_at
		FROM (
			SELECT run_id, created_at FROM transitions
			UNION ALL
			SELECT run_id, created_at FROM audit
			UNION ALL
			SELECT run_id, created_at FROM outbox
			UNION ALL
			SELECT run_id, created_at FROM domains
			UNION ALL
			SELECT substr(scope, 5) AS run_id, engaged_at AS created_at FROM kills WHERE scope LIKE 'run:%'
		)
		WHERE length(trim(run_id)) > 0
			AND run_id NOT IN (SELECT run_id FROM runs)
		GROUP BY run_id
	) d
)`;

export function buildDashboardSnapshot(
	db: Database,
	options: DashboardQueryOptions = {},
): DashboardSnapshot {
	const { limit, offset } = validateBounds(options.limit, options.cursor);
	const nowMs = Date.now();
	const asOf = new Date(nowMs).toISOString();
	return db.transaction(() => {
		const globalKill = getKillStatus(db);
		const unresolvedDomains = auditUnresolvedDomains(db);
		const hasDeploy =
			db
				.query<{ name: string }, []>(
					"SELECT name FROM sqlite_master WHERE type='table' AND name='deploy_chains'",
				)
				.get() !== null;
		const deploy = {
			staging: hasDeploy ? deriveCurrentDeployHash(db, "staging") : null,
			prod: hasDeploy ? deriveCurrentDeployHash(db, "prod") : null,
		};
		const totalRow = db
			.query<{ total: number }, []>(
				`${ALL_RUNS_CTE} SELECT count(*) AS total FROM all_runs`,
			)
			.get();
		const total = totalRow?.total ?? 0;
		const rows = db
			.query<
				{
					runId: string;
					goal: string;
					scale: string;
					runbook: string;
					createdAt: string;
					legacy: number;
				},
				[number, number]
			>(
				`${ALL_RUNS_CTE} SELECT runId, goal, scale, runbook, createdAt, legacy FROM all_runs ORDER BY createdAt DESC, runId ASC LIMIT ? OFFSET ?`,
			)
			.all(limit, offset);
		const killScopes = new Set(
			db
				.query<{ scope: string }, []>("SELECT scope FROM kills")
				.all()
				.map((r) => r.scope),
		);
		const items: DashboardRunSummary[] = rows.map((row) => ({
			runId: row.runId,
			goal: row.goal,
			scale: row.scale,
			runbook: row.runbook,
			createdAt: row.createdAt,
			killed: globalKill.blocked || killScopes.has(`run:${row.runId}`),
			legacy: row.legacy === 1,
		}));
		const nextCursor =
			offset + items.length < total ? offset + items.length : null;

		let selectedRun: DashboardSnapshot["selectedRun"] = null;
		if (options.runId !== undefined) {
			const status = getRunStatus(db, options.runId);
			const allTasks = listTasks(db, options.runId);
			const tasks = allTasks.slice(0, limit);
			const pendingApprovals = status.openActions.filter(
				(action) =>
					action.decision === "pending" || action.decision === "escalated",
			);
			const outbox = status.outbox.slice(0, limit).map(projectOutbox);
			const domains = status.domains.slice(0, limit).map(projectDomain);
			const deployResult = hasDeploy
				? readRecentDeployChains(db, options.runId, limit)
				: { items: [], total: 0 };
			const totals = {
				tasks: allTasks.length,
				outbox: status.outbox.length,
				domains: status.domains.length,
				deployChains: deployResult.total,
			};
			selectedRun = {
				runId: status.runId,
				goal: status.run?.goal ?? null,
				legacy: status.legacy,
				kills: status.kills,
				threads: status.threads,
				tasks,
				leases: status.leases.map((lease) => projectLease(lease, nowMs)),
				budgets: status.budgets,
				pendingApprovals,
				interruptedActions: status.interruptedActions,
				outbox,
				domains,
				deployChains: deployResult.items,
				totals,
				truncated: {
					tasks: totals.tasks > tasks.length,
					outbox: totals.outbox > outbox.length,
					domains: totals.domains > domains.length,
					deployChains: totals.deployChains > deployResult.items.length,
				},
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

function formatTruncatedSuffix(
	shown: number,
	total: number,
	truncated: boolean,
): string {
	return truncated ? ` (showing ${shown} of ${total})` : "";
}

function renderTable(
	caption: string,
	headers: string[],
	rows: string[][],
	emptyText: string,
): string {
	const head = headers
		.map((h) => `<th scope="col">${escapeHtml(h)}</th>`)
		.join("");
	const body = rows.length
		? rows
				.map(
					(cells) => `<tr>${cells.map((c) => `<td>${c}</td>`).join("")}</tr>`,
				)
				.join("")
		: `<tr><td colspan="${headers.length}">${escapeHtml(emptyText)}</td></tr>`;
	return `<table><caption>${escapeHtml(caption)}</caption><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

export function renderDashboardHtml(snapshot: DashboardSnapshot): string {
	const sel = snapshot.selectedRun;
	const runQuery = sel ? `run=${encodeURIComponent(sel.runId)}&amp;` : "";
	const runRows = snapshot.runs.items.map((r) => [
		`<a href="/?run=${encodeURIComponent(r.runId)}&amp;limit=${snapshot.runs.limit}&amp;offset=${snapshot.runs.offset}">${escapeHtml(r.runId)}</a>${r.legacy ? " (legacy)" : ""}`,
		escapeHtml(r.goal),
		escapeHtml(r.scale),
		r.killed ? "KILLED" : "clear",
		escapeHtml(r.createdAt),
	]);
	const prevOffset = Math.max(0, snapshot.runs.offset - snapshot.runs.limit);
	const pager = [
		snapshot.runs.offset > 0
			? `<a href="/?${runQuery}limit=${snapshot.runs.limit}&amp;offset=${prevOffset}">Previous</a>`
			: "",
		snapshot.runs.nextCursor !== null
			? `<a href="/?${runQuery}limit=${snapshot.runs.limit}&amp;offset=${snapshot.runs.nextCursor}">Next</a>`
			: "",
	]
		.filter(Boolean)
		.join(" | ");

	const outboxLabel = sel
		? `${sel.totals.outbox}${formatTruncatedSuffix(sel.outbox.length, sel.totals.outbox, sel.truncated.outbox)}`
		: "";
	const detailSection = sel
		? `<section aria-label="Selected run">
<h2>Run: ${escapeHtml(sel.runId)}</h2>
<p><strong>Goal:</strong> ${escapeHtml(sel.goal ?? "(legacy)")} | <strong>Kill:</strong> ${sel.kills.blocked ? "BLOCKED" : "clear"} | <strong>Pending approvals:</strong> ${sel.pendingApprovals.length} | <strong>Interrupted actions:</strong> ${sel.interruptedActions.length} | <strong>Unresolved outbox:</strong> ${outboxLabel}</p>
${renderTable(
	"Leases",
	["Workspace ref", "Owner", "Epoch", "Expires", "State"],
	sel.leases.map((l) => [
		escapeHtml(l.workspaceRef),
		escapeHtml(l.owner),
		String(l.epoch),
		escapeHtml(new Date(l.expiresAt).toISOString()),
		l.expired ? "expired" : "active",
	]),
	"No leases held",
)}
${renderTable(
	"Threads",
	["Thread", "Latest phase", "Status", "Last committed", "Resume point"],
	sel.threads.map((t) => [
		escapeHtml(t.threadId),
		escapeHtml(t.latest?.phase ?? "-"),
		escapeHtml(t.latest?.status ?? "-"),
		escapeHtml(t.lastCommitted?.phase ?? "-"),
		escapeHtml(t.latest?.resumePoint ?? "-"),
	]),
	"No transitions",
)}
${renderTable(
	"Pending approvals",
	["Action ID", "Thread", "Action", "Tier", "Decision", "Actor"],
	sel.pendingApprovals.map((a) => [
		escapeHtml(a.actionId),
		escapeHtml(a.threadId),
		escapeHtml(a.action),
		escapeHtml(a.tier ?? "-"),
		escapeHtml(a.decision),
		escapeHtml(a.actor ?? "-"),
	]),
	"No pending approvals",
)}
${renderTable(
	"Interrupted actions",
	["Action ID", "Thread", "Action", "Outcome", "Actor"],
	sel.interruptedActions.map((a) => [
		escapeHtml(a.actionId),
		escapeHtml(a.threadId),
		escapeHtml(a.action),
		escapeHtml(a.outcome),
		escapeHtml(a.actor ?? "-"),
	]),
	"No interrupted actions",
)}
${renderTable(
	`Unresolved outbox${formatTruncatedSuffix(sel.outbox.length, sel.totals.outbox, sel.truncated.outbox)}`,
	["Intent ID", "Kind", "Target", "State", "Attempts", "Latest attempt"],
	sel.outbox.map((o) => [
		escapeHtml(o.intentId),
		escapeHtml(o.kind),
		escapeHtml(o.target),
		escapeHtml(o.state),
		String(o.attemptCount),
		o.latestAttempt
			? `${escapeHtml(o.latestAttempt.state)} (${escapeHtml(o.latestAttempt.owner)} e${o.latestAttempt.epoch})`
			: "-",
	]),
	"No unresolved outbox intents",
)}
${renderTable(
	`Domains${formatTruncatedSuffix(sel.domains.length, sel.totals.domains, sel.truncated.domains)}`,
	["Domain ID", "Thread", "Backend", "Last event", "State"],
	sel.domains.map((d) => [
		escapeHtml(d.domainId),
		escapeHtml(d.threadId),
		escapeHtml(d.backend ?? "-"),
		escapeHtml(d.lastKind ?? "-"),
		d.unresolved ? "unresolved" : d.reconciled ? "reconciled" : "settled",
	]),
	"No domains",
)}
${renderTable(
	"Budgets",
	["Kind", "Used", "Limit", "Mode"],
	sel.budgets.map((b) => [
		escapeHtml(b.kind),
		String(b.used),
		b.limit === null ? "unbounded" : String(b.limit),
		escapeHtml(b.mode),
	]),
	"No budgets configured",
)}
${renderTable(
	`Tasks${formatTruncatedSuffix(sel.tasks.length, sel.totals.tasks, sel.truncated.tasks)}`,
	["Task", "Role", "Status"],
	sel.tasks.map((t) => [
		escapeHtml(t.taskId),
		escapeHtml(t.role),
		escapeHtml(t.state),
	]),
	"No tasks",
)}
${renderTable(
	`Recent deploys${formatTruncatedSuffix(sel.deployChains.length, sel.totals.deployChains, sel.truncated.deployChains)}`,
	["Action", "Env", "Manifest", "Gate"],
	sel.deployChains.map((d) => [
		escapeHtml(d.actionId),
		escapeHtml(d.environment),
		escapeHtml(d.manifestSha256.slice(0, 12)),
		`${escapeHtml(d.latestGate ?? "-")} (${escapeHtml(d.latestOutcome ?? "-")})`,
	]),
	"No deploy chains",
)}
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
.skip{position:absolute;left:-9999px}.skip:focus{position:static;display:inline-block;margin-bottom:.5rem}
.badge{font-size:.875rem;font-weight:600}
</style>
</head>
<body>
<a class="skip" href="#main">Skip to main content</a>
<header>
<h1>Loom Operator Status</h1>
<p class="badge">read-only (no write authority) — data as of ${escapeHtml(snapshot.asOf)}</p>
<nav aria-label="Primary"><a href="/">Runs</a> | <a href="/api/snapshot">JSON snapshot</a> | <a href="/healthz">Health</a></nav>
</header>
<main id="main">
<section aria-label="Global status">
<p><strong>Global kill:</strong> ${snapshot.globalKill.blocked ? "BLOCKED" : "clear"} | <strong>Unresolved domains:</strong> ${snapshot.unresolvedDomains.domains.length} | <strong>Staging deploy:</strong> ${escapeHtml(snapshot.deploy.staging?.slice(0, 12) ?? "none")} | <strong>Prod deploy:</strong> ${escapeHtml(snapshot.deploy.prod?.slice(0, 12) ?? "none")}</p>
</section>
<section aria-label="Runs">
${renderTable(
	`Runs (${snapshot.runs.total} total)`,
	["Run ID", "Goal", "Scale", "Kill", "Created"],
	runRows,
	"No runs recorded",
)}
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

function isValidPort(raw: string): boolean {
	if (!/^[1-9]\d{0,4}$/.test(raw)) return false;
	const n = Number(raw);
	return n >= 1 && n <= 65_535;
}

function parseLoopbackHostHeader(raw: string | null): string | null {
	if (!raw || raw !== raw.trim() || /[\u0000-\u0020\u007f@/?#\\]/.test(raw))
		return null;
	if (raw === "::1") return "::1";
	if (raw.startsWith("[")) {
		const close = raw.indexOf("]");
		if (close === -1) return null;
		const hostPart = raw.slice(0, close + 1);
		const rest = raw.slice(close + 1);
		if (rest && (!rest.startsWith(":") || !isValidPort(rest.slice(1))))
			return null;
		return LOOPBACK_HOSTS.has(hostPart) ? hostPart : null;
	}
	const colon = raw.indexOf(":");
	if (colon !== -1) {
		if (raw.indexOf(":", colon + 1) !== -1) return null;
		const hostPart = raw.slice(0, colon);
		if (!isValidPort(raw.slice(colon + 1))) return null;
		return LOOPBACK_HOSTS.has(hostPart) ? hostPart : null;
	}
	return LOOPBACK_HOSTS.has(raw) ? raw : null;
}

function reply(
	body: string | null,
	status: number,
	contentType: string,
	isHead = false,
	extraHeaders?: Record<string, string>,
): Response {
	return new Response(isHead ? null : body, {
		status,
		headers: {
			...SECURITY_HEADERS,
			...extraHeaders,
			"content-type": contentType,
		},
	});
}

export function handleDashboardRequest(
	req: Request,
	options: Pick<DashboardServerOptions, "dbPath">,
): Response {
	const isHead = req.method === "HEAD";
	if (!parseLoopbackHostHeader(req.headers.get("host")))
		return reply(
			JSON.stringify({ ok: false, error: "Forbidden host" }),
			403,
			"application/json; charset=utf-8",
			isHead,
		);
	if (req.method !== "GET" && !isHead)
		return reply(
			JSON.stringify({ ok: false, error: "Method not allowed; read-only" }),
			405,
			"application/json; charset=utf-8",
			isHead,
			{ allow: "GET, HEAD" },
		);
	let url: URL;
	try {
		url = new URL(req.url);
	} catch {
		return reply(
			JSON.stringify({ ok: false, error: "Invalid request URL" }),
			400,
			"application/json; charset=utf-8",
			isHead,
		);
	}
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
	const hasRunParam = url.searchParams.has("run");
	const rawRun = url.searchParams.get("run");
	if (hasRunParam && (!rawRun || !rawRun.trim()))
		return reply(
			JSON.stringify({ ok: false, error: "Invalid run ID" }),
			400,
			"application/json; charset=utf-8",
			isHead,
		);
	const runId = hasRunParam ? (rawRun ?? undefined) : undefined;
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
			...(runId !== undefined ? { runId } : {}),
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
		if (/^Invalid (limit|cursor|run ID|run input|scope key)/.test(msg))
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
}

export function createDashboardServer(options: DashboardServerOptions) {
	const hostname = options.hostname ?? "127.0.0.1";
	if (!LOOPBACK_HOSTS.has(hostname))
		throw new Error("Dashboard must bind to a loopback address only");
	const port = options.port ?? 0;

	return Bun.serve({
		hostname,
		port,
		fetch(req) {
			return handleDashboardRequest(req, options);
		},
	});
}
