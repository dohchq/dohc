// Leaves a page's WebRTC constructors undefined, for good: Chromium sends
// WebRTC traffic past connect-src and the network hooks.
export const BLOCK_WEBRTC_SCRIPT = `(() => {
  for (const name of [
    "RTCPeerConnection",
    "webkitRTCPeerConnection",
    "mozRTCPeerConnection",
    "RTCDataChannel",
    "RTCSessionDescription",
    "RTCIceCandidate",
    "RTCIceTransport",
    "RTCSctpTransport",
  ]) {
    if (name in globalThis) {
      try {
        Object.defineProperty(globalThis, name, {
          value: undefined,
          writable: false,
          configurable: false,
          enumerable: false,
        });
      } catch {}
    }
  }
})();`;
