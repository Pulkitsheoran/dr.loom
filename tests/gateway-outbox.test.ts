import { expect, test } from "bun:test";
import { join } from "node:path";
import { finishGatewayActionIfPending } from "../src/gateway.ts";
import * as s from "../src/index.ts";
import { frameworkFixture } from "./fixtures/framework.ts";
import { relayPolicy } from "./fixtures/relay-policy.ts";

type Db = ReturnType<typeof s.openDb>;
const T0 = 1_700_000_000_000;
let seq = 600;
const uid = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

function setup(path?: string) {
	const db = s.openDb(path);
	s.initSchema(db);
	const ctx = {
		runId: "r1",
		threadId: "main",
		workspace: "ws-r1",
		owner: "worker",
		epoch: 1,
		nowMs: T0,
	};
	expect(
		s.acquireWorkspaceLease(db, {
			runId: "r1",
			workspace: ctx.workspace,
			owner: "worker",
			ttlMs: 600_000,
			nowMs: T0,
		}),
	).toEqual({ ok: true, epoch: 1 });
	s.initRun(
		db,
		{
			runId: "r1",
			runbook: "gateway-outbox",
			goal: "gateway outbox tests",
			scale: "small",
			frameworkCommit: "a".repeat(40),
			frameworkVersion: "2.1.0",
			frameworkLockSha256: "b".repeat(64),
		},
		ctx,
	);
	s.setBudgetLimit(db, { runId: "r1", kind: "cost-tokens", limit: 1000 });
	const actionId = uid();
	s.openAction(db, {
		runId: "r1",
		threadId: "main",
		actionId,
		action: "fixture:gateway",
		actor: "agent:fixture",
		tier: "standard",
	});
	s.recordVerdict(db, {
		runId: "r1",
		threadId: "main",
		actionId,
		actor: "human:operator",
		decision: "allowed",
		evidenceRef: "approval:gateway-outbox",
	});
	return { db, ctx, actionId };
}

const allowlist = [
	{
		operationId: "fixture.echo",
		host: "provider.invalid",
		pathTemplate: "/v1/echo",
		method: "POST",
	},
];

function enqueue(
	db: Db,
	ctx: s.WriteContext,
	actionId: string,
	callId: string,
	body: string,
) {
	const intent: s.OutboxIntent = {
		intentId: uid(),
		actionId,
		kind: "fixture:gateway-call",
		target: "fixture:gateway:fixture.echo",
		payload: s.gatewayIntentPayload({
			callId,
			operationId: "fixture.echo",
			body,
			estimateTokens: 50,
		}),
		replay: "reconcile",
	};
	db.transaction(() => s.enqueueOutbox(db, ctx, intent)).immediate();
	return intent;
}

test("outbox gateway intent applies once and settles actual usage", async () => {
	const { db, ctx, actionId } = setup();
	try {
		const intent = enqueue(db, ctx, actionId, "call-1", '{"hello":"world"}');
		let calls = 0;
		const adapter = s.gatewayOutboxAdapter({
			db,
			ctx,
			operationId: "fixture.echo",
			allowlist,
			allowanceExpiresAt: T0 + 3_600_000,
			transport: async () => {
				calls++;
				return { status: 200, body: "ok", usageTokens: 40 };
			},
		});
		await s.relayBatch(db, ctx, relayPolicy(db), adapter);
		expect(s.getOutbox(db, intent.intentId)?.state).toBe("applied");
		expect(calls).toBe(1);
		expect(s.getBudget(db, "r1", "cost-tokens")?.used).toBe(40);
	} finally {
		db.close();
	}
});

test("lost ack after gateway success reconciles from call log without redispatch or double settle", async () => {
	const fixture = frameworkFixture();
	try {
		const path = join(fixture.dir, "gw.sqlite");
		const { db, ctx, actionId } = setup(path);
		const intent = enqueue(db, ctx, actionId, "call-2", '{"hello":"world"}');
		let calls = 0;
		const callLog = new Map<string, s.GatewayCallResult>();
		const transport: s.GatewayTransport = async () => {
			calls++;
			return { status: 200, body: "ok", usageTokens: 40 };
		};
		const base = s.gatewayOutboxAdapter({
			db,
			ctx,
			operationId: "fixture.echo",
			allowlist,
			allowanceExpiresAt: T0 + 3_600_000,
			callLog,
			transport,
		});
		const crashing: s.SyntheticOutboxAdapter = {
			...base,
			execute: async (row, attemptId) => {
				await base.execute(row, attemptId);
				throw new Error("lost ack after gateway success");
			},
		};
		await s.relayBatch(db, ctx, relayPolicy(db), crashing);
		expect(s.getOutbox(db, intent.intentId)?.state).toBe("unknown");
		expect(calls).toBe(1);
		expect(s.getBudget(db, "r1", "cost-tokens")?.used).toBe(40);
		db.close();
		const db2 = s.openExistingDb(path);
		try {
			// Relay refuses unknown intents before dispatch; reconcile first
			// from the gateway call log (host-side verified outcome).
			const row = s.getOutbox(db2, intent.intentId);
			expect(row?.state).toBe("unknown");
			const attemptId = row?.attempts[0]?.attemptId;
			if (!attemptId) throw new Error("missing attempt");
			expect(callLog.get("call-2")?.usageTokens).toBe(40);
			const reconciled = s.reconcileOutbox(db2, {
				intentId: intent.intentId,
				attemptId,
				actor: "human:operator",
				outcome: "applied",
				evidenceRef: "trace:gateway-call:call-2",
			});
			expect(reconciled.state).toBe("applied");
			expect(calls).toBe(1);
			expect(s.getBudget(db2, "r1", "cost-tokens")?.used).toBe(40);
		} finally {
			db2.close();
		}
	} finally {
		fixture.close();
	}
});

test("payload hash mismatch never reaches transport", async () => {
	const { db, ctx, actionId } = setup();
	try {
		const intent: s.OutboxIntent = {
			intentId: uid(),
			actionId,
			kind: "fixture:gateway-call",
			target: "fixture:gateway:fixture.echo",
			payload: JSON.stringify({
				gatewayCallId: "call-3",
				operationId: "fixture.echo",
				body: '{"hello":"world"}',
				estimateTokens: 50,
				requestHash: "0".repeat(64),
			}),
			replay: "reconcile",
		};
		db.transaction(() => s.enqueueOutbox(db, ctx, intent)).immediate();
		let calls = 0;
		const adapter = s.gatewayOutboxAdapter({
			db,
			ctx,
			operationId: "fixture.echo",
			allowlist,
			allowanceExpiresAt: T0 + 3_600_000,
			transport: async () => {
				calls++;
				return { status: 200, body: "ok", usageTokens: 1 };
			},
		});
		await s.relayBatch(db, ctx, relayPolicy(db), adapter);
		expect(calls).toBe(0);
		expect(s.getOutbox(db, intent.intentId)?.state).toBe("unknown");
		expect(s.getBudget(db, "r1", "cost-tokens")?.used).toBe(0);
	} finally {
		db.close();
	}
});

test("adapter cached callLog hit returns applied without redispatch or double settle", async () => {
	const { db, ctx, actionId } = setup();
	try {
		const intent = enqueue(
			db,
			ctx,
			actionId,
			"call-cache",
			'{"hello":"world"}',
		);
		let calls = 0;
		const callLog = new Map<string, s.GatewayCallResult>();
		const adapter = s.gatewayOutboxAdapter({
			db,
			ctx,
			operationId: "fixture.echo",
			allowlist,
			allowanceExpiresAt: T0 + 3_600_000,
			callLog,
			transport: async () => {
				calls++;
				return { status: 200, body: "ok", usageTokens: 40 };
			},
		});
		const row = s.getOutbox(db, intent.intentId);
		if (!row) throw new Error("missing intent");
		expect(await adapter.execute(row, "attempt-1")).toEqual({
			outcome: "applied",
			evidenceRef: "trace:gateway-call:call-cache",
		});
		expect(await adapter.execute(row, "attempt-2")).toEqual({
			outcome: "applied",
			evidenceRef: "trace:gateway-call:call-cache",
		});
		expect(calls).toBe(1);
		expect(s.getBudget(db, "r1", "cost-tokens")?.used).toBe(40);
	} finally {
		db.close();
	}
});

test("adapter rejects malformed payloads without reaching transport", async () => {
	const { db, ctx } = setup();
	try {
		let calls = 0;
		const adapter = s.gatewayOutboxAdapter({
			db,
			ctx,
			operationId: "fixture.echo",
			allowlist,
			allowanceExpiresAt: T0 + 3_600_000,
			transport: async () => {
				calls++;
				return { status: 200, body: "ok", usageTokens: 1 };
			},
		});
		const bogus = { payload: "not-json" } as unknown as s.OutboxRecord;
		await expect(adapter.execute(bogus, "attempt-1")).rejects.toThrow(
			/payload/,
		);
		const wrongShape = {
			payload: JSON.stringify({ gatewayCallId: 42 }),
		} as unknown as s.OutboxRecord;
		await expect(adapter.execute(wrongShape, "attempt-2")).rejects.toThrow(
			/payload/,
		);
		expect(calls).toBe(0);
		expect(s.getBudget(db, "r1", "cost-tokens")?.used).toBe(0);
	} finally {
		db.close();
	}
});

test("finishGatewayActionIfPending closes allowed/pending idempotently and skips non-allowed actions", () => {
	const { db } = setup();
	try {
		const allowedId = "00000000-0000-4000-8000-000000000201";
		const pendingId = "00000000-0000-4000-8000-000000000202";
		s.openAction(db, {
			runId: "r1",
			threadId: "main",
			actionId: allowedId,
			action: "fixture:gateway",
			actor: "agent:gateway-ledger",
			tier: "standard",
		});
		s.recordVerdict(db, {
			runId: "r1",
			threadId: "main",
			actionId: allowedId,
			actor: "human:op",
			decision: "allowed",
			evidenceRef: "approval:gw",
		});
		s.openAction(db, {
			runId: "r1",
			threadId: "main",
			actionId: pendingId,
			action: "fixture:gateway",
			actor: "agent:gateway-ledger",
			tier: "standard",
		});
		finishGatewayActionIfPending(db, {
			runId: "r1",
			threadId: "main",
			actionId: allowedId,
			actor: "agent:gateway-ledger",
			outcome: "completed",
			evidenceRef: "trace:gateway-call:1",
		});
		// Second call is a no-op once closed.
		finishGatewayActionIfPending(db, {
			runId: "r1",
			threadId: "main",
			actionId: allowedId,
			actor: "agent:gateway-ledger",
			outcome: "failed",
			evidenceRef: "trace:gateway-call:2",
		});
		// Non-allowed (still pending decision) is left untouched.
		finishGatewayActionIfPending(db, {
			runId: "r1",
			threadId: "main",
			actionId: pendingId,
			actor: "agent:gateway-ledger",
			outcome: "failed",
			evidenceRef: "trace:gateway-call:3",
		});
		expect(
			s.getAction(db, { runId: "r1", threadId: "main", actionId: allowedId })
				?.outcome,
		).toBe("completed");
		expect(
			s.getAction(db, { runId: "r1", threadId: "main", actionId: pendingId })
				?.outcome,
		).toBe("pending");
	} finally {
		db.close();
	}
});

test("finishGatewayActionIfPending runs atomically under a concurrent writer and unblocks kill reset", async () => {
	const fixture = frameworkFixture();
	try {
		const path = join(fixture.dir, "gw-race.sqlite");
		const { db, ctx, actionId } = setup(path);
		try {
			const intent = enqueue(db, ctx, actionId, "call-race", '{"ok":true}');
			const adapter = s.gatewayOutboxAdapter({
				db,
				ctx,
				operationId: "fixture.echo",
				allowlist,
				allowanceExpiresAt: T0 + 3_600_000,
				transport: async () => ({ status: 200, body: "ok", usageTokens: 10 }),
			});
			await s.relayBatch(db, ctx, relayPolicy(db), adapter);
			const row = s.getOutbox(db, intent.intentId);
			expect(row?.state).toBe("applied");
			const evidenceRef =
				row?.attempts[0]?.evidenceRef ?? "trace:gateway-call:call-race";
			// Hold BEGIN IMMEDIATE so a racing closer must wait until our finish commits.
			db.exec("BEGIN IMMEDIATE");
			const child = Bun.spawn(
				[
					process.execPath,
					"-e",
					`import { openExistingDb } from "./src/index.ts";
import { finishGatewayActionIfPending } from "./src/gateway.ts";
const db = openExistingDb(${JSON.stringify(path)});
db.exec("PRAGMA busy_timeout = 5000");
try {
  process.stdout.write("ready\\n");
  finishGatewayActionIfPending(db, {
    runId: ${JSON.stringify(ctx.runId)},
    threadId: ${JSON.stringify(ctx.threadId)},
    actionId: ${JSON.stringify(actionId)},
    actor: "agent:gateway-ledger",
    outcome: "completed",
    evidenceRef: ${JSON.stringify(evidenceRef)},
  });
} finally { db.close(); }`,
				],
				{ stdout: "pipe", stderr: "pipe" },
			);
			const reader = child.stdout.getReader();
			let ready = "";
			const decoder = new TextDecoder();
			while (!ready.includes("ready\n")) {
				const { value, done } = await reader.read();
				if (done) break;
				ready += decoder.decode(value, { stream: true });
			}
			reader.releaseLock();
			expect(ready).toContain("ready\n");
			await Bun.sleep(25);
			s.recordFinish(db, {
				runId: ctx.runId,
				threadId: ctx.threadId,
				actionId,
				actor: "agent:gateway-ledger",
				outcome: "completed",
				evidenceRef,
			});
			db.exec("COMMIT");
			const exitCode = await child.exited;
			expect(exitCode).toBe(0);
			expect(await new Response(child.stderr).text()).toBe("");
			s.engageKill(db, {
				scope: `run:${ctx.runId}`,
				actor: "human:op",
				reason: "post-gateway reset check",
				evidenceRef: "trace:kill:gw-race",
				synthetic: true,
			});
			expect(
				s.prepareKillReset(db, { scope: `run:${ctx.runId}` }).blocked,
			).toBe(false);
		} finally {
			if (db.inTransaction) db.exec("ROLLBACK");
			db.close();
		}
	} finally {
		fixture.close();
	}
});
