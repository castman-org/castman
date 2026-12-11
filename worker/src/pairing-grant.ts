import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env.ts";

export interface GrantState {
  code: string;
  status: "pending" | "approved" | "expired";
  roomId: string;
  browserId?: string;
  browserLabel?: string;
  phoneId?: string;
  deviceName?: string;
  deviceModel?: string;
  pairEpoch?: number;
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
          browser_id TEXT,
          browser_label TEXT,
          phone_id TEXT,
          device_name TEXT,
          device_model TEXT,
          pair_epoch INTEGER,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        )
      `);
      for (const ddl of [
        "ALTER TABLE grant_state ADD COLUMN browser_id TEXT",
        "ALTER TABLE grant_state ADD COLUMN browser_label TEXT",
        "ALTER TABLE grant_state ADD COLUMN phone_id TEXT",
        "ALTER TABLE grant_state ADD COLUMN pair_epoch INTEGER",
      ]) {
        try {
          this.ctx.storage.sql.exec(ddl);
        } catch {
          // column already exists in pre-existing DO storage
        }
      }
    });
  }

  async start(
    code: string,
    roomId: string,
    browserId?: string,
    browserLabel?: string,
  ): Promise<GrantState> {
    const now = Date.now();
    const expiresAt = now + GRANT_TTL_MS;
    const cleanBrowserId = browserId ?? null;
    const cleanBrowserLabel = browserLabel ?? null;
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO grant_state
       (id, code, status, room_id, browser_id, browser_label, phone_id, device_name, device_model, pair_epoch, created_at, expires_at)
       VALUES (1, ?, 'pending', ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
      code,
      roomId,
      cleanBrowserId,
      cleanBrowserLabel,
      now,
      expiresAt,
    );
    await this.ctx.storage.setAlarm(expiresAt);
    return {
      code,
      status: "pending",
      roomId,
      browserId: cleanBrowserId ?? undefined,
      browserLabel: cleanBrowserLabel ?? undefined,
      createdAt: now,
      expiresAt,
    };
  }

  async approve(
    deviceName: string,
    deviceModel: string,
    phoneId?: string,
  ): Promise<{
    ok: boolean;
    roomId?: string;
    reason?: string;
    browserId?: string;
    browserLabel?: string;
  }> {
    const current = this.readState();
    if (!current) {
      return { ok: false, reason: "not_found" };
    }
    if (Date.now() > current.expiresAt || current.status === "expired") {
      return { ok: false, reason: "expired" };
    }
    const cleanPhoneId = phoneId ?? null;
    this.ctx.storage.sql.exec(
      `UPDATE grant_state
       SET status = 'approved', device_name = ?, device_model = ?, phone_id = ?
       WHERE id = 1`,
      deviceName,
      deviceModel,
      cleanPhoneId,
    );
    return {
      ok: true,
      roomId: current.roomId,
      browserId: current.browserId,
      browserLabel: current.browserLabel,
    };
  }

  async setPairEpoch(pairEpoch: number): Promise<void> {
    this.ctx.storage.sql.exec(
      `UPDATE grant_state SET pair_epoch = ? WHERE id = 1`,
      pairEpoch,
    );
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
        browser_id: string | null;
        browser_label: string | null;
        phone_id: string | null;
        device_name: string | null;
        device_model: string | null;
        pair_epoch: number | null;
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
      browserId: r.browser_id ?? undefined,
      browserLabel: r.browser_label ?? undefined,
      phoneId: r.phone_id ?? undefined,
      deviceName: r.device_name ?? undefined,
      deviceModel: r.device_model ?? undefined,
      pairEpoch: r.pair_epoch ?? undefined,
      createdAt: r.created_at,
      expiresAt: r.expires_at,
    };
  }
}
