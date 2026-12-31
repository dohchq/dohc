// WebRTC can send outside connect-src even with all media permissions denied.
for (const key of [
  "RTCPeerConnection",
  "webkitRTCPeerConnection",
  "RTCIceGatherer",
  "RTCIceTransport",
  "RTCSctpTransport",
]) {
  if (key in globalThis)
    Object.defineProperty(globalThis, key, {
      value: undefined,
      writable: false,
      configurable: false,
    });
}
