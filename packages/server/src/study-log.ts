/**
 * `POST /api/study/log`: appends one study-mode event (StudyEntry in @vcm/protocol) as a JSON line to
 * `<dir>/<pid>.jsonl`, with the server's receive time added (`received`). The folder (config.studyDir,
 * outside the repository by default) is created when missing. Anything else gets 400 and writes
 * nothing: a content type other than JSON, a body over STUDY_MAX_BYTES, malformed JSON, or an entry
 * checkStudyEntry() rejects. A body that is refused before it is all read (the content type, or past
 * the size limit) is not read further: the answer closes the connection.
 */

import { appendFile, mkdir } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { checkStudyEntry, STUDY_MAX_BYTES } from "@vcm/protocol";

/** The request body, or undefined as soon as it passes `max` bytes (reading stops there). */
function readUpTo(req: IncomingMessage, max: number): Promise<Buffer | undefined> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		const onData = (chunk: Buffer) => {
			size += chunk.length;
			if (size <= max) {
				chunks.push(chunk);
				return;
			}
			req.off("data", onData);
			req.pause();
			resolve(undefined);
		};
		req.on("data", onData);
		req.on("end", () => resolve(Buffer.concat(chunks)));
		req.on("error", reject);
	});
}

function reply(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void {
	if (body === undefined) {
		res.writeHead(status, headers);
		res.end();
		return;
	}
	res.writeHead(status, { ...headers, "content-type": "application/json" });
	res.end(JSON.stringify(body));
}

/**
 * 400 for a request whose body is not (all) read: the answer says the connection closes, and once it
 * is out the request is destroyed, so a large or endless body is cut off rather than drained.
 */
function refuse(req: IncomingMessage, res: ServerResponse, error: string): void {
	res.once("finish", () => req.destroy());
	reply(res, 400, { error }, { connection: "close" });
}

/** The handler for `POST /api/study/log`, writing into `dir`. */
export function studyLogHandler(dir: string): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
	return async (req, res) => {
		const type = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
		const declared = Number(req.headers["content-length"] ?? 0);
		const tooBig = `body is at most ${STUDY_MAX_BYTES} bytes`;
		if (type !== "application/json") return refuse(req, res, "content type is application/json");
		if (declared > STUDY_MAX_BYTES) return refuse(req, res, tooBig);
		const raw = await readUpTo(req, STUDY_MAX_BYTES);
		if (!raw) return refuse(req, res, tooBig);
		let body: unknown;
		try {
			body = JSON.parse(raw.toString("utf8"));
		} catch {
			return reply(res, 400, { error: "body is not JSON" });
		}
		const checked = checkStudyEntry(body);
		if ("error" in checked) return reply(res, 400, { error: checked.error });
		const { entry } = checked;
		await mkdir(dir, { recursive: true });
		// pid is P and two digits (checked), so the file name cannot leave the folder
		await appendFile(
			join(dir, `${entry.pid}.jsonl`),
			`${JSON.stringify({ ...entry, received: new Date().toISOString() })}\n`,
		);
		reply(res, 204);
	};
}
