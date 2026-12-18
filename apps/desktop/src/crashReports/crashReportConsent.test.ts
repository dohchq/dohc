import { describe, expect, it } from "vitest";
import { confirmCrashReportSend } from "./crashReportConsent";

const REQUEST = { host: "reports.example.test", text: "dohc crash report\n\nProcess: main" };

function answering(...responses: number[]) {
  const asked: {
    message: string;
    detail: string;
    buttons: string[];
    defaultId: number;
    cancelId: number;
  }[] = [];
  const opened: string[] = [];
  return {
    asked,
    opened,
    deps: {
      showMessageBox: async (options: (typeof asked)[number]) => {
        asked.push(options);
        return { response: responses.shift() ?? 2 };
      },
      openText: async (text: string) => {
        opened.push(text);
      },
    },
  };
}

describe("main's crash report dialog", () => {
  it("opens the exact text, asks again, and sends only on Send report", async () => {
    const dialog = answering(1, 0);
    expect(await confirmCrashReportSend(dialog.deps, REQUEST)).toBe(true);
    expect(dialog.opened).toEqual([REQUEST.text]);
    expect(dialog.asked).toHaveLength(2);
  });
});
