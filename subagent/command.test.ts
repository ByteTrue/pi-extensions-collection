import { describe, it, expect, vi } from "vitest";
import { runSubagentCommand, SUBAGENT_GUIDE_PROMPT } from "./subagent.js";

describe("runSubagentCommand", () => {
  it("sends the guide prompt as a user message", async () => {
    const sendUserMessage = vi.fn();
    await runSubagentCommand({ sendUserMessage }, "");
    expect(sendUserMessage).toHaveBeenCalledWith(SUBAGENT_GUIDE_PROMPT);
  });

  it("appends user arguments to the guide prompt", async () => {
    const sendUserMessage = vi.fn();
    await runSubagentCommand({ sendUserMessage }, "  create a reviewer role  ");
    expect(sendUserMessage).toHaveBeenCalledWith(
      `${SUBAGENT_GUIDE_PROMPT}\n\nUser request: create a reviewer role`,
    );
  });
});
