import { expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	APT_SNAPSHOT_TS,
	buildAptSnapshotRewriteScript,
} from "../scripts/build-direct-rootfs.ts";

function runRewrite(
	files: Record<string, string>,
	snapshotTs = APT_SNAPSHOT_TS,
) {
	const dir = mkdtempSync(join(tmpdir(), "loom-rootfs-rewrite-"));
	try {
		for (const [relPath, content] of Object.entries(files)) {
			const abs = join(dir, relPath);
			mkdirSync(dirname(abs), { recursive: true });
			writeFileSync(abs, content);
		}
		const script = `set -euo pipefail\nROOT=${JSON.stringify(dir)}\n${buildAptSnapshotRewriteScript(snapshotTs)}\n`;
		const proc = Bun.spawnSync(["bash", "-c", script], {
			stdout: "pipe",
			stderr: "pipe",
		});
		const after: Record<string, string> = {};
		for (const relPath of Object.keys(files)) {
			after[relPath] = readFileSync(join(dir, relPath), "utf8");
		}
		return {
			exitCode: proc.exitCode,
			stderr: proc.stderr.toString(),
			after,
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test("rewrites deb822 debian.sources and skips comment lines", () => {
	const path = "etc/apt/sources.list.d/debian.sources";
	const res = runRewrite({
		[path]: [
			"Types: deb",
			"# http://deb.debian.org/debian",
			"URIs: http://deb.debian.org/debian",
			"Suites: bookworm bookworm-updates",
			"",
			"Types: deb",
			"URIs: http://deb.debian.org/debian-security",
			"Suites: bookworm-security",
			"",
		].join("\n"),
	});
	expect(res.exitCode).toBe(0);
	expect(res.after[path]).toContain("# http://deb.debian.org/debian");
	expect(res.after[path]).toContain(
		`URIs: http://snapshot.debian.org/archive/debian/${APT_SNAPSHOT_TS}`,
	);
	expect(res.after[path]).toContain(
		`URIs: http://snapshot.debian.org/archive/debian-security/${APT_SNAPSHOT_TS}`,
	);
});

test("rewrites legacy sources.list, https, deb-src, and sources.list.d/*.list", () => {
	const list = "etc/apt/sources.list";
	const extra = "etc/apt/sources.list.d/extra.list";
	const res = runRewrite({
		[list]: [
			"deb https://deb.debian.org/debian bookworm main",
			"  # deb http://security.debian.org/debian-security bookworm-security main",
			"deb https://security.debian.org/debian-security bookworm-security main",
			"deb-src http://deb.debian.org/debian-security bookworm-security main",
			"",
		].join("\n"),
		[extra]: "deb http://deb.debian.org/debian bookworm-backports main\n",
	});
	expect(res.exitCode).toBe(0);
	expect(res.after[list]).toContain(
		`deb http://snapshot.debian.org/archive/debian/${APT_SNAPSHOT_TS} bookworm main`,
	);
	expect(res.after[list]).toContain(
		"  # deb http://security.debian.org/debian-security bookworm-security main",
	);
	expect(res.after[list]).toContain(
		`deb http://snapshot.debian.org/archive/debian-security/${APT_SNAPSHOT_TS} bookworm-security main`,
	);
	expect(res.after[list]).toContain(
		`deb-src http://snapshot.debian.org/archive/debian-security/${APT_SNAPSHOT_TS} bookworm-security main`,
	);
	expect(res.after[extra]).toBe(
		`deb http://snapshot.debian.org/archive/debian/${APT_SNAPSHOT_TS} bookworm-backports main\n`,
	);
});

test("is idempotent on already-rewritten snapshot URLs and passes comment-only files", () => {
	const list = "etc/apt/sources.list";
	const comments = "etc/apt/sources.list.d/empty.sources";
	const original = [
		`deb http://snapshot.debian.org/archive/debian/${APT_SNAPSHOT_TS} bookworm main`,
		`deb http://snapshot.debian.org/archive/debian-security/${APT_SNAPSHOT_TS} bookworm-security main`,
		"",
	].join("\n");
	const res = runRewrite({
		[list]: original,
		[comments]: "# no active entries\n",
	});
	expect(res.exitCode).toBe(0);
	expect(res.after[list]).toBe(original);
});

test("fails closed without corrupting debian-debug paths", () => {
	const list = "etc/apt/sources.list";
	const res = runRewrite({
		[list]: "deb http://deb.debian.org/debian-debug bookworm-debug main\n",
	});
	expect(res.exitCode).toBe(1);
	expect(res.stderr).toContain("snapshot rewrite failed");
	expect(res.after[list]).not.toContain(`${APT_SNAPSHOT_TS}-debug`);
});

test("fails closed on non-canonical debian mirrors, ports, and bare hosts", () => {
	for (const line of [
		"deb http://cdn-fastly.deb.debian.org/debian bookworm main\n",
		"deb http://ftp.us.debian.org/debian bookworm main\n",
		"deb http://deb.debian.org:80/debian bookworm main\n",
		"URIs: http://security.debian.org\n",
		"deb http://security.debian.org/other bookworm main\n",
	]) {
		const res = runRewrite({ "etc/apt/sources.list": line });
		expect(res.exitCode).toBe(1);
		expect(res.stderr).toContain("snapshot rewrite failed");
	}
});

test("fails closed on large files with an early non-snapshot mirror under pipefail", () => {
	const list = "etc/apt/sources.list";
	const content = [
		"deb http://ftp.us.debian.org/debian bookworm main",
		...Array.from(
			{ length: 5000 },
			() => "deb http://deb.debian.org/debian bookworm main",
		),
		"",
	].join("\n");
	const res = runRewrite({ [list]: content });
	expect(res.exitCode).toBe(1);
	expect(res.stderr).toContain("snapshot rewrite failed");
});

test("ignores inline comments during fail-closed check", () => {
	const list = "etc/apt/sources.list";
	const res = runRewrite({
		[list]:
			"deb http://deb.debian.org/debian bookworm main # was http://security.debian.org/other\n",
	});
	expect(res.exitCode).toBe(0);
	expect(res.after[list]).toContain(
		`deb http://snapshot.debian.org/archive/debian/${APT_SNAPSHOT_TS} bookworm main`,
	);
});

test("rejects malformed snapshot timestamps", () => {
	expect(() => buildAptSnapshotRewriteScript("2026-12-30; id")).toThrow(
		/Invalid snapshot timestamp/,
	);
});
