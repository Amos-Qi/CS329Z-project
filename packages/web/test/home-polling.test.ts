// @vitest-environment happy-dom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { api } from "../src/api.ts";
import { Home } from "../src/components/Home.tsx";

vi.mock("../src/api.ts", () => ({
	api: { info: vi.fn(), tasks: vi.fn(), runs: vi.fn(), startRun: vi.fn() },
}));
vi.mock("../src/skins/index.ts", () => ({ useSkin: () => "ghibli" }));

beforeEach(() => {
	vi.resetAllMocks();
	vi.mocked(api.info).mockResolvedValue({ model: "test/model", hasApiKey: true, pauseAfterPlan: false });
	vi.mocked(api.tasks).mockResolvedValue([]);
	vi.mocked(api.runs).mockResolvedValue([]);
});

it("loads SWE-bench only while expanded and folds it again when returning Home", async () => {
	vi.useFakeTimers();
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const home = () => createElement(Home, { onOpen: () => {}, study: true });
	try {
		await act(async () => root.render(home()));
		const details = host.querySelector("details") as HTMLDetailsElement;
		expect(details.open).toBe(false);
		expect(api.runs).toHaveBeenLastCalledWith("app");
		await act(async () => vi.advanceTimersByTime(10_000));
		expect(vi.mocked(api.runs).mock.calls.every(([scope]) => scope === "app")).toBe(true);
		await act(async () => {
			details.open = true;
			details.dispatchEvent(new Event("toggle"));
		});
		expect(api.runs).toHaveBeenLastCalledWith("all");
		expect(details.textContent).toContain("No SWE-bench runs yet");
		await act(async () => {
			details.open = false;
			details.dispatchEvent(new Event("toggle"));
		});
		vi.mocked(api.runs).mockClear();
		await act(async () => vi.advanceTimersByTime(10_000));
		expect(vi.mocked(api.runs).mock.calls.every(([scope]) => scope === "app")).toBe(true);
		await act(async () => root.render(null));
		await act(async () => root.render(home()));
		expect((host.querySelector("details") as HTMLDetailsElement).open).toBe(false);
		expect(api.runs).toHaveBeenLastCalledWith("app");
	} finally {
		await act(async () => root.unmount());
		host.remove();
		vi.useRealTimers();
		Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
	}
});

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

it.each(["ready", "failed"])("shows planning preparation immediately, then handles setup being %s", async (outcome) => {
	vi.useFakeTimers();
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const onOpen = vi.fn();
	vi.mocked(api.tasks).mockResolvedValue([
		{ id: "trip-expenses", title: "Trip expenses", split: "pilot", variants: [], scripted: false },
	]);
	let resolve!: (run: Awaited<ReturnType<typeof api.startRun>>) => void;
	let reject!: (error: Error) => void;
	vi.mocked(api.startRun).mockImplementation(
		() =>
			new Promise((done, fail) => {
				resolve = done;
				reject = fail;
			}),
	);
	try {
		await act(async () => root.render(createElement(Home, { onOpen, study: true })));
		await act(async () =>
			host.querySelector("form")?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
		);
		expect(host.querySelector("h1")?.textContent).toBe("Planning: Trip expenses");
		expect(host.querySelector('[role="status"]')?.textContent).toContain("Preparing");
		expect(host.querySelector("form")).toBeNull();
		expect(onOpen).not.toHaveBeenCalled();
		const polls = vi.mocked(api.runs).mock.calls.length;
		await act(async () => vi.advanceTimersByTime(15_000));
		expect(api.runs).toHaveBeenCalledTimes(polls);
		expect(api.startRun).toHaveBeenCalledTimes(1);
		if (outcome === "ready") {
			await act(async () =>
				resolve({
					runId: "new-run",
					taskId: "trip-expenses",
					model: "test/model",
					startedAt: 1,
					live: true,
					status: "running",
				}),
			);
			expect(onOpen).toHaveBeenCalledWith("new-run");
		} else {
			await act(async () => reject(new Error("Agent setup failed")));
			expect(host.querySelector("form")).not.toBeNull();
			expect(host.querySelector('[role="alert"]')?.textContent).toContain("Agent setup failed");
			expect((host.querySelector('[aria-label="Task"]') as HTMLSelectElement).value).toBe("trip-expenses");
			expect(onOpen).not.toHaveBeenCalled();
		}
	} finally {
		await act(async () => root.unmount());
		host.remove();
		vi.useRealTimers();
		Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
	}
});
