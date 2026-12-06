/**
 * Small HTTP helpers shared by the app (app.ts) and the study log (study-log.ts): JSON answers with the
 * same headers everywhere, error answers as `{ error, code }` (ApiErrorBody), and a JSON body reader
 * that refuses other content types and stops reading past a size limit.
 */

import { type IncomingMessage, type ServerResponse, STATUS_CODES } from "node:http";
import type { Duplex } from "node:stream";
import type { ApiErrorBody } from "@vcm/protocol";
import { ApiError } from "./errors.ts";

/** The largest JSON POST body, in bytes (a real StartRunRequest is under 1 KB). */
export const MAX_JSON_BYTES = 1024 * 1024;
/** The largest WebSocket frame, in bytes (the largest real message, a goal edit, is a few KB). */
export const WS_MAX_BYTES = 1024 * 1024;

/** Headers on every JSON answer: never sniffed as HTML, never cached. No CORS headers, ever. */
const JSON_HEADERS = {
	"content-type": "application/json",
	"x-content-type-options": "nosniff",
	"cache-control": "no-store",
};

/** The request body, or undefined as soon as it passes `max` bytes (reading stops there). */
export function readUpTo(req: IncomingMessage, max: number): Promise<Buffer | undefined> {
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

/** Answers `status` with `body` as JSON (no body: just the status and `headers`). */
export function sendJson(
	res: ServerResponse,
	status: number,
	body?: unknown,
	headers: Record<string, string> = {},
): void {
	if (body === undefined) {
		res.writeHead(status, headers);
		res.end();
		return;
	}
	const text = JSON.stringify(body);
	res.writeHead(status, { ...headers, ...JSON_HEADERS, "content-length": String(Buffer.byteLength(text)) });
	res.end(text);
}

/**
 * Answers for a request whose body is not (all) read: the answer says the connection closes, and once
 * it is out the request is destroyed, so a large or endless body is cut off rather than drained.
 */
export function refuse(
	req: IncomingMessage,
	res: ServerResponse,
	status: number,
	body: ApiErrorBody,
	headers: Record<string, string> = {},
): void {
	res.once("finish", () => req.destroy());
	sendJson(res, status, body, { ...headers, connection: "close" });
}

/** Answers with `error`'s status and `{ error, code }`; closes the connection when its body was not read. */
export function sendError(
	req: IncomingMessage,
	res: ServerResponse,
	error: ApiError,
	headers: Record<string, string> = {},
): void {
	const body: ApiErrorBody = { error: error.message, code: error.code };
	if (error.closeConnection) refuse(req, res, error.status, body, headers);
	else sendJson(res, error.status, body, headers);
}

/** Whether the request says it carries a body (a length above 0, or a chunked body). */
export function hasBody(req: IncomingMessage): boolean {
	return Number(req.headers["content-length"] ?? 0) > 0 || req.headers["transfer-encoding"] !== undefined;
}

/**
 * The JSON body, or throws ApiError: 415 (the content type is not application/json, ignoring parameters
 * and case), 413 (a content-length over `max`, or the stream passes `max`: reading stops), 400 bad_json
 * (empty or unparsable). 415 and 413 are thrown with closeConnection, since the body was not read.
 */
export async function readJson(req: IncomingMessage, max = MAX_JSON_BYTES): Promise<unknown> {
	const type = (req.headers["content-type"] ?? "").split(";")[0]?.trim().toLowerCase();
	const tooBig = `body is at most ${max} bytes`;
	if (type !== "application/json")
		throw new ApiError(415, "unsupported_media_type", "content type is application/json", true);
	if (Number(req.headers["content-length"] ?? 0) > max) throw new ApiError(413, "body_too_large", tooBig, true);
	const raw = await readUpTo(req, max);
	if (!raw) throw new ApiError(413, "body_too_large", tooBig, true);
	try {
		return JSON.parse(raw.toString("utf8"));
	} catch {
		throw new ApiError(400, "bad_json", "body is not JSON");
	}
}

/** Writes a raw HTTP error answer on an upgrade socket (a refused WebSocket handshake) and destroys it. */
export function rejectUpgrade(socket: Duplex, status: number, body: ApiErrorBody): void {
	if (!socket.writable) {
		socket.destroy();
		return;
	}
	const text = JSON.stringify(body);
	const head = [
		`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? "Error"}`,
		"connection: close",
		...Object.entries(JSON_HEADERS).map(([k, v]) => `${k}: ${v}`),
		`content-length: ${Buffer.byteLength(text)}`,
	];
	socket.once("finish", () => socket.destroy());
	socket.end(`${head.join("\r\n")}\r\n\r\n${text}`);
}
