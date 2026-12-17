import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { NetworkMismatchPayload, SignalingMessage } from "@castman/shared";
import {
  MAX_FAST_ICE_REROLLS,
  NEGOTIATION_RECEIPT_TIMEOUT_MS,
  NIO_PREROLL_BATCH_SIZE,
  NIO_PREROLL_MAX_BATCHES,
  NIO_PREROLL_MAX_DURATION_MS,
  WebRtcManager,
  type WebRtcCallbacks,
} from "../src/core/webrtc.ts";
import type { PhonePresenceState } from "../src/core/phonePresence.ts";
import { MAX_INITIAL_CONNECT_RETRIES } from "../src/core/connectionPolicy.ts";
import type { SignalingClient } from "../src/core/signaling.ts";

const offer = { type: "offer", sdp: "v=0\r\no=- 123 1 IN IP4 127.0.0.1" } as const;
const candidate = "candidate:1 1 udp 1 192.168.1.10 5000 typ host";

function setup(t: TestContext) {
  const timers = new Map<number, { delay: number; callback: () => void }>();
  const sent: SignalingMessage[] = [];
  const failures: string[] = [];
  const mismatches: NetworkMismatchPayload[] = [];
  const retries: Array<{ attempt: number; maxAttempts: number; reason: string }> = [];
  let id = 0;
  let channelsReady = 0;
  let failAnswer = false;
  let repairs = 0;
  let online = true;
  let signalingConnected = true;
  let phonePresence: PhonePresenceState = "online";
  let mockStats: Map<string, Record<string, unknown>> = new Map();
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
    async getStats() { return mockStats; }
    close() {}
  }

  const globals = {
    window: {
      setTimeout: (callback: () => void, delay = 0) => (timers.set(++id, { delay, callback }), id),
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
    repairSession() { repairs++; return true; },
    isActive() { return true; },
    send(message: SignalingMessage) {
      sent.push(message);
      return !(failAnswer && message.type === "answer");
    },
    isConnected() {
      return signalingConnected;
    },
    getPhonePresenceState() {
      return phonePresence;
    },
  } as Partial<SignalingClient> as SignalingClient, {
    onConnectionStateChange() {},
    onFatalDisconnect: (reason) => failures.push(reason),
    onNetworkMismatch: (payload) => mismatches.push(payload),
    onConnectRetry: (info) => retries.push(info),
    canRenegotiateViaSignaling: () => online,
    onChannelsReady: () => { channelsReady++; },
    getActiveSlotSnapshots: () => [],
  } as Partial<WebRtcCallbacks> as WebRtcCallbacks);
  t.after(() => manager.close());

  return {
    manager,
    repairs: () => repairs,
    setOnline: (value: boolean) => { online = value; },
    setSignalingConnected: (value: boolean) => { signalingConnected = value; },
    setPhonePresence: (state: PhonePresenceState) => {
      phonePresence = state;
      manager.notifyPhonePresence(state);
    },
    peers,
    sent,
    timers,
    failures,
    mismatches,
    retries,
    ready: () => channelsReady,
    failAnswer: () => { failAnswer = true; },
    setMockStats: (stats: Map<string, Record<string, unknown>>) => { mockStats = stats; },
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

test("ICE connected retains the watchdog until both channels open, then arms on demand when a slot starts", async (t) => {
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
  // Idle launcher pad starts with zero running slots, so no first-frame timer is armed yet
  assert.equal(h.timers.size, 0);
  h.manager.armFirstFrameWatchdog();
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

  // Watchdog + fast ICE re-roll + TCP fallback timers are armed
  const tcpEntry = [...h.timers.entries()].find(([, entry]) => entry.delay === 1500);
  assert.ok(tcpEntry);
  tcpEntry[1].callback();
  h.timers.delete(tcpEntry[0]);

  assert.equal(sentCandidates().length, 2);
  assert.match(sentCandidates()[1].candidate ?? "", /\btcp\b/);
});

test("fast ICE re-roll creates a fresh negotiation when outbound STUN gets 0 responses", async (t) => {
  const h = setup(t);
  const negotiationId = h.start();
  await h.manager.handleSignal({ ...offer, negotiationId });
  const peer = h.peers[0];

  h.setMockStats(new Map([
    ["pair-1", { type: "candidate-pair", requestsSent: 5, responsesReceived: 0, requestsReceived: 0 }],
  ]));

  peer.onicecandidate?.({
    candidate: {
      candidate: "candidate:1 1 udp 2122260223 192.168.205.116 41960 typ host",
      sdpMid: "0",
      sdpMLineIndex: 0,
    } as RTCIceCandidate,
  });

  const rerollEntry = [...h.timers.entries()].find(([, entry]) => entry.delay === 2800);
  assert.ok(rerollEntry);
  rerollEntry[1].callback();
  h.timers.delete(rerollEntry[0]);
  await new Promise((resolve) => setTimeout(resolve, 0));

  const negotiateMsgs = h.sent.filter(
    (m) => m.type === "command" && m.cmdType === "session.negotiate",
  );
  assert.equal(negotiateMsgs.length, 2);
  assert.equal(
    (negotiateMsgs[1] as Extract<SignalingMessage, { type: "command" }>).payload?.iceRestart,
    false,
  );
});

test("initial connect failure auto-retries up to limit, then surfaces mismatch and leaves zero timers", async (t) => {
  const h = setup(t);

  for (let i = 0; i <= MAX_INITIAL_CONNECT_RETRIES; i++) {
    const negId = i === 0
      ? h.start()
      : (() => {
          const negotiateMsgs = h.sent.filter(
            (m): m is Extract<SignalingMessage, { type: "command" }> =>
              m.type === "command" && m.cmdType === "session.negotiate",
          );
          return negotiateMsgs.at(-1)!.negotiationId!;
        })();

    await h.manager.handleSignal({ ...offer, negotiationId: negId });
    const peer = h.peers.at(-1)!;
    peer.connectionState = "failed";
    peer.iceConnectionState = "failed";
    peer.oniceconnectionstatechange?.();

    if (i < MAX_INITIAL_CONNECT_RETRIES) {
      assert.equal(h.mismatches.length, 0, "error UI must not fire while auto-retrying");
      assert.equal(h.retries.length, i + 1);
      const retryTimer = [...h.timers.entries()].find(([, entry]) => entry.delay < 5000);
      assert.ok(retryTimer, "expected scheduled initial retry timer");
      h.timers.delete(retryTimer[0]);
      retryTimer[1].callback();
    } else {
      assert.equal(h.mismatches.length, 1, "mismatch error must surface once retries exhaust");
      assert.equal(h.retries.length, MAX_INITIAL_CONNECT_RETRIES);
      assert.equal(h.timers.size, 0, "no background retry timers may remain after error");
    }
  }
});

test("non-retryable remote network.mismatch stops immediately with zero retries and zero timers", async (t) => {
  const h = setup(t);
  const negotiationId = h.start();
  await h.manager.handleSignal({ ...offer, negotiationId });

  h.manager.handleRemoteNetworkMismatch({
    reason: "no_wifi",
    detail: "手机未连接热点",
  });

  assert.equal(h.retries.length, 0);
  assert.equal(h.mismatches.length, 1);
  assert.equal(h.mismatches[0].reason, "no_wifi");
  assert.equal(h.timers.size, 0);
});

test("lost negotiation receipt waits for presence, ignores stale receipts and retries with a fresh id", (t) => {
  assert.equal(NEGOTIATION_RECEIPT_TIMEOUT_MS, 6_000);
  const h = setup(t);
  const run = (delay: number) => {
    const timer = [...h.timers].find(([, entry]) => entry.delay === delay);
    assert.ok(timer);
    h.timers.delete(timer[0]);
    timer[1].callback();
  };
  const first = h.start();
  h.manager.acknowledgeNegotiation("other-attempt");
  h.setOnline(false);
  run(NEGOTIATION_RECEIPT_TIMEOUT_MS);
  assert.equal(h.repairs(), 1);
  run(1200);
  assert.equal(h.sent.length, 1);
  h.setOnline(true);
  run(500);
  const second = h.sent.at(-1);
  assert.ok(second?.type === "command" && second.negotiationId !== first);
  h.manager.acknowledgeNegotiation(first);
  assert.ok([...h.timers.values()].some(e => e.delay === NEGOTIATION_RECEIPT_TIMEOUT_MS));
  h.manager.acknowledgeNegotiation(second.negotiationId);
  assert.deepEqual([...h.timers.values()].map(e => e.delay), [10000]);
  h.manager.close();
  assert.equal(h.timers.size, 0);
});

test("phone dropping offline/checking skips repairSession on receipt timeout and re-negotiates immediately on peer.online", (t) => {
  const h = setup(t);
  const first = h.start();

  // Phone restarts (drops offline, then comes back online while Web is negotiating)
  h.setOnline(false);
  h.setPhonePresence("offline");

  // Even if receipt timer fires before phone reconnects, repairSession must NOT kick new sockets
  const receiptTimer = [...h.timers].find(([, entry]) => entry.delay === NEGOTIATION_RECEIPT_TIMEOUT_MS);
  assert.ok(receiptTimer);
  h.timers.delete(receiptTimer[0]);
  receiptTimer[1].callback();
  assert.equal(h.repairs(), 0);

  // When phone reconnects online, Web immediately emits a fresh session.negotiate
  h.setOnline(true);
  h.setPhonePresence("online");
  const negotiateMsgs = h.sent.filter(
    (m): m is Extract<SignalingMessage, { type: "command" }> =>
      m.type === "command" && m.cmdType === "session.negotiate",
  );
  assert.equal(negotiateMsgs.length, 2);
  assert.notEqual(negotiateMsgs[1].negotiationId, first);
});

test("repairSession is skipped when phone presence is checking or signaling is disconnected", (t) => {
  const h = setup(t);
  h.start();
  h.setPhonePresence("checking");
  const receiptTimer = [...h.timers].find(([, entry]) => entry.delay === NEGOTIATION_RECEIPT_TIMEOUT_MS);
  assert.ok(receiptTimer);
  h.timers.delete(receiptTimer[0]);
  receiptTimer[1].callback();
  assert.equal(h.repairs(), 0);
});

test("connect watchdog retries when no offer arrives then stops cleanly with zero timers", async (t) => {
  const h = setup(t);
  h.start();

  for (let i = 0; i <= MAX_INITIAL_CONNECT_RETRIES; i++) {
    const watchdog = [...h.timers.entries()].find(([, entry]) => entry.delay === 10_000);
    assert.ok(watchdog, `expected 10s watchdog on attempt ${i}`);
    h.timers.delete(watchdog[0]);
    watchdog[1].callback();

    if (i < MAX_INITIAL_CONNECT_RETRIES) {
      assert.equal(h.failures.length, 0);
      assert.equal(h.retries.length, i + 1);
      const retryTimer = [...h.timers.entries()].find(([, entry]) => entry.delay < 5000);
      assert.ok(retryTimer);
      h.timers.delete(retryTimer[0]);
      retryTimer[1].callback();
    } else {
      assert.equal(h.failures.length, 1);
      assert.equal(h.timers.size, 0);
    }
  }
});

test("NIO UDP pre-roll and fast ICE re-roll limits match widened budget and stop cleanly after re-roll failure", async (t) => {
  assert.equal(MAX_FAST_ICE_REROLLS, 6);
  assert.equal(NIO_PREROLL_BATCH_SIZE, 8);
  assert.equal(NIO_PREROLL_MAX_BATCHES, 50);
  assert.equal(NIO_PREROLL_MAX_DURATION_MS, 2_800);

  const h = setup(t);
  const firstNegId = h.start();
  await h.manager.handleSignal({ ...offer, negotiationId: firstNegId });
  const peer1 = h.peers[0];

  h.setMockStats(new Map([
    ["pair-1", { type: "candidate-pair", requestsSent: 4, responsesReceived: 0, requestsReceived: 0 }],
  ]));
  peer1.onicecandidate?.({
    candidate: {
      candidate: "candidate:1 1 udp 2122260223 192.168.205.116 41960 typ host",
      sdpMid: "0",
      sdpMLineIndex: 0,
    } as RTCIceCandidate,
  });

  const rerollEntry = [...h.timers.entries()].find(([, entry]) => entry.delay === 2800);
  assert.ok(rerollEntry);
  rerollEntry[1].callback();
  h.timers.delete(rerollEntry[0]);
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.equal(h.retries.length, 1);
  assert.equal(h.retries[0].maxAttempts, MAX_FAST_ICE_REROLLS);

  const secondNeg = h.sent.filter(
    (m): m is Extract<SignalingMessage, { type: "command" }> =>
      m.type === "command" && m.cmdType === "session.negotiate",
  ).at(-1)!;
  await h.manager.handleSignal({ ...offer, negotiationId: secondNeg.negotiationId });
  const peer2 = h.peers.at(-1)!;
  peer2.connectionState = "failed";
  peer2.iceConnectionState = "failed";
  peer2.oniceconnectionstatechange?.();

  assert.equal(h.mismatches.length, 1);
  assert.equal(h.timers.size, 0);
});

test("live ICE restart prefers negotiated LAN signaling and falls back with a fresh ID", async (t) => {
  const h = setup(t);
  const id = h.start();
  await h.manager.handleSignal({ ...offer, negotiationId: id });
  const peer = h.peers[0];
  peer.iceConnectionState = "connected";
  peer.oniceconnectionstatechange?.();
  const local: string[] = [];
  const channel = {
    label: "nc.control", readyState: "open",
    send: (raw: string) => local.push(raw),
    onmessage: (_event: { data: string }) => {},
  };
  peer.ondatachannel?.({ channel });
  peer.ondatachannel?.({ channel: { label: "nc.video.0", readyState: "open" } });
  channel.onmessage({ data: JSON.stringify({ cmd: "session.lanSignal" }) });
  const before = h.sent.length;
  assert.equal(h.manager.requestNegotiation(true), true);
  assert.equal(h.sent.length, before);
  const request = JSON.parse(local.at(-1)!).signal;
  assert.equal(request.cmdType, "session.negotiate");
  assert.equal(request.payload.iceRestart, true);
  const timeout = [...h.timers.values()].find((timer) => timer.delay === 2500);
  assert.ok(timeout);
  timeout.callback();
  const fallback = h.sent.at(-1);
  assert.ok(fallback?.type === "command" && fallback.cmdType === "session.negotiate");
  assert.notEqual(fallback.negotiationId, request.negotiationId);
  assert.equal(fallback.payload?.iceRestart, false);
});

test("protocol handshake confirms the common version and limits optional capabilities", async t => {
  const h = setup(t);
  const negotiationId = h.start();
  const request = h.sent[0];
  assert.ok(request.type === "command");
  assert.deepEqual((request.payload?.protocol as {versions: number[]}).versions, [1]);
  await h.manager.handleSignal({ ...offer, negotiationId,
    protocol: { versions: [2, 1], selected: 1, capabilities: ["lan_signal", "future_feature"] } });
  const answer = h.sent.find(m => m.type === "answer");
  assert.equal(answer?.wireVersion, 1);
  assert.equal(h.manager.sessionProtocol?.compatibilityMode, true);
  assert.equal(h.manager.supportsCapability("lan_signal"), true);
  assert.equal(h.manager.supportsCapability("future_feature"), false);
  assert.equal(h.manager.supportsCapability("notification_sync"), false);
  h.manager.close();
  assert.equal(h.manager.sessionProtocol, null);
});

test("old Android without protocol uses v1 without losing existing controls", async t => {
  const h = setup(t);
  await h.manager.handleSignal({ ...offer, negotiationId: h.start() });
  assert.equal(h.manager.sessionProtocol?.legacyClient, true);
  assert.equal(h.manager.sessionProtocol?.negotiatedVersion, 1);
  assert.equal(h.manager.supportsCapability("notification_sync"), true);
});

test("unsupported or inconsistent offers stop before SDP and never schedule retries", async t => {
  const h = setup(t);
  for (const protocol of [null, {}, {versions: [], selected: 1}, {versions: [2], selected: 2},
    {versions: [1], selected: 2}, {versions: ["1"], selected: 1}, {versions: [1], selected: 1, capabilities: "bad"}]) {
    await h.manager.handleSignal({ ...offer, protocol, negotiationId: h.start() });
    assert.match(h.failures.at(-1)!, /协议不兼容/);
    assert.equal(h.timers.size, 0);
    assert.equal(h.manager.sessionProtocol, null);
  }
  assert.equal(h.peers.length, 0);
  assert.equal(h.sent.some(m => m.type === "answer"), false);
});

test("a stale incompatible offer cannot cancel a newer agreement", async t => {
  const h = setup(t);
  const stale = h.start();
  const current = h.start();
  await h.manager.handleSignal({ ...offer, negotiationId: stale, protocol: { versions: [2], selected: 2 } });
  assert.deepEqual(h.failures, []);
  await h.manager.handleSignal({ ...offer, negotiationId: current, protocol: { versions: [1], selected: 1 } });
  assert.equal(h.manager.sessionProtocol?.negotiatedVersion, 1);
  assert.equal(h.manager.supportsCapability("notification_sync"), false);
});
