import assert from "node:assert/strict";
import test from "node:test";
import type { SignalingMessage } from "@castman/shared";
import { PhonePresence } from "../src/core/phonePresence.ts";
import { SignalingClient } from "../src/core/signaling.ts";

const joined: SignalingMessage = {
  type: "session.joined", role: "web", roomId: "test", peerId: "test-web",
  peers: [{ role: "phone", name: "phone" }],
};
const ready: SignalingMessage = {
  type: "command", role: "phone", cmdType: "device.readiness", payload: { readyState: 3 },
};

test("a half-open phone can be listed but Worker pong never confirms presence", () => {
  const phone = new PhonePresence();
  phone.observe(joined, 0);
  assert.equal(phone.state, "checking");
  assert.deepEqual(phone.poll(0, false), { probe: true, delayMs: 10_000 });
  assert.equal(phone.observe({ type: "pong" }, 9_000), false);
  assert.equal(phone.observe({ ...ready, role: "web" }, 9_999), false);
  assert.deepEqual(phone.poll(10_000, false), { probe: false, delayMs: 5_000 });
  assert.equal(phone.state, "unresponsive");
  assert.equal(phone.poll(15_000, false).probe, true);
  phone.observe(ready, 16_000);
  assert.equal(phone.state, "online");
  assert.equal(phone.poll(31_000, false).probe, true);
  assert.equal(phone.observe({ type: "pong" }, 40_999), false);
  phone.poll(41_000, false);
  assert.equal(phone.state, "unresponsive");
});

test("active LAN probes less often, foreground catch-up expires stale presence without bursts", () => {
  const phone = new PhonePresence();
  phone.observe(joined, 0);
  phone.observe(ready, 0);
  assert.deepEqual(phone.poll(0, true), { probe: false, delayMs: 45_000 });
  assert.deepEqual(phone.poll(45_000, true), { probe: true, delayMs: 10_000 });
  phone.observe({ type: "offer", role: "phone", sdp: "v=0" }, 46_000);
  assert.equal(phone.poll(55_000, true).probe, false);
  assert.equal(phone.state, "online");
  assert.deepEqual(phone.poll(180_000, true), { probe: true, delayMs: 45_000 });
  assert.equal(phone.state, "unresponsive");
  assert.equal(phone.poll(180_001, true).probe, false);
  phone.observe({ type: "peer.offline", role: "phone", name: "phone", roomSize: 1 }, 181_000);
  assert.equal(phone.observe(ready, 182_000), false);
  assert.deepEqual(phone.poll(182_000, false), { probe: false, delayMs: null });
});

test("switching cadence neither skips a response window nor extends a pending probe", () => {
  const phone = new PhonePresence();
  phone.observe(joined, 0);
  phone.observe(ready, 0);
  assert.deepEqual(phone.poll(0, false), { probe: false, delayMs: 15_000 });
  assert.deepEqual(phone.poll(5_000, true), { probe: false, delayMs: 40_000 });
  assert.deepEqual(phone.poll(30_000, false), { probe: true, delayMs: 10_000 });
  assert.equal(phone.state, "online");
  assert.deepEqual(phone.poll(35_000, true), { probe: false, delayMs: 5_000 });
  phone.poll(40_000, true);
  assert.equal(phone.state, "unresponsive");
});

test("signaling reconnect requires a fresh phone response, old socket cannot renew it", (t) => {
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1;
    readyState = Socket.OPEN;
    sent: SignalingMessage[] = [];
    onmessage!: (event: { data: string }) => void;
    onclose!: (event: { code: number; reason: string }) => void;
    url: string;
    constructor(url: string) { this.url = url; sockets.push(this); }
    send(data: string) { this.sent.push(JSON.parse(data)); }
    close() {}
  }
  const globals = {
    WebSocket: Socket,
    location: { host: "test", protocol: "https:" },
    document: new EventTarget(),
    window: Object.assign(new EventTarget(), { setTimeout: () => 0 }),
  };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, key, old);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const states: string[] = [];
  const client = new SignalingClient({
    onMessage() {},
    onPhonePresence: (state) => states.push(state),
  });
  const message = (msg: SignalingMessage) => ({ data: JSON.stringify(msg) });
  client.connect("test", "web");
  const first = sockets[0];
  first.onmessage(message(joined));
  assert.deepEqual(first.sent, [{ type: "command", cmdType: "device.probe", payload: { action: "query" } }]);
  first.onmessage(message(ready));
  first.onclose({ code: 1006, reason: "" });
  client.connect("test", "web");
  sockets[1].onmessage(message(joined));
  first.onmessage(message(ready));
  sockets[1].onmessage(message({ type: "pong" }));
  assert.deepEqual(states, ["checking", "online", "offline", "checking"]);
  sockets[1].onmessage(message(ready));
  assert.equal(states.at(-1), "online");
  assert.equal(client.repairSession("test"), true);
  assert.equal(states.at(-1), "offline");
  const url = new URL(sockets[2].url);
  assert.equal(url.pathname, "/ws/room/test");
  assert.equal(url.searchParams.get("probe"), "1");
  assert.equal(url.searchParams.get("repair"), "1");
  assert.equal(url.searchParams.has("takeover"), false);
  assert.equal(client.repairSession("duplicate"), false);
  sockets[1].onmessage(message(ready));
  assert.equal(states.at(-1), "offline");
  sockets[2].onmessage(message(joined));
  sockets[2].onmessage(message(ready));
  assert.equal(states.at(-1), "online");
  client.disconnect();
  assert.equal(states.at(-1), "offline");
});

test("web signaling client advertises probe=1 and replies web.ready to phone device.probe", (t) => {
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1;
    readyState = Socket.OPEN;
    sent: SignalingMessage[] = [];
    onmessage!: (event: { data: string }) => void;
    onclose!: (event: { code: number; reason: string }) => void;
    url: string;
    constructor(url: string) { this.url = url; sockets.push(this); }
    send(data: string) { this.sent.push(JSON.parse(data)); }
    close() {}
  }
  const globals = {
    WebSocket: Socket,
    location: { host: "test", protocol: "https:" },
    document: new EventTarget(),
    window: Object.assign(new EventTarget(), { setTimeout: () => 0 }),
  };
  for (const [key, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, key, old);
      else Reflect.deleteProperty(globalThis, key);
    });
  }

  const client = new SignalingClient({ onMessage() {} });
  client.connect("test-room", "Car");
  const ws = sockets[0];
  assert.equal(new URL(ws.url).searchParams.get("probe"), "1");

  ws.onmessage({ data: JSON.stringify({ type: "command", role: "web", cmdType: "device.probe" }) });
  assert.deepEqual(ws.sent, []);

  ws.onmessage({
    data: JSON.stringify({
      type: "command",
      role: "phone",
      cmdType: "device.probe",
      payload: { action: "query" },
    }),
  });
  assert.deepEqual(ws.sent, [{ type: "command", cmdType: "web.ready" }]);
  client.disconnect();
});

test("foreground heartbeat retires a stalled socket without waiting for close", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const sockets: Socket[] = [];
  class Socket {
    static OPEN = 1;
    readyState = Socket.OPEN;
    sent: SignalingMessage[] = [];
    onopen!: () => void;
    onmessage!: (event: { data: string }) => void;
    onclose!: (event: { code: number; reason: string }) => void;
    constructor() { sockets.push(this); }
    send(data: string) { this.sent.push(JSON.parse(data)); }
    close() {} // Browser never fires onclose.
  }
  const page = new EventTarget();
  for (const [key, value] of Object.entries({
    WebSocket: Socket,
    location: { host: "test", protocol: "https:" },
    document: page,
    window: Object.assign(new EventTarget(), { setTimeout, setInterval }),
  })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (old) Object.defineProperty(globalThis, key, old);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const client = new SignalingClient({ onMessage() {} });
  client.connect("test", "Car");
  const first = sockets[0];
  first.onopen();
  page.dispatchEvent(new Event("visibilitychange"));
  assert.equal(first.sent[0].type, "ping");
  t.mock.timers.tick(5000);
  first.onmessage({ data: JSON.stringify({ type: "pong", ts: 1 }) });
  page.dispatchEvent(new Event("visibilitychange"));
  t.mock.timers.tick(1000);
  assert.equal(client.getConnectionState(), "reconnecting");
  assert.equal(client.isConnected(), false);
  t.mock.timers.tick(1000);
  sockets[1].onopen();
  first.onclose({ code: 1006, reason: "" });
  t.mock.timers.tick(10000);
  const ping = sockets[1].sent[0];
  assert.equal(ping.type, "ping");
  sockets[1].onmessage({ data: JSON.stringify({ ...ping, type: "pong" }) });
  t.mock.timers.tick(6000);
  assert.equal(client.getConnectionState(), "connected");
  client.disconnect();
});
