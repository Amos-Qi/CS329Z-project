import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Checkpointer, SNAPSHOT_EXCLUDES, splitNul } from "../src/checkpointer.ts";
import { loadTask } from "../src/tasks.ts";

/** git processes the Checkpointer has running right now, and the most it had at once. */
const live = vi.hoisted(() => ({ now: 0, max: 0 }));

// spawn as usual, counting the processes that are still running
vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	const spawn = ((...args: Parameters<typeof actual.spawn>) => {
		const child = actual.spawn(...args);
		live.now++;
		live.max = Math.max(live.max, live.now);
		child.once("close", () => live.now--);
		return child;
	}) as typeof actual.spawn;
	return { ...actual, spawn };
});

const SAVED = ["HOME", "XDG_CONFIG_HOME", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"] as const;

/** `caf\xe9.txt`: a Latin-1 file name, not valid UTF-8. */
const LATIN1_NAME = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x2e, 0x74, 0x78, 0x74]);

/** Whether this file system takes a file name that is not UTF-8 (Linux does; macOS refuses with EILSEQ). */
const nonUtf8Names = (() => {
	const dir = mkdtempSync(join(tmpdir(), "vcm-cp-name-"));
	try {
		writeFileSync(Buffer.concat([Buffer.from(`${dir}/`), LATIN1_NAME]), "x");
		return true;
	} catch {
		return false;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
})();

/** The current environment without GIT_* variables, plus `extra`. */
function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
	return { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))), ...extra };
}

describe("Checkpointer isolation", () => {
	let root: string;
	let home: string;
	let ws: string;
	let gitDir: string;
	let saved: Record<string, string | undefined>;

	beforeEach(() => {
		saved = Object.fromEntries(SAVED.map((key) => [key, process.env[key]]));
		root = mkdtempSync(join(tmpdir(), "vcm-cp-"));
		home = join(root, "home");
		ws = join(root, "ws");
		gitDir = join(root, "snapshots.git");
		mkdirSync(home);
		mkdirSync(ws);
		// a fake user: whatever a test writes to ~/.gitconfig or ~/.config/git must not reach the snapshots
		process.env.HOME = home;
		process.env.XDG_CONFIG_HOME = join(home, ".config");
	});

	afterEach(() => {
		for (const key of SAVED) {
			if (saved[key] === undefined) delete process.env[key];
			else process.env[key] = saved[key];
		}
		vi.restoreAllMocks();
		rmSync(root, { recursive: true, force: true });
	});

	function write(base: string, files: Record<string, string>): void {
		for (const [path, content] of Object.entries(files)) {
			mkdirSync(dirname(join(base, path)), { recursive: true });
			writeFileSync(join(base, path), content);
		}
	}

	/** git for inspecting the shadow repo, without the fake user's config. */
	function inspect(...args: string[]): string {
		return execFileSync("git", ["--git-dir", gitDir, ...args], {
			env: gitEnv({ GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" }),
			encoding: "utf8",
		});
	}

	function tree(commit: string): string[] {
		return inspect("ls-tree", "-r", "-z", "--name-only", commit).split("\0").filter(Boolean).sort();
	}

	it("captures files hidden by the task's .gitignore and by the user's global excludes", async () => {
		write(ws, {
			"app.py": "x = 1\n",
			".gitignore": "build/\nsecret.txt\n",
			"build/keep.txt": "keep\n",
			"secret.txt": "s\n",
			"sub/.gitignore": "gen/\n",
			"sub/gen/out.txt": "out\n",
			"notes.tmp": "tmp\n",
			"notes.xdg": "xdg\n",
		});
		write(home, {
			".gitconfig": `[core]\n\texcludesFile = ${join(home, "global-ignore")}\n`,
			"global-ignore": "*.tmp\n",
			".config/git/ignore": "*.xdg\n", // read even without a global config
		});
		const cp = new Checkpointer(gitDir, ws);
		const base = await cp.init();
		expect(tree(base)).toEqual([
			".gitignore",
			"app.py",
			"build/keep.txt",
			"notes.tmp",
			"notes.xdg",
			"secret.txt",
			"sub/.gitignore",
			"sub/gen/out.txt",
		]);

		write(ws, { "build/new.txt": "n\n", "sub/gen/more.txt": "m\n", "other.tmp": "o\n" });
		const next = await cp.snapshot("next");
		const changes = await cp.diff(base, next);
		expect(changes.map((c) => c.path).sort()).toEqual(["build/new.txt", "other.tmp", "sub/gen/more.txt"]);
		expect(changes.find((c) => c.path === "build/new.txt")?.patch).toContain("+n");
	});

	it("a global commit.gpgSign=true and a global post-commit hook do not affect snapshots", async () => {
		const marker = join(root, "hook-ran");
		write(home, {
			".gitconfig": [
				"[commit]",
				"\tgpgSign = true",
				"[gpg]",
				`\tprogram = ${join(home, "fail-gpg")}`,
				"[core]",
				`\thooksPath = ${join(home, "hooks")}`,
				"",
			].join("\n"),
			"fail-gpg": "#!/bin/sh\nexit 1\n",
			"hooks/post-commit": `#!/bin/sh\ntouch '${marker}'\n`,
		});
		chmodSync(join(home, "fail-gpg"), 0o755);
		chmodSync(join(home, "hooks", "post-commit"), 0o755);
		// the fixture is effective: a plain commit under this user fails
		const plain = join(root, "plain");
		write(plain, { "a.txt": "a\n" });
		const author = {
			GIT_AUTHOR_NAME: "u",
			GIT_AUTHOR_EMAIL: "u@x",
			GIT_COMMITTER_NAME: "u",
			GIT_COMMITTER_EMAIL: "u@x",
		};
		const userGit = (...args: string[]) =>
			execFileSync("git", args, { cwd: plain, env: gitEnv({ GIT_CONFIG_NOSYSTEM: "1", ...author }), stdio: "pipe" });
		userGit("init", "--quiet");
		userGit("add", "a.txt");
		expect(() => userGit("commit", "--quiet", "-m", "x")).toThrow();

		write(ws, { "app.py": "x = 1\n" });
		const cp = new Checkpointer(gitDir, ws);
		const base = await cp.init();
		write(ws, { "app.py": "x = 2\n" });
		const next = await cp.snapshot("next");
		expect(next).not.toBe(base);
		expect(existsSync(marker)).toBe(false);
		expect(inspect("cat-file", "-p", next)).not.toContain("gpgsig");
	});

	it("the user's global gitattributes do not change diffs", async () => {
		write(home, { ".config/git/attributes": "*.py -diff\n" });
		write(ws, { "app.py": "x = 1\n" });
		const cp = new Checkpointer(gitDir, ws);
		const base = await cp.init();
		write(ws, { "app.py": "x = 2\n" });
		const next = await cp.snapshot("next");
		const [change] = await cp.diff(base, next);
		expect(change?.patch).toContain("+x = 2");
		expect(await cp.patch(base, next)).toContain("+x = 2");
	});

	it("never captures SNAPSHOT_EXCLUDES and keeps them on restore", async () => {
		const excluded = {
			".venv/lib/x.py": "venv\n",
			"node_modules/p/i.js": "dep\n",
			"__pycache__/a.pyc": "pyc\n",
			"src/__pycache__/b.cpython-312.pyc": "pyc\n",
			".pytest_cache/v": "cache\n",
			".coverage": "cov\n",
			".env": "SECRET=1\n",
			".env.local": "SECRET=2\n",
		};
		write(ws, { "app.py": "x = 1\n", ".env.example": "SECRET=\n", ...excluded });
		const cp = new Checkpointer(gitDir, ws);
		const base = await cp.init();
		expect(tree(base)).toEqual([".env.example", "app.py"]);
		const patterns = `${SNAPSHOT_EXCLUDES.join("\n")}\n`;
		expect(readFileSync(join(gitDir, "info", "vcm-exclude"), "utf8")).toBe(patterns);
		expect(readFileSync(join(gitDir, "info", "exclude"), "utf8")).toBe(patterns);

		write(ws, { "app.py": "x = 2\n", "new.txt": "n\n", ".env": "SECRET=changed\n" });
		const next = await cp.snapshot("next");
		expect((await cp.diff(base, next)).map((c) => c.path).sort()).toEqual(["app.py", "new.txt"]);
		await cp.restore(base);
		expect(readFileSync(join(ws, "app.py"), "utf8")).toBe("x = 1\n");
		expect(existsSync(join(ws, "new.txt"))).toBe(false);
		expect(readFileSync(join(ws, ".env"), "utf8")).toBe("SECRET=changed\n");
		for (const [path, content] of Object.entries(excluded)) {
			if (path !== ".env") expect(readFileSync(join(ws, path), "utf8")).toBe(content);
		}
	});

	it("excludes a task's snapshot_exclude patterns too", async () => {
		const taskDir = join(root, "task");
		write(taskDir, {
			"task.yaml": "id: t\nprompt: Go.\nsnapshot_exclude:\n  - data/\n  - '*.bin'\n",
		});
		const task = loadTask(taskDir);
		expect(task.snapshotExclude).toEqual(["data/", "*.bin"]);
		write(ws, { "app.py": "x = 1\n", "data/big.csv": "1,2\n", "model.bin": "b\n" });
		const cp = new Checkpointer(gitDir, ws, { excludes: task.snapshotExclude });
		const base = await cp.init();
		expect(tree(base)).toEqual(["app.py"]);
		write(ws, { "data/more.csv": "3\n", "new.txt": "n\n" });
		await cp.restore(base);
		expect(existsSync(join(ws, "new.txt"))).toBe(false);
		expect(existsSync(join(ws, "data", "more.csv"))).toBe(true);
		expect(existsSync(join(ws, "model.bin"))).toBe(true);
	});

	it("restore removes agent-created files in ignored paths and brings back deleted ones", async () => {
		write(ws, { "app.py": "x = 1\n", ".gitignore": "build/\nsecret.txt\n", "secret.txt": "s\n" });
		const cp = new Checkpointer(gitDir, ws);
		const base = await cp.init();
		write(ws, { "build/out.txt": "out\n" });
		unlinkSync(join(ws, "secret.txt"));
		const next = await cp.snapshot("next");
		expect((await cp.diff(base, next)).map((c) => c.path).sort()).toEqual(["build/out.txt", "secret.txt"]);
		await cp.restore(base);
		expect(readFileSync(join(ws, "secret.txt"), "utf8")).toBe("s\n");
		expect(existsSync(join(ws, "build"))).toBe(false);
	});

	it("restore removes files created after the last snapshot", async () => {
		write(ws, { "app.py": "x = 1\n", ".gitignore": "build/\n", ".venv/keep": "k\n" });
		const cp = new Checkpointer(gitDir, ws);
		const base = await cp.init();
		write(ws, { "app.py": "x = 2\n", "build/deep/o.txt": "o\n", "new.txt": "n\n" });
		await cp.restore(base); // no snapshot in between
		expect(readFileSync(join(ws, "app.py"), "utf8")).toBe("x = 1\n");
		expect(existsSync(join(ws, "build"))).toBe(false);
		expect(existsSync(join(ws, "new.txt"))).toBe(false);
		expect(readFileSync(join(ws, ".venv", "keep"), "utf8")).toBe("k\n");
	});

	it("skips nested git repositories and leaves them in place", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		write(ws, { "app.py": "x = 1\n", "nested/n.txt": "n\n" });
		execFileSync("git", ["init", "--quiet"], { cwd: join(ws, "nested"), env: gitEnv({ GIT_CONFIG_GLOBAL: devNull }) });
		const cp = new Checkpointer(gitDir, ws);
		const base = await cp.init();
		expect(tree(base)).toEqual(["app.py"]);
		write(ws, { "nested/m.txt": "m\n", "b.py": "y = 1\n" });
		const next = await cp.snapshot("next");
		expect(tree(next)).toEqual(["app.py", "b.py"]);
		expect(warn.mock.calls.filter(([text]) => String(text).includes("nested/"))).toHaveLength(1);
		await cp.restore(base);
		expect(existsSync(join(ws, "b.py"))).toBe(false);
		expect(existsSync(join(ws, "nested", ".git"))).toBe(true);
		expect(readFileSync(join(ws, "nested", "m.txt"), "utf8")).toBe("m\n");
	});

	it("ignores inherited GIT_* variables", async () => {
		const leakedIndex = join(root, "leaked-index");
		const leakedObjects = join(root, "leaked-objects");
		process.env.GIT_INDEX_FILE = leakedIndex;
		process.env.GIT_OBJECT_DIRECTORY = leakedObjects;
		write(ws, { "app.py": "x = 1\n" });
		const cp = new Checkpointer(gitDir, ws);
		const base = await cp.init();
		write(ws, { "b.py": "y = 1\n" });
		const next = await cp.snapshot("next");
		expect(existsSync(leakedIndex)).toBe(false);
		expect(existsSync(leakedObjects)).toBe(false);
		delete process.env.GIT_INDEX_FILE;
		delete process.env.GIT_OBJECT_DIRECTORY;
		expect(tree(base)).toEqual(["app.py"]);
		expect(tree(next)).toEqual(["app.py", "b.py"]);
	});

	it("refuses whole-tree restore when it does not own the workspace", async () => {
		write(ws, { "app.py": "x = 1\n" });
		const cp = new Checkpointer(gitDir, ws, { ownsWorkspace: false });
		const base = await cp.init();
		write(ws, { "user.txt": "the user's own work\n" });
		const next = await cp.snapshot("next");
		expect(tree(next)).toEqual(["app.py", "user.txt"]);
		await expect(cp.restore(base)).rejects.toThrow("Whole-tree restore is refused");
		expect(readFileSync(join(ws, "user.txt"), "utf8")).toBe("the user's own work\n");
		// the refusal does not block later operations
		expect(await cp.snapshot("after")).toMatch(/^[0-9a-f]{40}$/);
	});

	it("serializes concurrent snapshots", async () => {
		write(ws, { "app.py": "x = 1\n" });
		const cp = new Checkpointer(gitDir, ws);
		const base = await cp.init();
		const labels = ["s1", "s2", "s3", "s4", "s5"];
		const commits = await Promise.all(
			labels.map((label) => {
				write(ws, { [`${label}.txt`]: label });
				return cp.snapshot(label);
			}),
		);
		expect(new Set([base, ...commits]).size).toBe(6);
		expect(inspect("rev-list", "--count", "HEAD").trim()).toBe("6");
		for (const [i, label] of labels.entries()) {
			expect(inspect("rev-parse", `refs/vcm/${label}`).trim()).toBe(commits[i]);
		}
	});

	it("warns when one snapshot adds more than 2,000 files", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		write(ws, { "app.py": "x = 1\n" });
		const cp = new Checkpointer(gitDir, ws);
		await cp.init();
		expect(warn).not.toHaveBeenCalled();
		mkdirSync(join(ws, "bulk"));
		for (let i = 0; i <= 2000; i++) writeFileSync(join(ws, "bulk", `${i}.txt`), "");
		await cp.snapshot("bulk");
		expect(warn).toHaveBeenCalledTimes(1);
		expect(String(warn.mock.calls[0]?.[0])).toMatch(/2001 new files \(most under bulk\/\)/);
	});

	it("diffs a large change with a bounded number of git processes", async () => {
		write(ws, { "app.py": "x = 1\n" });
		const cp = new Checkpointer(gitDir, ws);
		const base = await cp.init();
		const built = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`dist/${i}.js`, `out ${i}\n`]));
		write(ws, built);
		const next = await cp.snapshot("build");
		live.max = 0;
		const changes = await cp.diff(base, next);
		expect(changes.map((c) => c.path)).toEqual(Object.keys(built).sort());
		for (const change of changes) {
			expect(change.patch).toContain(`+${built[change.path]}`);
			expect(change.patch?.match(/^diff --git /gm)).toHaveLength(1);
		}
		expect(live.max).toBeGreaterThan(1); // still in parallel
		expect(live.max).toBeLessThanOrEqual(8);
	});

	it("splits -z output into byte entries, so a name that is not UTF-8 is kept as git wrote it", () => {
		const listed = Buffer.concat([Buffer.from("a.txt\0"), LATIN1_NAME, Buffer.from("\0nested/\0\0")]);
		const entries = splitNul(listed);
		expect(entries.map((e) => e.toString("latin1"))).toEqual(["a.txt", "caf\xe9.txt", "nested/"]);
		expect(entries[1]?.equals(LATIN1_NAME)).toBe(true);
		expect(splitNul(Buffer.from("last-without-nul"))).toEqual([Buffer.from("last-without-nul")]);
		expect(splitNul(Buffer.alloc(0))).toEqual([]);
	});

	it.skipIf(!nonUtf8Names)("snapshots and keeps a file whose name is not UTF-8 across a restore", async () => {
		write(ws, { "app.py": "x = 1\n" });
		const latin1 = Buffer.concat([Buffer.from(`${ws}/`), LATIN1_NAME]);
		writeFileSync(latin1, "fixture\n");
		const cp = new Checkpointer(gitDir, ws);
		const base = await cp.init();
		const listed = execFileSync("git", ["--git-dir", gitDir, "ls-tree", "-r", "-z", "--name-only", base], {
			env: gitEnv({ GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" }),
		});
		expect(splitNul(listed).some((name) => name.equals(LATIN1_NAME))).toBe(true);
		write(ws, { "new.txt": "n\n" });
		await cp.restore(base);
		expect(readFileSync(latin1, "utf8")).toBe("fixture\n");
		expect(existsSync(join(ws, "new.txt"))).toBe(false);
	});

	it("diffs paths literally, without pathspec globbing", async () => {
		write(ws, { "pages/i.tsx": "i1\n", "pages/[id].tsx": "id1\n", "notes/*.md": "star1\n", "notes/a.md": "a1\n" });
		const cp = new Checkpointer(gitDir, ws);
		const base = await cp.init();
		write(ws, { "pages/i.tsx": "i2\n", "pages/[id].tsx": "id2\n", "notes/*.md": "star2\n", "notes/a.md": "a2\n" });
		const next = await cp.snapshot("next");
		const changes = await cp.diff(base, next);
		expect(changes.map((c) => c.path).sort()).toEqual(["notes/*.md", "notes/a.md", "pages/[id].tsx", "pages/i.tsx"]);
		for (const change of changes) {
			expect(change.patch?.match(/^diff --git /gm)).toHaveLength(1);
			expect(change.patch).toContain(`diff --git a/${change.path} b/${change.path}`);
		}
	});
});
