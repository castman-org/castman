import assert from "node:assert/strict";
import test from "node:test";
import { AUDIO_FLAG_SILENCE_RESUME, encodeAudioPacket } from "@niocast/shared";
import {
  cancelOverlappedScheduledNodes,
  computeAudioSeqGap,
  computeTargetAudioBufferMs,
  parseRawAudioPacket,
  updateRfc3550Jitter,
} from "../src/core/audioPlayer.ts";
import {
  filterHotspotSdp,
  isAllowedHotspotHostCandidate,
  isMdnsLocalAddress,
  isNioTargetUdpPort,
  rankLocalHostCandidate,
  WebRtcManager,
  isIpv4,
  isSameIpv4Subnet,
  parseIceCandidateLine,
} from "../src/core/webrtc.ts";

test("parseRawAudioPacket parses 12-byte NA audio packets cleanly", () => {
  const opus = new Uint8Array([0xfc, 0x01, 0x02, 0x03, 0x04]);
  const encoded = encodeAudioPacket(opus, {
    audioSeq: 4201,
    ptsUs: 0x0001_2345_6789,
    flags: AUDIO_FLAG_SILENCE_RESUME,
  });
  const parsed = parseRawAudioPacket(encoded);
  assert.ok(parsed);
  assert.equal(parsed.version, 1);
  assert.equal(parsed.audioSeq, 4201);
  assert.equal(parsed.ptsUs, 0x0001_2345_6789);
  assert.equal(parsed.silenceResume, true);
  assert.deepEqual(Array.from(parsed.opusData), Array.from(opus));

  assert.equal(parseRawAudioPacket(new Uint8Array(13)), null);
});

test("computeAudioSeqGap handles 16-bit wrap-around, loss, and stale duplicates", () => {
  assert.deepEqual(computeAudioSeqGap(null, 100), { delta: 1, lost: 0, isStale: false });
  assert.deepEqual(computeAudioSeqGap(100, 101), { delta: 1, lost: 0, isStale: false });
  assert.deepEqual(computeAudioSeqGap(65535, 0), { delta: 1, lost: 0, isStale: false });
  assert.deepEqual(computeAudioSeqGap(65534, 1), { delta: 3, lost: 2, isStale: false });
  assert.deepEqual(computeAudioSeqGap(100, 100), { delta: 0, lost: 0, isStale: true });
  assert.deepEqual(computeAudioSeqGap(5, 65534), { delta: 0, lost: 0, isStale: true });
});

test("updateRfc3550Jitter ignores silence resume gaps and tracks real arrival jitter", () => {
  const st = { lastTransitMs: null as number | null, jitterMs: 0 };
  updateRfc3550Jitter(st, 1000, 100, false);
  updateRfc3550Jitter(st, 1020, 120, false);
  assert.equal(st.jitterMs, 0);

  // 16 ms spike -> jitter increases by 1 ms (16/16)
  updateRfc3550Jitter(st, 1056, 140, false);
  assert.equal(st.jitterMs, 1);

  // Silence gating pause of 5000 ms with SILENCE_RESUME flag does NOT corrupt jitter
  updateRfc3550Jitter(st, 6056, 5140, true);
  assert.equal(st.jitterMs, 1);
});

test("computeTargetAudioBufferMs coordinates adaptive jitter and video lip-sync", () => {
  assert.equal(computeTargetAudioBufferMs(2, 0), 45);
  assert.equal(computeTargetAudioBufferMs(20, 0), 70);
  // Cinema mode with 95 ms video buffer -> audio tracks at 105 ms (10 ms behind video)
  assert.equal(computeTargetAudioBufferMs(18, 95), 105);
  // Hard ceiling at 180 ms
  assert.equal(computeTargetAudioBufferMs(50, 250), 180);
});

test("cancelOverlappedScheduledNodes stops overlapped fallback nodes when playout snaps", () => {
  const stopped: string[] = [];
  const disconnected: string[] = [];
  const mk = (id: string, startTime: number, endTime: number) => ({
    id,
    startTime,
    endTime,
    stop: () => stopped.push(id),
    disconnect: () => disconnected.push(id),
  });

  const nodes = [
    mk("expired", 1.0, 1.02),
    mk("before-snap", 1.02, 1.04),
    mk("overlapped-1", 1.04, 1.12),
    mk("overlapped-2", 1.12, 1.22),
  ];

  const remaining = cancelOverlappedScheduledNodes(nodes, 1.03, 1.07);
  assert.deepEqual(remaining.map((n) => n.id), ["before-snap"]);
  assert.deepEqual(stopped, ["overlapped-1", "overlapped-2"]);
  assert.deepEqual(disconnected, ["overlapped-1", "overlapped-2"]);
});

test("parseIceCandidateLine and isAllowedHotspotHostCandidate enforce strict typ host filtering", () => {
  const hostUdp =
    "candidate:1 1 udp 2122260223 192.168.43.15 54321 typ host generation 0";
  const hostTcp =
    "a=candidate:2 1 tcp 1518280447 192.168.43.15 9 typ host tcptype passive generation 0";
  const hostMdns =
    "candidate:3 1 udp 2122260223 abcdef12-3456.local 55000 typ host";
  const srflx =
    "candidate:4 1 udp 1686052607 203.0.113.9 54321 typ srflx raddr 192.168.43.15 rport 54321";
  const relay =
    "candidate:5 1 udp 41885439 198.51.100.2 3478 typ relay raddr 203.0.113.9 rport 54321";
  const prflx =
    "candidate:6 1 udp 1853824767 192.168.43.99 54321 typ prflx raddr 192.168.43.15 rport 54321";

  const parsedTcp = parseIceCandidateLine(hostTcp);
  assert.ok(parsedTcp);
  assert.equal(parsedTcp.protocol, "tcp");
  assert.equal(parsedTcp.type, "host");
  assert.equal(parsedTcp.tcpType, "passive");
  assert.equal(parsedTcp.address, "192.168.43.15");

  assert.equal(isAllowedHotspotHostCandidate(hostUdp), true);
  assert.equal(isAllowedHotspotHostCandidate(hostTcp), true);
  assert.equal(isAllowedHotspotHostCandidate(hostMdns), true);
  assert.equal(isAllowedHotspotHostCandidate(srflx), false);
  assert.equal(isAllowedHotspotHostCandidate(relay), false);
  assert.equal(isAllowedHotspotHostCandidate(prflx), false);
  const publicHost = "candidate:7 1 udp 2122260223 203.0.113.9 54325 typ host";
  assert.equal(isAllowedHotspotHostCandidate(publicHost), true);
  assert.equal(isAllowedHotspotHostCandidate("not a candidate"), false);

  const sdp = ["v=0", hostTcp, `a=${relay}`, `a=${publicHost}`, "a=mid:0", ""].join("\r\n");
  assert.equal(filterHotspotSdp(sdp), ["v=0", hostTcp, `a=${publicHost}`, "a=mid:0", ""].join("\r\n"));

  assert.equal(isMdnsLocalAddress("abcdef12-3456.local"), true);
  assert.equal(isMdnsLocalAddress("192.168.43.1"), false);
  assert.equal(isIpv4("192.168.43.15"), true);
  assert.equal(isIpv4("10.0.0.5"), true);
  assert.equal(isIpv4("172.20.10.2"), true);
  assert.equal(isIpv4("8.8.8.8"), true);
  assert.equal(isSameIpv4Subnet("192.168.43.1", "192.168.43.25"), true);
  assert.equal(isSameIpv4Subnet("192.168.43.1", "192.168.1.25"), false);
  assert.equal(isSameIpv4Subnet("172.20.10.1", "172.20.10.15", 28), true);
  assert.equal(isSameIpv4Subnet("172.20.10.1", "172.20.10.16", 28), false);
});

test("slow mic authorization is shared and releases the track before negotiation", async (t) => {
  let grant!: (stream: MediaStream) => void;
  const capture = new Promise<MediaStream>((resolve) => { grant = resolve; });
  const getUserMedia = t.mock.fn(() => capture);
  const stop = t.mock.fn();
  const previous = Object.getOwnPropertyDescriptor(navigator, "mediaDevices");
  Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });
  t.after(() => {
    if (previous) Object.defineProperty(navigator, "mediaDevices", previous);
    else Reflect.deleteProperty(navigator, "mediaDevices");
  });
  const client = new WebRtcManager({} as never, {} as never);
  const first = client.unmaskLocalIpCandidates();
  const retry = client.unmaskLocalIpCandidates(true);
  assert.equal(getUserMedia.mock.callCount(), 1);
  grant({ getTracks: () => [{ stop }] } as unknown as MediaStream);
  assert.equal((await first).state, "granted");
  assert.equal((await retry).state, "granted");
  assert.equal(stop.mock.callCount(), 1);
});

test("rankLocalHostCandidate prioritizes cached local IP, same-subnet UDP, other UDP, then TCP", () => {
  const candidates = [
    "candidate:1 1 tcp 1518280447 172.20.41.14 9 typ host tcptype active",
    "candidate:2 1 udp 2122260223 172.20.1.14 50000 typ host",
    "candidate:3 1 udp 2122260223 192.168.205.116 50001 typ host",
    "candidate:4 1 udp 2122260223 172.20.41.14 50002 typ host",
    "candidate:5 1 udp 2122260223 abcdef12-3456.local 50003 typ host",
  ];
  const sorted = [...candidates].sort(
    (a, b) =>
      rankLocalHostCandidate(a, "172.20.41.14", "192.168.205.58", 24) -
      rankLocalHostCandidate(b, "172.20.41.14", "192.168.205.58", 24),
  );
  assert.deepEqual(
    sorted.map((line) => {
      const p = parseIceCandidateLine(line)!;
      return `${p.protocol}:${p.address}`;
    }),
    [
      "udp:172.20.41.14",
      "udp:192.168.205.116",
      "udp:172.20.1.14",
      "udp:abcdef12-3456.local",
      "tcp:172.20.41.14",
    ],
  );

  // NIO allowed UDP port range (60000-60050) always takes absolute top priority
  assert.equal(isNioTargetUdpPort(60033), true);
  assert.equal(isNioTargetUdpPort(60035), true);
  assert.equal(isNioTargetUdpPort(59999), false);
  assert.equal(isNioTargetUdpPort(60267), false);
  const nioHit = "candidate:9 1 udp 2122260223 172.20.11.14 60035 typ host";
  assert.ok(
    rankLocalHostCandidate(nioHit, "192.168.205.116", "192.168.205.58", 24) <
      rankLocalHostCandidate(candidates[2], "192.168.205.116", "192.168.205.58", 24),
  );
});
