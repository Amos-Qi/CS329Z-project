/**
 * One error vocabulary for HTTP and the WebSocket (ApiErrorCode in @vcm/protocol). The run manager and
 * runs throw ApiError; the HTTP layer answers with its status and `{ error, code }`, and the WebSocket
 * sends it as a ServerMessage error. It does not depend on node:http, so the CLI tools (record.ts) can
 * print its message like any other error.
 */

import type { ApiErrorCode, ClientMessage, ServerMessage } from "@vcm/protocol";

export class ApiError extends Error {
	/** The HTTP status (also kept for WebSocket errors, where only the code is sent). */
	readonly status: number;
	readonly code: ApiErrorCode;
	/** The request body was not read to the end: answer with Connection: close and destroy the request after. */
	readonly closeConnection: boolean;

	constructor(status: number, code: ApiErrorCode, message: string, closeConnection = false) {
		super(message);
		this.name = "ApiError";
		this.status = status;
		this.code = code;
		this.closeConnection = closeConnection;
	}
}

/**
 * The WebSocket answer for an error raised while handling `request` (a ClientMessage type): an ApiError
 * keeps its code, anything else is `run_error`.
 */
export function toServerError(
	error: unknown,
	request?: ClientMessage["type"],
): Extract<ServerMessage, { type: "error" }> {
	return {
		type: "error",
		message: error instanceof Error ? error.message : String(error),
		code: error instanceof ApiError ? error.code : "run_error",
		...(request ? { request } : {}),
	};
}
