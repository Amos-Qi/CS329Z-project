/**
 * `POST /api/study/log`: appends one study-mode event (StudyEntry in @vcm/protocol) as a JSON line to
 * `<dir>/<pid>.jsonl`, with the server's receive time added (`received`). The folder (config.studyDir,
 * outside the repository by default) is created when missing. Anything else is refused and writes
 * nothing, with the shared error body `{ error, code }` (http.ts): 415 for a content type other than
 * JSON, 413 for a body over STUDY_MAX_BYTES, 400 for malformed JSON or an entry checkStudyEntry()
 * rejects. A body that is refused before it is all read (the content type, or past the size limit) is
 * not read further: the answer closes the connection.
 */

import { appendFile, mkdir } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { checkStudyEntry, STUDY_MAX_BYTES } from "@vcm/protocol";
import { ApiError } from "./errors.ts";
import { readJson, sendError, sendJson } from "./http.ts";

/** The handler for `POST /api/study/log`, writing into `dir`. */
export function studyLogHandler(dir: string): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
	return async (req, res) => {
		let body: unknown;
		try {
			body = await readJson(req, STUDY_MAX_BYTES);
		} catch (error) {
			if (error instanceof ApiError) return sendError(req, res, error);
			throw error;
		}
		const checked = checkStudyEntry(body);
		if ("error" in checked) return sendError(req, res, new ApiError(400, "bad_request", checked.error));
		const { entry } = checked;
		await mkdir(dir, { recursive: true });
		// pid is P and two digits (checked), so the file name cannot leave the folder
		await appendFile(
			join(dir, `${entry.pid}.jsonl`),
			`${JSON.stringify({ ...entry, received: new Date().toISOString() })}\n`,
		);
		sendJson(res, 204);
	};
}
