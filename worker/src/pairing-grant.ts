import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env.ts";

export interface GrantState {
  code: string;
  status: "pending" | "approved" | "expired";
  roomId: string;
  deviceName?: string;
  deviceModel?: string;
  createdAt: number;
  expiresAt: number;
}

const GRANT_TTL_MS = 5 * 60 * 1000;

/**
 * One Durable Object per 6-digit pairing code.
 * Handles QR / room-code handshake between car browser and Android phone
 * for hotspot-LAN WebRTC casting sessions without an external database.
 */
export class PairingGrant extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS grant_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          code TEXT NOT NULL,
          status TEXT NOT NULL,
          room_id TEXT NOT NULL,
          device_name TEXT,
          device_model TEXT,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        )
      `);
    });
  }

  async start(code: string, roomId: string): Promise<GrantState> {
    const now = Date.now();
    const expiresAt = now + GRANT_TTL_MS;
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO grant_state
       (id, code, status, room_id, device_name, device_model, created_at, expires_at)
       VALUES (1, ?, 'pending', ?, NULL, NULL, ?, ?)`,
      code,
      roomId,
      now,
      expiresAt,
    );
    await this.ctx.storage.setAlarm(expiresAt);
    return {
      code,
      status: "pending",
      roomId,
      createdAt: now,
      expiresAt,
    };
  }

  async approve(
    deviceName: string,
    deviceModel: string,
  ): Promise<{ ok: boolean; roomId?: string; reason?: string }> {
    const current = this.readState();
    if (!current) {
      return { ok: false, reason: "not_found" };
    }
    if (Date.now() > current.expiresAt || current.status === "expired") {
      return { ok: false, reason: "expired" };
    }
    this.ctx.storage.sql.exec(
      `UPDATE grant_state
       SET status = 'approved', device_name = ?, device_model = ?
       WHERE id = 1`,
      deviceName,
      deviceModel,
    );
    return { ok: true, roomId: current.roomId };
  }

  async poll(): Promise<GrantState | null> {
    const current = this.readState();
    if (!current) return null;
    if (Date.now() > current.expiresAt && current.status === "pending") {
      return { ...current, status: "expired" };
    }
    return current;
  }

  override async alarm(): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM grant_state");
  }

  private readState(): GrantState | null {
    const rows = this.ctx.storage.sql
      .exec<{
        code: string;
        status: "pending" | "approved" | "expired";
        room_id: string;
        device_name: string | null;
        device_model: string | null;
        created_at: number;
        expires_at: number;
      }>("SELECT * FROM grant_state WHERE id = 1")
      .toArray();
    if (rows.length === 0) return null;
    const r = rows[0];
    return {
      code: r.code,
      status: r.status,
      roomId: r.room_id,
      deviceName: r.device_name ?? undefined,
      deviceModel: r.device_model ?? undefined,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
    };
  }
}
