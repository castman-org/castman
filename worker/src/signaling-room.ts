import { DurableObject } from "cloudflare:workers";
import {
  BROWSER_KIND, BROWSER_KINDS, type BrowserKind,
  WS_CLOSE_CODE,
  WAKE_SOCKET_PREFIX,
  type PeerRole,
  type RoomHealthResponse,
  type RoomPairingState,
  type SignalingMessage,
} from "@castman/shared";
import type { Env } from "./env.ts";
import { sanitizeLabel } from "./pairing-policy.ts";
import {
  canWatchWake,
  labelDecision,
  computeNextIdleAlarmAt,
  computePendingCastWindow,
  evaluatePhonePairingAccess,
  getSocketLastSeenAt,
  isPendingCastActive,
  isRelayableSignalingMessage,
  isSameClientReconnect,
  isSocketIdleExpired,
  parsePairEpochParam,
  parseProbeCapableParam,
  shouldNotifyPeerOffline,
} from "./signaling-policy.ts";

interface SocketAttachment {
  peerId: string;
  role: PeerRole;
  name: string;
  roomId: string;
  clientId?: string;
  browserId?: string;
  phoneId?: string;
  pairEpoch?: number;
  probeCapable?: boolean;
  connectedAt: number;
  lastSeenAt?: number;
}

type RoomMetaRow = {
  room_id: string;
  last_active_at: number;
  paired: number;
  pair_epoch: number;
  browser_id: string | null;
  browser_label: string | null;
  browser_kind: BrowserKind | null;
  browser_label_at: number;
  paired_phone_id: string | null;
  paired_phone_name: string | null;
  paired_phone_model: string | null;
  paired_at: number | null;
  unpaired_at: number | null;
  phone_standby: number;
  pending_cast_requested_at: number | null;
  pending_cast_expires_at: number | null;
};

/**
 * One Durable Object per casting room (`env.SIGNALING_ROOM.getByName(roomId)`).
 * Uses the WebSocket Hibernation API so idle connections incur minimal cost,
 * while relaying car-hotspot LAN WebRTC offers, answers, host ICE candidates,
 * pairing epoch revocations, and session/device readiness commands.
 */
export class SignalingRoom extends DurableObject<Env> {
  private alarmChecked = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS room_meta (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          room_id TEXT NOT NULL,
          last_active_at INTEGER NOT NULL,
          paired INTEGER NOT NULL DEFAULT 0,
          pair_epoch INTEGER NOT NULL DEFAULT 0,
          browser_id TEXT,
          browser_label TEXT,
          paired_phone_id TEXT,
          paired_phone_name TEXT,
          paired_phone_model TEXT,
          paired_at INTEGER,
          unpaired_at INTEGER,
          phone_standby INTEGER NOT NULL DEFAULT 0,
          pending_cast_requested_at INTEGER,
          pending_cast_expires_at INTEGER
        )
      `);
      for (const ddl of [
        "ALTER TABLE room_meta ADD COLUMN paired INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE room_meta ADD COLUMN pair_epoch INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE room_meta ADD COLUMN browser_id TEXT",
        "ALTER TABLE room_meta ADD COLUMN browser_label TEXT",
        "ALTER TABLE room_meta ADD COLUMN browser_kind TEXT",
        "ALTER TABLE room_meta ADD COLUMN browser_label_at INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE room_meta ADD COLUMN paired_phone_id TEXT",
        "ALTER TABLE room_meta ADD COLUMN paired_phone_name TEXT",
        "ALTER TABLE room_meta ADD COLUMN paired_phone_model TEXT",
        "ALTER TABLE room_meta ADD COLUMN paired_at INTEGER",
        "ALTER TABLE room_meta ADD COLUMN unpaired_at INTEGER",
        "ALTER TABLE room_meta ADD COLUMN phone_standby INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE room_meta ADD COLUMN pending_cast_requested_at INTEGER",
        "ALTER TABLE room_meta ADD COLUMN pending_cast_expires_at INTEGER",
      ]) {
        try {
          this.ctx.storage.sql.exec(ddl);
        } catch {
          // column already exists in pre-existing DO storage
        }
      }
    });
  }

  async probe(): Promise<RoomHealthResponse> {
    try {
      this.ctx.storage.sql.exec("SELECT 1").toArray();
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: "ROOM_UNRECOVERABLE",
        message:
          err instanceof Error
            ? err.message
            : "Signaling room storage unavailable",
      };
    }
  }

  async commitPairing(params: {
    roomId: string;
    browserId?: string;
    browserLabel?: string;
    phoneId?: string;
    phoneName?: string;
    phoneModel?: string;
  }): Promise<RoomPairingState> {
    this.ensureRoomMetaRow(params.roomId);
    const current = this.readPairingState();
    const nextEpoch = Math.max(1, current.pairEpoch + 1);
    const now = Date.now();
    const browserId = sanitizeLabel(params.browserId, 64) ?? null;
    const browserLabel = sanitizeLabel(params.browserLabel, 64) ?? null;
    const phoneId = sanitizeLabel(params.phoneId, 64) ?? null;
    const phoneName = sanitizeLabel(params.phoneName, 64) ?? null;
    const phoneModel = sanitizeLabel(params.phoneModel, 64) ?? null;

    this.ctx.storage.sql.exec(
      `UPDATE room_meta
       SET room_id = ?,
           last_active_at = ?,
           paired = 1,
           pair_epoch = ?,
           browser_kind = CASE WHEN COALESCE(?, browser_id) = browser_id THEN browser_kind ELSE NULL END,
           browser_id = COALESCE(?, browser_id),
           browser_label = CASE WHEN browser_label_at = 0 THEN COALESCE(?, browser_label) ELSE browser_label END,
           paired_phone_id = ?,
           paired_phone_name = ?,
           paired_phone_model = ?,
           paired_at = ?,
           unpaired_at = NULL,
           phone_standby = 0,
           pending_cast_requested_at = NULL,
           pending_cast_expires_at = NULL
       WHERE id = 1`,
      params.roomId,
      now,
      nextEpoch,
      browserId,
      browserId,
      browserLabel,
      phoneId,
      phoneName,
      phoneModel,
      now,
    );

    const updated = this.readPairingState();

    this.closeWakeSockets();
    // Evict any previously paired phone socket bound to an older epoch
    for (const phoneWs of this.ctx.getWebSockets("phone")) {
      const att = this.getAttachment(phoneWs);
      if (att?.pairEpoch !== undefined && att.pairEpoch !== nextEpoch) {
        this.sendJson(phoneWs, {
          type: "pairing.unpaired",
          pairEpoch: nextEpoch,
          reason: "repaired",
        });
        try {
          phoneWs.close(WS_CLOSE_CODE.PAIRING_REVOKED, "repaired");
        } catch {
          // ignore already-closed socket
        }
      }
    }

    for (const webWs of this.ctx.getWebSockets("web")) {
      this.sendJson(webWs, { type: "pairing.state", pairing: updated });
    }

    return updated;
  }

  async unpairRoom(params: {
    roomId?: string;
    by?: PeerRole;
    expectedPairEpoch?: number;
    reason?: string;
  }): Promise<{ ok: boolean; stale?: boolean; pairing: RoomPairingState }> {
    if (params.roomId) {
      this.ensureRoomMetaRow(params.roomId);
    }
    const current = this.readPairingState();
    if (
      params.by === "phone" &&
      params.expectedPairEpoch !== undefined &&
      current.pairEpoch > 0 &&
      current.paired &&
      params.expectedPairEpoch !== current.pairEpoch
    ) {
      return { ok: false, stale: true, pairing: current };
    }

    const nextEpoch = Math.max(1, current.pairEpoch + 1);
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `UPDATE room_meta
       SET last_active_at = ?,
           paired = 0,
           pair_epoch = ?,
           paired_phone_id = NULL,
           paired_phone_name = NULL,
           paired_phone_model = NULL,
           unpaired_at = ?,
           phone_standby = 0,
           pending_cast_requested_at = NULL,
           pending_cast_expires_at = NULL
       WHERE id = 1`,
      now,
      nextEpoch,
      now,
    );

    const updated = this.readPairingState();
    this.closeWakeSockets();
    const reason = sanitizeLabel(params.reason, 128) ?? "unpaired";

    for (const phoneWs of this.ctx.getWebSockets("phone")) {
      this.sendJson(phoneWs, {
        type: "pairing.unpaired",
        pairEpoch: nextEpoch,
        reason,
        by: params.by,
      });
      try {
        phoneWs.close(WS_CLOSE_CODE.PAIRING_REVOKED, reason);
      } catch {
        // ignore already-closed socket
      }
    }

    for (const webWs of this.ctx.getWebSockets("web")) {
      this.sendJson(webWs, {
        type: "pairing.unpaired",
        pairEpoch: nextEpoch,
        reason,
        by: params.by,
      });
      this.sendJson(webWs, {
        type: "pairing.state",
        pairing: updated,
      });
    }

    return { ok: true, pairing: updated };
  }

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return Response.json(
        { error: "Expected WebSocket upgrade" },
        { status: 426 },
      );
    }

    const url = new URL(request.url);
    const roomId = url.searchParams.get("roomId") || "default";
    const roleParam = url.searchParams.get("role");
    const role: PeerRole = roleParam === "phone" ? "phone" : "web";
    const name = sanitizeLabel(url.searchParams.get("name"), 64) ?? role;
    const clientId = sanitizeLabel(url.searchParams.get("clientId"), 64) ?? "";
    const browserId = sanitizeLabel(url.searchParams.get("browserId"), 64);
    const browserLabel = sanitizeLabel(url.searchParams.get("browserLabel"), 64);
    const phoneId = sanitizeLabel(url.searchParams.get("phoneId"), 64);
    const clientPairEpoch = parsePairEpochParam(
      url.searchParams.get("pairEpoch"),
    );
    if (url.pathname.startsWith(WAKE_SOCKET_PREFIX)) {
      const state = this.readPairingState();
      if (!canWatchWake(state, phoneId, browserId, clientPairEpoch)) {
        return new Response(null, { status: 403 });
      }
      const [client, server] = Object.values(new WebSocketPair());
      this.ctx.acceptWebSocket(server, ["wake", `epoch:${state.pairEpoch}`]);
      this.sendWakeState(server, state);
      return new Response(null, { status: 101, webSocket: client });
    }
    const probeCapable = parseProbeCapableParam(
      url.searchParams.get("probe"),
    );
    const forceTakeover = url.searchParams.get("takeover") === "1";

    try {
      this.ensureRoomMetaRow(
        roomId,
        role === "web" ? browserId : undefined,
        role === "web" ? browserLabel : undefined,
      );
    } catch {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();
      this.sendJson(server, {
        type: "error",
        code: "ROOM_UNRECOVERABLE",
        message: "当前房间存储发生不可恢复错误",
      });
      server.close(WS_CLOSE_CODE.ROOM_UNRECOVERABLE, "room_unrecoverable");
      return new Response(null, { status: 101, webSocket: client });
    }

    if (role === "phone") {
      this.ctx.storage.sql.exec(
        `UPDATE room_meta SET phone_standby = 0, last_active_at = ? WHERE id = 1`,
        Date.now(),
      );
    }

    const pairingState = this.readPairingState();

    // Enforce pairing revocation / epoch validation on epoch-aware phone sockets
    if (role === "phone") {
      const check = evaluatePhonePairingAccess({
        roomPaired: pairingState.paired,
        roomPairEpoch: pairingState.pairEpoch,
        roomPairedPhoneId: pairingState.pairedPhoneId,
        clientPairEpoch,
        clientPhoneId: phoneId,
      });
      if (!check.allowed) {
        const pair = new WebSocketPair();
        const [client, server] = Object.values(pair);
        server.accept();
        this.sendJson(server, {
          type: "pairing.unpaired",
          pairEpoch: pairingState.pairEpoch,
          reason: check.reason,
        });
        server.close(WS_CLOSE_CODE.PAIRING_REVOKED, check.reason);
        return new Response(null, { status: 101, webSocket: client });
      }
    }

    const now = Date.now();
    const aliveSockets = this.reapStaleSockets(now);
    const existingSameRole = aliveSockets.filter(
      (ws) => this.getAttachment(ws)?.role === role,
    );
    const existingMetas = existingSameRole.map((ws) => this.getAttachment(ws));
    const sameClientReconnect = isSameClientReconnect(
      role,
      clientId,
      existingMetas,
    );

    // Handle single-active-web occupancy unless forceTakeover is set or the same tab is reconnecting
    if (
      role === "web" &&
      existingSameRole.length > 0 &&
      !forceTakeover &&
      !sameClientReconnect
    ) {
      await this.syncIdleAlarm(now, aliveSockets);
      const activeAttachment = existingMetas[0];
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();
      this.sendJson(server, {
        type: "host.occupied",
        activeName: activeAttachment?.name ?? "另一个车机端",
      });
      server.close(WS_CLOSE_CODE.OCCUPIED, "host_occupied");
      return new Response(null, { status: 101, webSocket: client });
    }

    const closedSameTurn = new Set<WebSocket>();
    // Supersede existing peers of the same role (e.g. phone reconnect, same-tab reconnect, or web takeover)
    for (const oldWs of existingSameRole) {
      closedSameTurn.add(oldWs);
      if (role === "web" && !sameClientReconnect) {
        this.sendJson(oldWs, { type: "host.superseded", reason: "switched" });
      }
      try {
        if (sameClientReconnect) {
          oldWs.close(WS_CLOSE_CODE.REPLACED_BY_SELF, "replaced_by_self");
        } else {
          oldWs.close(WS_CLOSE_CODE.SUPERSEDED, "superseded");
        }
      } catch {
        // ignore already-closed socket
      }
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const peerId = crypto.randomUUID();
    const attachment: SocketAttachment = {
      peerId,
      role,
      name,
      roomId,
      clientId: clientId || undefined,
      browserId,
      phoneId,
      pairEpoch: clientPairEpoch ?? undefined,
      probeCapable: probeCapable || undefined,
      connectedAt: now,
      lastSeenAt: now,
    };

    this.ctx.acceptWebSocket(server, [role, peerId]);
    server.serializeAttachment(attachment);

    let kindChanged = false;
    if (role === "web" && browserId && browserId === pairingState.browserId) {
      const kind = BROWSER_KINDS.find(k => k === url.searchParams.get(BROWSER_KIND));
      if (kind && kind !== pairingState.browserKind) {
        this.ctx.storage.sql.exec("UPDATE room_meta SET browser_kind = ? WHERE id = 1", kind);
        pairingState.browserKind = kind;
        kindChanged = true;
      }
    }

    // Only the admitted paired browser may refresh its peer. Keep the pairing
    // epoch, wake request and room intact. The phone treats 4006 as retryable.
    if (role === "web" && url.searchParams.get("repair") === "1" &&
        pairingState.paired && browserId && browserId === pairingState.browserId) {
      for (const phone of aliveSockets) {
        if (this.getAttachment(phone)?.role === "phone" && phone.readyState === WebSocket.OPEN) {
          closedSameTurn.add(phone);
          phone.close(WS_CLOSE_CODE.SIGNALING_REPAIR, "signaling_repair");
        }
      }
    }

    const allSockets = aliveSockets
      .filter((s) => !closedSameTurn.has(s) && s.readyState === WebSocket.OPEN)
      .concat([server]);
    const peers = allSockets
      .map((ws) => this.getAttachment(ws))
      .filter((a): a is SocketAttachment => a !== null)
      .map((a) => ({
        role: a.role,
        name: a.name,
        ...(a.probeCapable ? { probeCapable: true } : {}),
      }));

    this.sendJson(server, {
      type: "session.joined",
      roomId,
      role,
      peerId,
      peers,
      pairing: pairingState,
    });

    if (role === "web") this.notifyWakeSockets(pairingState);

    // Notify opposite-role peer(s)
    const oppositeRole: PeerRole = role === "web" ? "phone" : "web";
    for (const peerWs of allSockets) {
      if (peerWs === server || peerWs.readyState !== WebSocket.OPEN) continue;
      if (this.getAttachment(peerWs)?.role !== oppositeRole) continue;
      this.sendJson(peerWs, {
        type: "peer.online",
        role,
        name,
        roomSize: allSockets.length,
        ...(probeCapable ? { probeCapable: true } : {}),
      });
      if (role === "phone" || kindChanged) {
        this.sendJson(peerWs, { type: "pairing.state", pairing: pairingState });
      }
    }

    await this.syncIdleAlarm(now, allSockets);

    console.log(
      JSON.stringify({
        event: "ws_joined",
        roomId,
        role,
        peerId,
        probeCapable,
        roomSize: allSockets.length,
      }),
    );

    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(
    ws: WebSocket,
    raw: string | ArrayBuffer,
  ): Promise<void> {
    const sender = this.getAttachment(ws);
    if (!sender) {
      // Watchers can only rename their authenticated pairing, never relay messages.
      if (typeof raw !== "string" || raw.length > 1024) return;
      const tags = this.ctx.getTags(ws);
      const state = this.readPairingState();
      if (!tags.includes("wake") || !state.paired || !tags.includes(`epoch:${state.pairEpoch}`)) return;
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (msg?.type === "command" && msg.cmdType === "pairing.update_label") {
        const label = sanitizeLabel(msg.payload?.label, 64);
        if (label && msg.payload.browserLabelAt) this.updateLabel(ws, label, msg.payload.browserLabelAt);
      }
      return;
    }

    const now = Date.now();
    try {
      ws.serializeAttachment({ ...sender, lastSeenAt: now });
    } catch {
      // ignore closed socket attachment failure
    }
    if (!this.alarmChecked) {
      await this.syncIdleAlarm(now);
    }

    const text =
      typeof raw === "string" ? raw : new TextDecoder().decode(raw);
    let msg: SignalingMessage;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("Expected JSON object");
      }
      msg = parsed as SignalingMessage;
    } catch {
      this.sendJson(ws, {
        type: "error",
        code: "INVALID_JSON",
        message: "Malformed signaling JSON",
      });
      return;
    }

    if (msg.type === "ping") {
      this.sendJson(ws, { type: "pong", ts: msg.ts ?? Date.now() });
      return;
    }

    if (msg.type === "command") {
      if (msg.cmdType === "pairing.unpair") {
        const reason = sanitizeLabel(msg.payload?.reason, 128);
        const expectedPairEpoch =
          typeof msg.payload?.pairEpoch === "number"
            ? msg.payload.pairEpoch
            : sender.role === "phone"
              ? sender.pairEpoch
              : undefined;
        await this.unpairRoom({
          roomId: sender.roomId,
          by: sender.role,
          expectedPairEpoch,
          reason,
        });
        return;
      }

      if (msg.cmdType === "pairing.update_label") {
        const label = sanitizeLabel(msg.payload?.label, 64);
        if (!label) {
          this.sendJson(ws, {
            type: "error",
            code: "INVALID_LABEL",
            message: "Browser label cannot be empty",
          });
          return;
        }
        this.updateLabel(ws, label, msg.payload?.browserLabelAt);
        return;
      }

      if (msg.cmdType === "phone.standby" && sender.role === "phone") {
        this.ensureRoomMetaRow(sender.roomId);
        this.ctx.storage.sql.exec(
          `UPDATE room_meta SET phone_standby = 1, last_active_at = ? WHERE id = 1`,
          Date.now(),
        );
        this.broadcastPairingState();
        return;
      }

      if (msg.cmdType === "session.wake_request" && sender.role === "web") {
        const state = this.readPairingState();
        if (!state.paired || (state.browserId && sender.browserId !== state.browserId)) return;
        this.ensureRoomMetaRow(sender.roomId);
        const now = Date.now();
        const win = computePendingCastWindow(now);
        this.ctx.storage.sql.exec(
          `UPDATE room_meta
           SET pending_cast_requested_at = ?,
               pending_cast_expires_at = ?,
               last_active_at = ?
           WHERE id = 1`,
          win.requestedAt,
          win.expiresAt,
          now,
        );
        this.broadcastPairingState();
        return;
      }

      if (msg.cmdType === "session.wake_cancel" && sender.role === "web") {
        this.ensureRoomMetaRow(sender.roomId);
        this.ctx.storage.sql.exec(
          `UPDATE room_meta
           SET pending_cast_requested_at = NULL,
               pending_cast_expires_at = NULL,
               last_active_at = ?
           WHERE id = 1`,
          Date.now(),
        );
        this.broadcastPairingState();
        return;
      }

      if (msg.cmdType === "session.negotiate" || msg.cmdType === "session.end") {
        this.ctx.storage.sql.exec(
          `UPDATE room_meta
           SET pending_cast_requested_at = NULL,
               pending_cast_expires_at = NULL,
               phone_standby = CASE WHEN ? = 'phone' THEN 0 ELSE phone_standby END,
               last_active_at = ?
           WHERE id = 1`,
          sender.role,
          Date.now(),
        );
        this.broadcastPairingState();
      }
    }

    // Relay WebRTC signaling (offer / answer / candidate) and session commands to the opposite peer
    if (isRelayableSignalingMessage(msg)) {
      const targetRole: PeerRole = sender.role === "web" ? "phone" : "web";
      const outbound: SignalingMessage = {
        ...msg,
        role: sender.role,
      };
      const targets = this.ctx.getWebSockets(targetRole).filter((s) => s.readyState === WebSocket.OPEN);
      let delivered = false;
      for (const target of targets) {
        if (this.sendJson(target, outbound)) delivered = true;
      }
      if (!delivered && msg.type === "command" && msg.cmdType === "session.negotiate") {
        console.warn("No writable peer for session.negotiate");
        this.sendJson(ws, { type: "error", code: "PEER_UNREACHABLE", message: "手机信令暂不可达" });
      }
    }
  }

  override async webSocketClose(
    ws: WebSocket,
    code: number,
    reason: string,
    wasClean: boolean,
  ): Promise<void> {
    const att = this.getAttachment(ws);
    const now = Date.now();
    if (att) {
      const lastSeenAt = getSocketLastSeenAt(att, now);
      console.log(
        JSON.stringify({
          event: "ws_closed",
          roomId: att.roomId,
          role: att.role,
          peerId: att.peerId,
          code,
          reason,
          wasClean,
          idleMs: lastSeenAt !== null ? Math.max(0, now - lastSeenAt) : undefined,
        }),
      );
    }
    const remaining = this.peerSockets()
      .filter((s) => s !== ws && s.readyState === WebSocket.OPEN);
    this.notifyPeerOffline(ws, remaining);
    await this.syncIdleAlarm(now, remaining);
  }

  override async webSocketError(ws: WebSocket, error: unknown): Promise<void> {
    const att = this.getAttachment(ws);
    const now = Date.now();
    if (att) {
      const lastSeenAt = getSocketLastSeenAt(att, now);
      console.warn(
        JSON.stringify({
          event: "ws_error",
          roomId: att.roomId,
          role: att.role,
          peerId: att.peerId,
          error: error instanceof Error ? error.message : String(error),
          idleMs: lastSeenAt !== null ? Math.max(0, now - lastSeenAt) : undefined,
        }),
      );
    }
    const remaining = this.peerSockets()
      .filter((s) => s !== ws && s.readyState === WebSocket.OPEN);
    this.notifyPeerOffline(ws, remaining);
    await this.syncIdleAlarm(now, remaining);
  }

  override async alarm(): Promise<void> {
    const now = Date.now();
    const alive = this.reapStaleSockets(now);
    this.alarmChecked = false;
    await this.syncIdleAlarm(now, alive);
  }

  private ensureRoomMetaRow(
    roomId: string,
    browserId?: string,
    browserLabel?: string,
  ): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO room_meta (
         id, room_id, last_active_at, paired, pair_epoch, browser_id, browser_label
       ) VALUES (1, ?, ?, 0, 0, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         room_id = excluded.room_id,
         last_active_at = excluded.last_active_at,
         browser_id = COALESCE(room_meta.browser_id, excluded.browser_id),
         browser_label = COALESCE(room_meta.browser_label, excluded.browser_label)`,
      roomId,
      Date.now(),
      browserId ?? null,
      browserLabel ?? null,
    );
  }

  private readPairingState(): RoomPairingState {
    const rows = this.ctx.storage.sql
      .exec<RoomMetaRow>("SELECT * FROM room_meta WHERE id = 1")
      .toArray();
    if (rows.length === 0) {
      return { paired: false, pairEpoch: 0 };
    }
    const r = rows[0];
    const now = Date.now();
    const pendingActive = isPendingCastActive(r.pending_cast_expires_at, now);
    return {
      paired: Boolean(r.paired),
      pairEpoch: r.pair_epoch ?? 0,
      browserId: r.browser_id ?? undefined,
      browserKind: r.browser_kind ?? undefined,
      browserLabel: r.browser_label ?? undefined,
      browserLabelAt: r.browser_label_at ?? 0,
      pairedPhoneId: r.paired_phone_id ?? undefined,
      pairedPhoneName: r.paired_phone_name ?? undefined,
      pairedPhoneModel: r.paired_phone_model ?? undefined,
      pairedAt: r.paired_at ?? undefined,
      unpairedAt: r.unpaired_at ?? undefined,
      phoneStandby: Boolean(r.phone_standby),
      pendingCastRequestedAt: pendingActive
        ? (r.pending_cast_requested_at ?? undefined)
        : undefined,
      pendingCastExpiresAt: pendingActive
        ? (r.pending_cast_expires_at ?? undefined)
        : undefined,
    };
  }

  private peerSockets(): WebSocket[] {
    return [...this.ctx.getWebSockets("phone"), ...this.ctx.getWebSockets("web")];
  }

  private closeWakeSockets(): void {
    for (const socket of this.ctx.getWebSockets("wake")) {
      try { socket.close(WS_CLOSE_CODE.PAIRING_REVOKED, "pairing_changed"); } catch { /* closed */ }
    }
  }

  private sendWakeState(socket: WebSocket, state: RoomPairingState): void {
    const online = this.ctx.getWebSockets("web").some((web) =>
      web.readyState === WebSocket.OPEN && this.getAttachment(web)?.browserId === state.browserId);
    this.sendJson(socket, {
      type: "pairing.state",
      pairing: {
        paired: state.paired,
        browserKind: state.browserKind,
        browserLabel: state.browserLabel,
        browserLabelAt: state.browserLabelAt,
        pairEpoch: state.pairEpoch,
        pendingCastRequestedAt: online ? state.pendingCastRequestedAt : undefined,
        pendingCastExpiresAt: online ? state.pendingCastExpiresAt : undefined,
      },
    });
  }

  private notifyWakeSockets(state: RoomPairingState): void {
    for (const socket of this.ctx.getWebSockets("wake")) {
      if (socket.readyState === WebSocket.OPEN) this.sendWakeState(socket, state);
    }
  }

  private updateLabel(ws: WebSocket, label: string, timestamp: unknown): void {
    const state = this.readPairingState();
    const at = timestamp ?? Date.now();
    const decision = labelDecision(state.browserLabelAt ?? 0, at, Date.now());
    if (decision === "invalid" || typeof at !== "number") return;
    if (decision === "restore") {
      if (this.getAttachment(ws)) this.sendJson(ws, { type: "pairing.state", pairing: state });
      else this.sendWakeState(ws, state);
      return;
    }
    this.ctx.storage.sql.exec(
      "UPDATE room_meta SET browser_label = ?, browser_label_at = ?, last_active_at = ? WHERE id = 1",
      label, at, Date.now(),
    );
    this.broadcastPairingState();
  }

  private broadcastPairingState(): void {
    const updated = this.readPairingState();
    this.notifyWakeSockets(updated);
    for (const sock of this.peerSockets()) {
      this.sendJson(sock, { type: "pairing.state", pairing: updated });
    }
  }

  private reapStaleSockets(now = Date.now()): WebSocket[] {
    const all = this.peerSockets();
    const alive: WebSocket[] = [];
    const stale: Array<{ ws: WebSocket; att: SocketAttachment }> = [];
    for (const ws of all) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const att = this.getAttachment(ws);
      if (att && isSocketIdleExpired(att, now)) {
        stale.push({ ws, att });
      } else {
        alive.push(ws);
      }
    }
    for (const { ws, att } of stale) {
      const lastSeenAt = getSocketLastSeenAt(att, now);
      console.log(
        JSON.stringify({
          event: "ws_reaped",
          roomId: att.roomId,
          role: att.role,
          peerId: att.peerId,
          idleMs: lastSeenAt !== null ? Math.max(0, now - lastSeenAt) : undefined,
        }),
      );
      try {
        ws.close(WS_CLOSE_CODE.IDLE_TIMEOUT, "idle_timeout");
      } catch {
        // ignore already-closed socket
      }
      this.notifyPeerOffline(ws, alive, att);
    }
    return alive;
  }

  private async syncIdleAlarm(
    now = Date.now(),
    sockets: WebSocket[] = this.peerSockets()
      .filter((s) => s.readyState === WebSocket.OPEN),
  ): Promise<void> {
    this.alarmChecked = true;
    const metas = sockets.map((s) => this.getAttachment(s));
    const nextAlarmAt = computeNextIdleAlarmAt(metas, now);
    if (nextAlarmAt === null) {
      const existing = await this.ctx.storage.getAlarm();
      if (existing !== null) {
        await this.ctx.storage.deleteAlarm();
      }
      return;
    }
    const existing = await this.ctx.storage.getAlarm();
    if (
      existing === null ||
      existing <= now ||
      nextAlarmAt < existing - 1_000
    ) {
      await this.ctx.storage.setAlarm(nextAlarmAt);
    }
  }

  private notifyPeerOffline(
    ws: WebSocket,
    remaining: WebSocket[] = this.peerSockets()
      .filter((s) => s !== ws && s.readyState === WebSocket.OPEN),
    attOverride?: SocketAttachment,
  ): void {
    const att = attOverride ?? this.getAttachment(ws);
    if (!att) return;
    const remainingMetas = remaining.map((s) => this.getAttachment(s));
    if (!shouldNotifyPeerOffline(att.role, remainingMetas)) {
      return;
    }
    if (att.role === "web") {
      // Cancel any switch still waiting on the phone. The saved window can be
      // delivered again when the same browser reconnects before expiry.
      const sockets = this.ctx.getWebSockets("wake");
      if (sockets.length) {
        const { paired, pairEpoch } = this.readPairingState();
        for (const socket of sockets) {
          this.sendJson(socket, { type: "pairing.state", pairing: { paired, pairEpoch } });
        }
      }
    }
    const oppositeRole: PeerRole = att.role === "web" ? "phone" : "web";
    for (let i = 0; i < remaining.length; i++) {
      const targetAtt = remainingMetas[i];
      if (targetAtt?.role === oppositeRole) {
        this.sendJson(remaining[i], {
          type: "peer.offline",
          role: att.role,
          name: att.name,
          roomSize: remaining.length,
        });
      }
    }
  }

  private getAttachment(ws: WebSocket): SocketAttachment | null {
    try {
      return (ws.deserializeAttachment() as SocketAttachment | null) ?? null;
    } catch {
      return null;
    }
  }

  private sendJson(ws: WebSocket, msg: SignalingMessage): boolean {
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }
}
