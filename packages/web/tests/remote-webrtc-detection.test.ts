// @vitest-environment jsdom
import { expect, it } from "vitest";

// livekit-client restores `RTCPeerConnection` from the webkit name when it loads. The relay check must give the same answer,
// or a client would use LiveKit and the relay for the same decision. This file is separate: the restore runs once, at load.
it("reports WebRTC when only the webkit name is left, as livekit-client does", async () => {
  class WebkitPeerConnection {}
  Object.assign(window, { RTCPeerConnection: null, webkitRTCPeerConnection: WebkitPeerConnection });
  Object.defineProperty(navigator, "webkitGetUserMedia", { value: () => undefined, configurable: true });
  Object.defineProperty(navigator, "userAgent", { value: "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36", configurable: true });
  const { isWebRtcAvailable } = await import("@/lib/remote/ws-video-viewer");
  expect(window.RTCPeerConnection).toBe(WebkitPeerConnection);
  expect(isWebRtcAvailable()).toBe(true);
});
