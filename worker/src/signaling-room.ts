import { DurableObject } from "cloudflare:workers";
import {
  WS_CLOSE_CODE,
  type PeerRole,
  type RoomHealthResponse,
  type SignalingMessage,
} from "@niocast/shared";
import type { Env } from "./env.ts";
import {
  isRelayableSignalingMessage,
  isSameClientReconnect,
  shouldNotifyPeerOffline,
} from "./signaling-policy.ts";

interface SocketAttachment {
  peerId: string;
  role: PeerRole;
  name: string;
  roomId: string;
  clientId?: string;
  connectedAt: number;
}

/**
 * One Durable Object per casting room (`env.SIGNALING_ROOM.getByName(roomId)`).
 * Uses the WebSocket Hibernation API so idle connections incur minimal cost,
 * while relaying car-hotspot LAN WebRTC offers, answers, host ICE candidates,
 * and session/device readiness commands.
 */
export class SignalingRoom extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS room_meta (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          room_id TEXT NOT NULL,
          last_active_at INTEGER NOT NULL
        )
      `);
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
    const name = (url.searchParams.get("name") || role).slice(0, 64);
    const clientId = (url.searchParams.get("clientId") || "").trim().slice(0, 64);
    const forceTakeover = url.searchParams.get("takeover") === "1";

    try {
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO room_meta (id, room_id, last_active_at) VALUES (1, ?, ?)`,
        roomId,
        Date.now(),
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

    const existingSameRole = this.ctx.getWebSockets(role);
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

    // Supersede existing peers of the same role (e.g. phone reconnect, same-tab reconnect, or web takeover)
    for (const oldWs of existingSameRole) {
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
      connectedAt: Date.now(),
    };

    this.ctx.acceptWebSocket(server, [role, peerId]);
    server.serializeAttachment(attachment);

    const allSockets = this.ctx.getWebSockets();
    const peers = allSockets
      .map((ws) => this.getAttachment(ws))
      .filter((a): a is SocketAttachment => a !== null)
      .map((a) => ({ role: a.role, name: a.name }));

    this.sendJson(server, {
      type: "session.joined",
      roomId,
      role,
      peerId,
      peers,
    });

    // Notify opposite-role peer(s)
    const oppositeRole: PeerRole = role === "web" ? "phone" : "web";
    for (const peerWs of this.ctx.getWebSockets(oppositeRole)) {
      this.sendJson(peerWs, {
        type: "peer.online",
        role,
        name,
        roomSize: allSockets.length,
      });
    }

    console.log(
      JSON.stringify({
        event: "ws_joined",
        roomId,
        role,
        peerId,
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
    if (!sender) return;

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

    // Relay WebRTC signaling (offer / answer / candidate) and session commands to the opposite peer
    if (isRelayableSignalingMessage(msg)) {
      const targetRole: PeerRole = sender.role === "web" ? "phone" : "web";
      const outbound: SignalingMessage = {
        ...msg,
        role: sender.role,
      };
      const targets = this.ctx.getWebSockets(targetRole);
      for (const target of targets) {
        this.sendJson(target, outbound);
      }
    }
  }

  override async webSocketClose(ws: WebSocket): Promise<void> {
    this.notifyPeerOffline(ws);
  }

  override async webSocketError(ws: WebSocket): Promise<void> {
    this.notifyPeerOffline(ws);
  }

  private notifyPeerOffline(ws: WebSocket): void {
    const att = this.getAttachment(ws);
    if (!att) return;
    const remaining = this.ctx.getWebSockets().filter((s) => s !== ws);
    const remainingMetas = remaining.map((s) => this.getAttachment(s));
    if (!shouldNotifyPeerOffline(att.role, remainingMetas)) {
      return;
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

  private sendJson(ws: WebSocket, msg: SignalingMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // ignore send failures on closing sockets
    }
  }
}
