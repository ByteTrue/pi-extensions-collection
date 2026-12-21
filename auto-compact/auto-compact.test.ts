import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import autoCompactDefault, { COMPACT_AT_TOKENS, registerAutoCompact, shouldCompact } from "./auto-compact.js";

type Usage = { tokens: number | null; contextWindow: number };
type CompactCall = { onComplete?: () => void; onError?: (error: Error) => void };
type HarnessOptions = { idle?: boolean; onCompact?: (call: CompactCall) => void };

function afterDelay(action: () => void): void {
	setTimeout(action, 5);
}

function harness(usage?: Usage, options?: HarnessOptions) {
	const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
	const compactCalls: CompactCall[] = [];
	const pi = {
		on(event: string, handler: (event: unknown, ctx: unknown) => unknown) {
			handlers[event] = handler;
		},
	} as unknown as ExtensionAPI;
	registerAutoCompact(pi);
	const ctx = {
		isIdle: () => options?.idle ?? true,
		getContextUsage: () => usage,
		compact: (call: CompactCall) => {
			compactCalls.push(call);
			options?.onCompact?.(call);
		},
	};
	return { handlers, compactCalls, ctx };
}

describe("shouldCompact", () => {
	it("compacts past the threshold only for large-window models", () => {
		expect(shouldCompact({ tokens: COMPACT_AT_TOKENS + 1, contextWindow: COMPACT_AT_TOKENS + 1 })).toBe(true);
	});

	it("leaves small-window models on Pi's own policy", () => {
		expect(shouldCompact({ tokens: COMPACT_AT_TOKENS + 1, contextWindow: COMPACT_AT_TOKENS })).toBe(false);
		expect(shouldCompact({ tokens: COMPACT_AT_TOKENS + 1, contextWindow: 200_000 })).toBe(false);
	});

	it("does not compact at or below the threshold", () => {
		expect(shouldCompact({ tokens: COMPACT_AT_TOKENS, contextWindow: 1_000_000 })).toBe(false);
		expect(shouldCompact({ tokens: 1_000, contextWindow: 1_000_000 })).toBe(false);
	});

	it("treats unknown token counts as no signal", () => {
		expect(shouldCompact({ tokens: null, contextWindow: 1_000_000 })).toBe(false);
	});
});

describe("input", () => {
	it("compacts once usage passes the threshold on an idle large-window model and awaits completion", async () => {
		let settled = false;
		const { handlers, compactCalls, ctx } = harness(
			{ tokens: COMPACT_AT_TOKENS + 5_000, contextWindow: 1_000_000 },
			{
				onCompact: (call) => {
					afterDelay(() => {
						settled = true;
						call.onComplete?.();
					});
				},
			},
		);
		await handlers["input"]?.({}, ctx);
		expect(compactCalls).toHaveLength(1);
		expect(settled).toBe(true);
		expect(typeof compactCalls[0]?.onError).toBe("function");
	});

	it("does not compact for mid-stream steering or follow-up input", async () => {
		for (const streamingBehavior of ["steer", "followUp"]) {
			const { handlers, compactCalls, ctx } = harness({ tokens: COMPACT_AT_TOKENS + 5_000, contextWindow: 1_000_000 });
			await handlers["input"]?.({ streamingBehavior }, ctx);
			expect(compactCalls).toHaveLength(0);
		}
	});

	it("does not compact while the session is not idle", async () => {
		const { handlers, compactCalls, ctx } = harness(
			{ tokens: COMPACT_AT_TOKENS + 5_000, contextWindow: 1_000_000 },
			{ idle: false },
		);
		await handlers["input"]?.({}, ctx);
		expect(compactCalls).toHaveLength(0);
	});

	it("lets the prompt continue when the host reports a compaction failure", async () => {
		// ctx.compact is fire-and-forget; without resolving on the error callback the arriving
		// prompt (and a --print or RPC run) would wait for a summary that will never be written.
		const errors: string[] = [];
		const spy = vi.spyOn(console, "error").mockImplementation((line: unknown) => {
			errors.push(String(line));
		});
		try {
			const { handlers, ctx } = harness(
				{ tokens: COMPACT_AT_TOKENS + 5_000, contextWindow: 1_000_000 },
				{ onCompact: (call) => afterDelay(() => call.onError?.(new Error("provider refused"))) },
			);

			await expect(handlers["input"]?.({}, ctx)).resolves.toBeUndefined();
			expect(errors.join("\n")).toContain("compaction failed: provider refused");
		} finally {
			spy.mockRestore();
		}
	});

	it("does not compact below the threshold, on small windows, or without usage", () => {
		const below = harness({ tokens: 1_000, contextWindow: 1_000_000 });
		below.handlers["input"]?.({}, below.ctx);
		expect(below.compactCalls).toHaveLength(0);

		const small = harness({ tokens: COMPACT_AT_TOKENS + 5_000, contextWindow: 200_000 });
		small.handlers["input"]?.({}, small.ctx);
		expect(small.compactCalls).toHaveLength(0);

		const none = harness();
		none.handlers["input"]?.({}, none.ctx);
		expect(none.compactCalls).toHaveLength(0);
	});
});

describe("module surface", () => {
	it("default export registers only input, so custom-turn and automatic-continuation runs cannot trigger it", () => {
		const handlers: Record<string, unknown> = {};
		const pi = {
			on: (event: string, handler: unknown) => {
				handlers[event] = handler;
			},
		} as unknown as ExtensionAPI;
		autoCompactDefault(pi);
		expect(Object.keys(handlers)).toEqual(["input"]);
	});
});
