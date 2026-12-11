import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { SignalingMessage } from "@niocast/shared";
import { WebRtcManager, type WebRtcCallbacks } from "../src/core/webrtc.ts";
import type { SignalingClient } from "../src/core/signaling.ts";

const offer = { type: "offer", sdp: "v=0\r\no=- 123 1 IN IP4 127.0.0.1" } as const;
const candidate = "candidate:1 1 udp 1 192.168.1.10 5000 typ host";

function setup(t: TestContext) {
  const timers = new Map<number, () => void>();
  const sent: SignalingMessage[] = [];
  const failures: string[] = [];
  let id = 0;
  let channelsReady = 0;
  let failAnswer = false;
  const peers: Peer[] = [];

  class Peer {
    connectionState = "new";
    iceConnectionState = "new";
    signalingState = "stable";
    localDescription?: { type: string; sdp: string };
    onicecandidate?: (event: { candidate: RTCIceCandidate | null }) => void;
    oniceconnectionstatechange?: () => void;
    ondatachannel?: (event: { channel: object }) => void;
    candidates: unknown[] = [];
    constructor() { peers.push(this); }
    async setRemoteDescription() {}
    async createAnswer() { return { type: "answer", sdp: "v=0" }; }
    async setLocalDescription(answer: { type: string; sdp: string }) {
      this.localDescription = answer;
    }
    async addIceCandidate(ice: unknown) { this.candidates.push(ice); }
    async getStats() { return new Map(); }
    close() {}
  }

  const globals = {
    window: {
      setTimeout: (callback: () => void) => (timers.set(++id, callback), id),
      setInterval: () => 0,
    },
    RTCPeerConnection: Peer,
    RTCIceCandidate: class { constructor(_init: object) {} },
  };
  for (const [key, value] of Object.entries(globals)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, key, original);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  t.mock.method(globalThis, "clearTimeout", (timer: number) => timers.delete(timer));
  const manager = new WebRtcManager({
    send(message: SignalingMessage) {
      sent.push(message);
      return !(failAnswer && message.type === "answer");
    },
  } as SignalingClient, {
    onConnectionStateChange() {},
    onFatalDisconnect: (reason) => failures.push(reason),
    onChannelsReady: () => { channelsReady++; },
    getActiveSlotSnapshots: () => [],
  } as Partial<WebRtcCallbacks> as WebRtcCallbacks);
  t.after(() => manager.close());

  return {
    manager,
    peers,
    sent,
    timers,
    failures,
    ready: () => channelsReady,
    failAnswer: () => { failAnswer = true; },
    start() {
      assert.equal(manager.requestNegotiation(false), true);
      const message = sent.at(-1);
      assert.ok(message?.type === "command" && message.negotiationId);
      return message.negotiationId;
    },
  };
}

test("a failed Answer send ends the attempt and late signals cannot leak into its retry", async (t) => {
  const h = setup(t);
  const previous = h.start();
  h.failAnswer();
  await h.manager.handleSignal({ ...offer, negotiationId: previous });
  assert.match(h.failures[0], /应答发送失败/);
  assert.equal(h.timers.size, 0);

  const current = h.start();
  assert.notEqual(previous, current);
  await h.manager.handleSignal({ ...offer, negotiationId: previous });
  await h.manager.handleSignal({ type: "candidate", candidate, negotiationId: previous });
  await h.manager.handleSignal({ type: "candidate", candidate, negotiationId: current });
  await h.manager.handleSignal({ ...offer, negotiationId: current });
  assert.equal(h.peers.length, 2);
  assert.equal(h.peers[1].candidates.length, 1);
  assert.equal(h.sent.filter((message) => message.type === "answer").length, 2);
});

test("ICE connected retains the watchdog until both channels open, then waits for a drawn frame", async (t) => {
  const h = setup(t);
  const negotiationId = h.start();
  await h.manager.handleSignal({ ...offer, negotiationId });
  const peer = h.peers[0];
  peer.iceConnectionState = "connected";
  peer.oniceconnectionstatechange?.();
  assert.equal(h.ready(), 0);
  assert.equal(h.manager.isTransportHealthy(), false);
  assert.equal(h.timers.size, 1);
  const channelWatchdog = [...h.timers.keys()][0];
  peer.ondatachannel?.({ channel: { label: "nc.control", readyState: "open" } });
  assert.equal(h.ready(), 0);
  peer.ondatachannel?.({ channel: { label: "nc.video.0", readyState: "open" } });
  assert.equal(h.ready(), 1);
  assert.equal(h.manager.isTransportHealthy(), true);
  assert.equal(h.timers.has(channelWatchdog), false);
  assert.equal(h.timers.size, 1);
  h.manager.onVideoFrameRendered();
  assert.equal(h.timers.size, 0);
});

test("local TCP host candidates are deferred behind UDP and flushed only if UDP has not connected", async (t) => {
  const h = setup(t);
  const negotiationId = h.start();
  await h.manager.handleSignal({ ...offer, negotiationId });
  const peer = h.peers[0];

  const udpCand = {
    candidate: "candidate:1 1 udp 2122260223 172.20.41.14 50000 typ host",
    sdpMid: "0",
    sdpMLineIndex: 0,
  } as RTCIceCandidate;
  const tcpCand = {
    candidate: "candidate:2 1 tcp 1518280447 172.20.41.14 9 typ host tcptype active",
    sdpMid: "0",
    sdpMLineIndex: 0,
  } as RTCIceCandidate;

  peer.onicecandidate?.({ candidate: udpCand });
  peer.onicecandidate?.({ candidate: tcpCand });

  const sentCandidates = () =>
    h.sent.filter((m): m is Extract<SignalingMessage, { type: "candidate" }> => m.type === "candidate");
  assert.equal(sentCandidates().length, 1);
  assert.match(sentCandidates()[0].candidate ?? "", /\budp\b/);

  // Watchdog + TCP fallback timer are both armed
  assert.equal(h.timers.size, 2);
  const tcpFallbackTimerId = [...h.timers.keys()][1];
  h.timers.get(tcpFallbackTimerId)?.();
  h.timers.delete(tcpFallbackTimerId);

  assert.equal(sentCandidates().length, 2);
  assert.match(sentCandidates()[1].candidate ?? "", /\btcp\b/);
});
