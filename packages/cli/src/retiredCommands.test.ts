import { expect, it, vi } from "vitest";
import { executeCli } from "./index";

it("answers the retired direct command as an unknown command without asking the app", async () => {
  const request = vi.fn();
  for (const argv of [["direct"], ["direct", "list"], ["direct", "send", "conv_1", "hi"]]) {
    const result = await executeCli({ argv, cwd: "/anywhere", env: {}, request });
    expect(result).toEqual({
      exitCode: 1,
      stdout: "",
      stderr: expect.stringMatching(/^dohc: unknown command 'direct'; .*dohc --help\n?$/u),
    });
  }
  expect(request).not.toHaveBeenCalled();
});
