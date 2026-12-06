import { afterEach, describe, expect, it, vi } from "vitest";

const alertMock = vi.fn();
const openURLMock = vi.fn(() => Promise.resolve());

vi.mock("react-native", () => ({
  Alert: { alert: alertMock },
  Linking: { openURL: openURLMock },
  Platform: { OS: "android" },
}));

describe("offerLink", () => {
  afterEach(() => {
    alertMock.mockReset();
    openURLMock.mockReset();
    vi.resetModules();
  });

  it("marks the Android alert cancelable and resets its single-dialog guard on dismiss", async () => {
    const { offerLink } = await import("./offerLink");
    offerLink("https://example.com/docs");
    // Second call while open is ignored.
    offerLink("https://example.com/second");
    expect(alertMock).toHaveBeenCalledTimes(1);

    const [title, message, , options] = alertMock.mock.calls[0]!;
    expect(title).toBe("Open link?");
    expect(message).toBe("example.com");
    expect(options).toMatchObject({ cancelable: true });
    expect(typeof options.onDismiss).toBe("function");

    // Hardware Back / outside tap invokes onDismiss, unlocking subsequent links.
    options.onDismiss();
    offerLink("https://example.com/third");
    expect(alertMock).toHaveBeenCalledTimes(2);
  });
});
