import { expect, it } from "vitest";
import { parseNamedLiveBrowserLimits } from "@dohc/ydoc-projection/named-live-browser-transport";
import { parseNamedLiveConfig } from "./namedLiveConfig";
import { parseNamedLiveBrowserHttpLimits } from "./namedLiveBrowserHttp";
import { parseNativeLiveSyncConfig } from "./liveSyncConfig";
import { parseServiceActivationConfig } from "./serviceActivationDriver";
import { selfHostLiveProfile } from "./selfHostLiveProfile";
import { parseLiveGatewayLimits } from "../../share-web/src/liveGateway";
import { parseNamedLiveBrowserClientLimits } from "../../share-web/src/namedLiveBrowserClient";

it("uses mutually compatible browser, relay, native and owner limits", () => {
  const profile = selfHostLiveProfile();
  const relay = parseNamedLiveConfig(profile.namedLive);
  const editor = parseNamedLiveBrowserLimits(profile.editor);
  const gateway = parseLiveGatewayLimits(profile.gateway);
  expect(parseNamedLiveBrowserHttpLimits(profile.browserSessions)).toEqual(profile.browserSessions);
  expect(parseNamedLiveBrowserClientLimits(profile.requests)).toEqual(profile.requests);
  expect(editor.provider.frames.receive.maxFrameBytes).toBeLessThanOrEqual(gateway.maxFrameBytes);
  expect(gateway.maxFrameBytes).toBeLessThanOrEqual(relay.frames.receive.maxFrameBytes);
  expect(
    parseNativeLiveSyncConfig(profile.service.sync, profile.service.ingress.aggregateBytes),
  ).toEqual(profile.service.sync);
  expect(
    parseServiceActivationConfig({
      ...profile.service.activation,
      targets: [{ workspaceId: "workspace", path: "doc.md" }],
    }),
  ).toMatchObject({ maxCaptureBytes: profile.service.activation.maxCaptureBytes });
  expect(profile.service.activation.maxCaptureBytes).toBeLessThanOrEqual(
    profile.nativeIngress.sync.policy.maxOutputBytes,
  );
});
