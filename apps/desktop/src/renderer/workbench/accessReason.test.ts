import { expect, it } from "vitest";
import { serverName } from "./accessReason";

it("names dohc Drive, and any other server by its host", () => {
  expect(serverName("https://drive.dohc.computer")).toBe("dohc Drive");
  expect(serverName("https://dohc.example.test:8443")).toBe("dohc.example.test:8443");
});
