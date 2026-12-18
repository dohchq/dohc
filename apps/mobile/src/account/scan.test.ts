import { phoneConnectCode } from "@dohc/workspace-contracts/phone-connect";
import { describe, expect, it } from "vitest";
import { cameraAccess, readScannedCode, scanReader, type CameraPermission } from "./scan";

const read = (text: string) => readScannedCode(text, { developmentServer: false });

describe("readScannedCode", () => {
  it("reads the code a computer makes for its server", () => {
    for (const server of [
      "https://dohc.example.com",
      "https://dohc.example.com/",
      "https://dohc.example.com:8443",
    ]) {
      expect(read(phoneConnectCode(server))).toEqual({ origin: new URL(server).origin });
    }
    expect(phoneConnectCode("https://dohc.example.com/")).toBe("https://dohc.example.com");
  });

  it("refuses a code that holds more than an origin", () => {
    for (const text of [
      "https://dohc.example.com/device",
      "https://dohc.example.com/device?user_code=ABCD-EFGH",
      "https://dohc.example.com/?code=1",
      "https://dohc.example.com/#token",
      "https://me:secret@dohc.example.com",
    ])
      expect(read(text)).toEqual({ problem: "invalid" });
  });

  it("refuses text without a scheme, such as a sign-in code, that a typed address would take", () => {
    for (const text of [
      "ABCD-EFGH",
      "dohc.example.com",
      "dohc",
      "123456",
      "",
      "   ",
      "ftp://dohc.example.com",
      "dohc://open",
      "not a server",
    ]) {
      expect(read(text)).toEqual({ problem: "invalid" });
    }
  });
});

describe("scanReader", () => {
  it("takes the first code with a server address, and nothing after it", () => {
    const scan = scanReader({ developmentServer: false });
    expect(scan("https://other.example.com/path")).toEqual({ problem: "invalid" });
    expect(scan("ABCD-EFGH")).toEqual({ problem: "invalid" });
    expect(scan("https://dohc.example.com")).toEqual({ origin: "https://dohc.example.com" });
    expect(scan("https://dohc.example.com")).toBeNull();
    expect(scan("https://other.example.com")).toBeNull();
    expect(scan("junk")).toBeNull();
  });
});

describe("cameraAccess", () => {
  function permissions(current: CameraPermission, answer: CameraPermission) {
    const asked: string[] = [];
    return {
      asked,
      get: async () => {
        asked.push("get");
        return current;
      },
      request: async () => {
        asked.push("request");
        return answer;
      },
    };
  }
  const granted = { granted: true, canAskAgain: true };
  const undecided = { granted: false, canAskAgain: true };
  const refused = { granted: false, canAskAgain: false };

  it("asks while the phone may, and follows the answer", async () => {
    expect(await cameraAccess(permissions(undecided, granted))).toBe("granted");
    const camera = permissions(undecided, refused);
    expect(await cameraAccess(camera)).toBe("denied");
    expect(camera.asked).toEqual(["get", "request"]);
  });
});
