// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { api } from "../src/api.ts";
import { Home } from "../src/components/Home.tsx";

vi.mock("../src/api.ts", () => ({
	api: { info: vi.fn(() => Promise.resolve({})), tasks: vi.fn(() => Promise.resolve([])), runs: vi.fn() },
}));
vi.mock("../src/skins/index.ts", () => ({ useSkin: () => "ghibli" }));

it("waits for the previous run-list request and resumes polling after a failure", async () => {
	vi.useFakeTimers();
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	let resolve!: (runs: []) => void;
	vi.mocked(api.runs)
		.mockImplementationOnce(
			() =>
				new Promise((done) => {
					resolve = done;
				}),
		)
		.mockRejectedValueOnce(new Error("temporarily unavailable"))
		.mockResolvedValue([]);
	try {
		await act(async () => root.render(createElement(Home, { onOpen: () => {}, study: true })));
		expect(api.runs).toHaveBeenCalledTimes(1);
		await act(async () => vi.advanceTimersByTime(15_000));
		expect(api.runs).toHaveBeenCalledTimes(1);
		await act(async () => resolve([]));
		await act(async () => vi.advanceTimersByTime(5000));
		expect(api.runs).toHaveBeenCalledTimes(2);
		await act(async () => vi.advanceTimersByTime(5000));
		expect(api.runs).toHaveBeenCalledTimes(3);
		await act(async () => root.unmount());
		await vi.advanceTimersByTimeAsync(10_000);
		expect(api.runs).toHaveBeenCalledTimes(3);
	} finally {
		host.remove();
		vi.useRealTimers();
		Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
	}
});
