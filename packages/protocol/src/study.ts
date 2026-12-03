/**
 * The study log (`POST /api/study/log`): one entry per participant action in study mode
 * (`?study=1&pid=P03&trace=T2&probe=<seq>`). The web UI builds entries; the server checks them with
 * checkStudyEntry() and appends each as one JSON line to `<VCM_STUDY_DIR>/<pid>.jsonl`, outside the
 * repository.
 */

/** What happened: page opened, "I think there is an error", a confidence pick, the facilitator's reveal,
 * a change of what is on screen (view or replay position), a selection change, the page going away. */
export const STUDY_KINDS = ["open", "error_flag", "confidence", "reveal", "view", "select", "close"] as const;

/** One of STUDY_KINDS. */
export type StudyKind = (typeof STUDY_KINDS)[number];

/** A participant id: P and two digits (P03). */
export const STUDY_PID = /^P\d{2}$/;

/** A trace id: T and one or two digits (T2). */
export const STUDY_TRACE = /^T\d{1,2}$/;

/** A run id as the runs folder names them (letters, digits, `.`, `_`, `-`). */
export const STUDY_RUN = /^[\w.-]{1,200}$/;

/** The largest request body the server takes, in bytes. */
export const STUDY_MAX_BYTES = 8 * 1024;

/** One logged event, as posted. */
export interface StudyEntry {
	pid: string;
	trace: string;
	/** The probe point: seq of the last trace event the participant may see. */
	probe: number;
	run: string;
	kind: StudyKind;
	/** ms since the page loaded (performance.now()). */
	t: number;
	/** When it happened, ISO 8601 (the browser's clock). */
	at: string;
	/** What was on screen, or what was picked (by kind). */
	detail: Record<string, unknown>;
}

/** The entry in `body`, or why it is not one. */
export function checkStudyEntry(body: unknown): { entry: StudyEntry } | { error: string } {
	if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "body is not an object" };
	const b = body as Record<string, unknown>;
	if (typeof b.pid !== "string" || !STUDY_PID.test(b.pid)) return { error: "pid is P and two digits (P03)" };
	if (typeof b.trace !== "string" || !STUDY_TRACE.test(b.trace))
		return { error: "trace is T and one or two digits (T2)" };
	if (typeof b.probe !== "number" || !Number.isSafeInteger(b.probe) || b.probe < 0)
		return { error: "probe is a whole number (a trace seq)" };
	if (typeof b.run !== "string" || !STUDY_RUN.test(b.run)) return { error: "run is a run id" };
	if (typeof b.kind !== "string" || !(STUDY_KINDS as readonly string[]).includes(b.kind))
		return { error: `kind is one of ${STUDY_KINDS.join(", ")}` };
	if (typeof b.t !== "number" || !Number.isFinite(b.t) || b.t < 0) return { error: "t is ms since load" };
	if (typeof b.at !== "string" || !/^\d{4}-\d\d-\d\dT/.test(b.at) || !Number.isFinite(Date.parse(b.at)))
		return { error: "at is an ISO time" };
	const detail = b.detail ?? {};
	if (!detail || typeof detail !== "object" || Array.isArray(detail)) return { error: "detail is an object" };
	return {
		entry: {
			pid: b.pid,
			trace: b.trace,
			probe: b.probe,
			run: b.run,
			kind: b.kind as StudyKind,
			t: b.t,
			at: b.at,
			detail: detail as Record<string, unknown>,
		},
	};
}
