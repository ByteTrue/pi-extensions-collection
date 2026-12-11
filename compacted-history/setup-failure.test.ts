import { describe, expect, it, vi } from "vitest";

// The download is the one path that leaves the machine, so it is the one that fails in ways no
// fixture can reproduce. Mocking it keeps the failure deterministic without adding a seam to the
// extension: everything else is the real module.
vi.mock("./local-model.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./local-model.js")>()),
	loadQuantizedEmbedder: async () => {
		throw new Error("network unreachable");
	},
}));

const { registerCompactedHistory, SETUP_COMMAND } = await import("./compacted-history.js");

describe("setup failure", () => {
	it("reports a failed download instead of throwing at the user", async () => {
		const commands: Record<string, { handler: (...args: any[]) => Promise<void> }> = {};
		registerCompactedHistory(
			{
				on() {},
				registerTool() {},
				registerCommand(name: string, command: any) {
					commands[name] = command;
				},
			} as any,
			{ files: { read: () => undefined, write: () => {} } },
		);

		const notes: { message: string; kind: string }[] = [];
		const ctx = {
			ui: { notify: (message: string, kind: string) => notes.push({ message, kind }) },
			sessionManager: { getSessionFile: () => "/sessions/setup.jsonl", getSessionId: () => "setup" },
		};

		await commands[SETUP_COMMAND]!.handler("", ctx);

		expect(notes).toEqual([
			{ message: "Downloading the semantic model. This can take a few minutes.", kind: "info" },
			{ message: "Could not download the semantic model: network unreachable", kind: "error" },
		]);
	});
});
