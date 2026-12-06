/**
 * Workspace snapshots in a shadow git repository (runs/<id>/snapshots.git). The task repo's own
 * .git, if any, is never touched, and the agent cannot see or change the snapshots.
 *
 * A snapshot holds every file in the workspace except SNAPSHOT_EXCLUDES and the task's
 * `snapshot_exclude`. The workspace's .gitignore files, the user's global excludes and the user's git
 * config do not apply, so files an agent writes in ignored paths are diffed, audited and restored like
 * any other file, and a global setting such as commit.gpgSign cannot break a run.
 */

import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { devNull } from "node:os";
import { join, resolve } from "node:path";
import type { FileChange } from "@vcm/protocol";

/** Never snapshotted, diffed or restored. Gitignore syntax; one list for snapshot and restore. */
export const SNAPSHOT_EXCLUDES: readonly string[] = [
	// dependency installs and virtualenvs
	".venv/",
	"venv/",
	"node_modules/",
	".tox/",
	".nox/",
	".eggs/",
	"*.egg-info/",
	// caches
	"__pycache__/",
	"*.pyc",
	".pytest_cache/",
	".mypy_cache/",
	".ruff_cache/",
	".hypothesis/",
	".cache/",
	// coverage output and OS noise
	".coverage",
	".coverage.*",
	"htmlcov/",
	".DS_Store",
	// local secrets: ignoring .gitignore must not copy them into runs/
	".env",
	".env.*",
	"!.env.example",
	"!.env.sample",
];

export interface CheckpointerOptions {
	/** Extra patterns in gitignore syntax (task.yaml `snapshot_exclude`). */
	excludes?: string[];
	/**
	 * false: the workspace is not VCM's own copy (a benchmark repository worked on in place, later guest
	 * mode), so a whole-tree restore() is refused. Default true.
	 */
	ownsWorkspace?: boolean;
}

/** More new files than this in one snapshot probably means a bulk folder is missing from the excludes. */
const MANY_NEW_FILES = 2000;

/**
 * At most this many git processes at once while diffing file by file. One process per changed file
 * fails with EBADF/EAGAIN on a change of a few thousand files (a build folder that .gitignore used to
 * hide), and the failed spawns break every later spawn in the server process.
 */
const DIFF_CONCURRENCY = 8;

/**
 * Passed to every git call. GIT_CONFIG_GLOBAL already hides the user's config, but git < 2.32 ignores
 * that variable, so the settings that would break or slow a snapshot are also overridden here. The
 * user's global attributes file (~/.config/git/attributes) is read even without a global config; a
 * `-diff` there would turn the panel's diffs into "Binary files differ".
 */
const ISOLATED = [
	"-c",
	"commit.gpgSign=false",
	"-c",
	`core.hooksPath=${devNull}`,
	"-c",
	"gc.auto=0",
	"-c",
	`core.attributesFile=${devNull}`,
];

export class Checkpointer {
	private readonly env: NodeJS.ProcessEnv;
	private readonly gitDir: string;
	private readonly workTree: string;
	private readonly excludes: string[];
	private readonly ownsWorkspace: boolean;
	/** Every operation waits for the one before it, so two snapshots never race on index.lock. */
	private queue: Promise<unknown> = Promise.resolve();
	private readonly warnedNested = new Set<string>();

	constructor(gitDir: string, workTree: string, options: CheckpointerOptions = {}) {
		// git runs with the work tree as its cwd, so a relative path would resolve against the wrong folder
		this.gitDir = resolve(gitDir);
		this.workTree = resolve(workTree);
		this.excludes = [...SNAPSHOT_EXCLUDES, ...(options.excludes ?? [])];
		this.ownsWorkspace = options.ownsWorkspace ?? true;
		// any GIT_* variable in the server's environment (GIT_INDEX_FILE from a git hook, say) would leak into every call
		const inherited = Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"));
		this.env = {
			...Object.fromEntries(inherited),
			GIT_DIR: this.gitDir,
			GIT_WORK_TREE: this.workTree,
			GIT_CONFIG_GLOBAL: devNull,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_TERMINAL_PROMPT: "0",
			GIT_AUTHOR_NAME: "vcm",
			GIT_AUTHOR_EMAIL: "vcm@localhost",
			GIT_COMMITTER_NAME: "vcm",
			GIT_COMMITTER_EMAIL: "vcm@localhost",
		};
	}

	private get excludeFile(): string {
		return join(this.gitDir, "info", "vcm-exclude");
	}

	/** Runs `operation` after every operation queued before it; a failure does not block later ones. */
	private serial<T>(operation: () => Promise<T>): Promise<T> {
		const next = this.queue.then(operation);
		this.queue = next.catch(() => undefined);
		return next;
	}

	/** One git call in the work tree with the isolated environment; `input` is written to its stdin. */
	private async git(args: string[], input?: string | Buffer): Promise<string> {
		return (await this.gitBytes(args, input)).toString("utf8");
	}

	/** git() with stdout as bytes, for file names: a name that is not UTF-8 must not be decoded and re-encoded. */
	private gitBytes(args: string[], input?: string | Buffer): Promise<Buffer> {
		return new Promise((resolvePromise, reject) => {
			const child = spawn("git", [...ISOLATED, ...args], {
				cwd: this.workTree,
				env: this.env,
				stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
			});
			const out: Buffer[] = [];
			const err: Buffer[] = [];
			child.stdout?.on("data", (chunk: Buffer) => out.push(chunk));
			child.stderr?.on("data", (chunk: Buffer) => err.push(chunk));
			child.on("error", (error) => reject(new Error(`git ${args[0]} in ${this.workTree}: ${error.message}`)));
			child.on("close", (code, signal) => {
				if (code === 0) resolvePromise(Buffer.concat(out));
				else {
					const detail = Buffer.concat(err).toString("utf8").trim();
					reject(new Error(`git ${args.join(" ")} failed (${signal ?? `exit ${code}`})${detail ? `: ${detail}` : ""}`));
				}
			});
			if (child.stdin) {
				child.stdin.on("error", () => {}); // EPIPE when git exits early; the close handler reports the failure
				child.stdin.end(input);
			}
		});
	}

	/** Creates the shadow repo and returns the baseline commit. */
	init(): Promise<string> {
		return this.serial(async () => {
			mkdirSync(this.gitDir, { recursive: true });
			await this.git(["init", "--quiet"]);
			mkdirSync(join(this.gitDir, "info"), { recursive: true });
			const patterns = `${this.excludes.join("\n")}\n`;
			// info/exclude is for people running `git status` in the shadow repo; snapshots read only vcm-exclude
			writeFileSync(join(this.gitDir, "info", "exclude"), patterns);
			writeFileSync(this.excludeFile, patterns);
			return this.commit("baseline");
		});
	}

	snapshot(label: string): Promise<string> {
		return this.serial(() => this.commit(label));
	}

	private async commit(label: string): Promise<string> {
		// tracked files: edits and deletions (ignore rules never apply to tracked paths)
		await this.git(["add", "--update"]);
		const added = await this.untracked();
		// literal paths on stdin, as the bytes ls-files gave: no pathspec magic, no argv limit, and a name
		// that is not UTF-8 is not mangled (update-index would skip it silently). --remove tolerates a file
		// that a background process deleted after it was listed.
		if (added.length)
			await this.git(
				["update-index", "--add", "--remove", "-z", "--stdin"],
				Buffer.concat(added.flatMap((path) => [path, NUL])),
			);
		await this.git(["commit", "--quiet", "--allow-empty", "--no-verify", "-m", label]);
		const commit = (await this.git(["rev-parse", "HEAD"])).trim();
		await this.git(["update-ref", `refs/vcm/${label.replace(/[^\w.-]+/g, "_")}`, commit]);
		if (added.length > MANY_NEW_FILES) {
			console.warn(
				`[vcm] snapshot ${label} added ${added.length} new files (most under ${bulkiest(added.map((path) => path.toString("utf8")))}); ` +
					"if that is a dependency or cache folder, list it in the task's snapshot_exclude",
			);
		}
		return commit;
	}

	/**
	 * Files not yet in the index, minus the exclude list, as the bytes git listed. No --exclude-standard:
	 * .gitignore files, info/exclude and the user's global excludes are not applied.
	 */
	private async untracked(): Promise<Buffer[]> {
		const listed = await this.gitBytes(["ls-files", "-z", "--others", `--exclude-from=${this.excludeFile}`]);
		const files: Buffer[] = [];
		for (const entry of splitNul(listed)) {
			if (entry.at(-1) !== SLASH) {
				files.push(entry);
				continue;
			}
			// a nested git repository: git lists it as `dir/` and cannot capture its content
			const path = entry.toString("utf8");
			if (this.warnedNested.has(path)) continue;
			this.warnedNested.add(path);
			console.warn(`[vcm] snapshots skip the nested git repository ${path} (in ${this.workTree})`);
		}
		return files;
	}

	/**
	 * Files changed between two commits. No rename detection (a move is a deletion plus an addition, so
	 * both paths are listed) and no path quoting (non-ASCII names come back as they are). Paths are
	 * literal, so the patch of `pages/[id].tsx` does not also hold `pages/i.tsx`.
	 */
	diff(from: string, to: string): Promise<FileChange[]> {
		return this.serial(async () => {
			const plain = ["--literal-pathspecs", "-c", "core.quotePath=false", "diff", "--no-renames", "--no-ext-diff"];
			const names = (await this.git([...plain, "--name-only", "-z", from, to])).split("\0").filter(Boolean);
			return mapLimit(names, DIFF_CONCURRENCY, async (path) => ({
				path,
				kind: "diff" as const,
				patch: await this.git([...plain, from, to, "--", path]),
			}));
		});
	}

	/** An applyable patch, including new files and binary changes, for benchmark artifacts. */
	patch(from: string, to: string): Promise<string> {
		return this.serial(() => this.git(["diff", "--binary", "--no-ext-diff", from, to]));
	}

	/**
	 * Restores the workspace to `commit` exactly: files created since (in ignored paths too) are removed,
	 * excluded paths such as .venv are kept, and nested git repositories are left alone.
	 */
	restore(commit: string): Promise<void> {
		return this.serial(async () => {
			if (!this.ownsWorkspace) {
				throw new Error("Whole-tree restore is refused for a workspace VCM does not own; use a path-limited restore");
			}
			await this.git(["reset", "--quiet", "--hard", commit]);
			// -x drops the standard ignore rules, -e keeps the exclude list, a single -f spares nested repositories
			await this.git(["clean", "--quiet", "-fdx", ...this.excludes.flatMap((pattern) => ["-e", pattern])]);
		});
	}
}

const NUL = Buffer.from([0]);
const SLASH = "/".charCodeAt(0);

/** The non-empty NUL-terminated entries of `-z` output, as bytes. */
export function splitNul(bytes: Buffer): Buffer[] {
	const entries: Buffer[] = [];
	let start = 0;
	while (start < bytes.length) {
		let end = bytes.indexOf(0, start);
		if (end < 0) end = bytes.length;
		if (end > start) entries.push(bytes.subarray(start, end));
		start = end + 1;
	}
	return entries;
}

/** `task` over every item, at most `limit` at a time; the results keep the order of `items`. */
async function mapLimit<T, R>(items: T[], limit: number, task: (item: T) => Promise<R>): Promise<R[]> {
	const results = new Array<R>(items.length);
	const pending = items.entries(); // shared: each worker takes the next item when it is free
	const worker = async () => {
		for (const [index, item] of pending) results[index] = await task(item);
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
	return results;
}

/** The top-level folder holding most of `paths`, for the many-new-files warning. */
function bulkiest(paths: string[]): string {
	const counts = new Map<string, number>();
	for (const path of paths) {
		const slash = path.indexOf("/");
		const top = slash < 0 ? "the workspace root" : path.slice(0, slash + 1);
		counts.set(top, (counts.get(top) ?? 0) + 1);
	}
	return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? "the workspace root";
}
