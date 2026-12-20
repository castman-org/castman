import { channel } from "./channel.ts";
import {
  WS_CLOSE_CODE,
  type HealthResponse,
  type PeerRole,
  type RoomHealthResponse,
  type RoomPairingState,
  type SignalingMessage,
} from "@castman/shared";
import {
  getOrCreateTabClientId,
  isFatalRoomCloseCode,
  type RoomHealthProbeStatus,
} from "./roomPolicy.ts";
import { PhonePresence, type PhonePresenceState } from "./phonePresence.ts";
import { webDiagLog } from "./diagLog.ts";

export type { HealthResponse };

export const PASSCODE_STORAGE_KEY = "castman_passcode";

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;

  constructor(status: number, code: string | undefined, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export interface PairingStartResponse {
  code: string;
  status: "pending" | "approved" | "expired";
  roomId: string;
  deviceName?: string;
  deviceModel?: string;
  createdAt: number;
  expiresAt: number;
}

export interface LatestApkInfo {
  available: boolean;
  versionName?: string;
  versionCode?: number;
  minVersionCode?: number;
  fileName?: string;
  abi?: string;
  size?: number;
  sha256?: string;
  releaseNotes?: string;
  updatedAt?: string;
  downloadUrl: string;
  versionedDownloadUrl?: string;
}

const DEFAULT_API_TIMEOUT_MS = 7_000;
const WS_CONNECT_TIMEOUT_MS = 10_000;
const WS_HEARTBEAT_INTERVAL_MS = 10_000;
const WS_PONG_TIMEOUT_MS = 6_000;

function isRetryableStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

async function fetchWithTimeout(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs = DEFAULT_API_TIMEOUT_MS,
): Promise<Response> {
  if (typeof AbortController === "undefined" || timeoutMs <= 0) {
    return fetch(input, init);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(input, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function fetchWithRetry(
  input: RequestInfo | URL,
  init: RequestInit = {},
  timeoutMs = DEFAULT_API_TIMEOUT_MS,
  retries = 1,
): Promise<Response> {
  if (typeof input === "string" && input.startsWith("/api/") && channel === "preview") {
    input += (input.includes("?") ? "&" : "?") + "channel=preview";
  }
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await fetchWithTimeout(input, init, timeoutMs);
      if (attempt < retries && isRetryableStatus(res.status)) {
        await new Promise((r) => setTimeout(r, 350));
        continue;
      }
      return res;
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 350));
        continue;
      }
    }
  }
  throw lastError;
}

export class EdgeApiClient {
  private passcode: string = (() => {
    try {
      return localStorage.getItem(PASSCODE_STORAGE_KEY) || "";
    } catch {
      return "";
    }
  })();

  setPasscode(code: string): void {
    this.passcode = code.trim();
    try {
      localStorage.setItem(PASSCODE_STORAGE_KEY, this.passcode);
    } catch {
      // ignore storage errors
    }
  }

  getPasscode(): string {
    return this.passcode;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (this.passcode) h["X-Access-Passcode"] = this.passcode;
    return h;
  }

  private async toApiError(res: Response, fallback: string): Promise<ApiError> {
    let code: string | undefined;
    let message = `${fallback} (${res.status})`;
    try {
      const body = (await res.json()) as { error?: string; message?: string };
      if (typeof body.error === "string" && body.error.length > 0) {
        code = body.error;
      }
      if (typeof body.message === "string" && body.message.length > 0) {
        message = body.message;
      }
    } catch {
      // non-JSON response body
    }
    return new ApiError(res.status, code, message);
  }

  async health(): Promise<HealthResponse> {
    const res = await fetchWithTimeout("/api/health", { cache: "no-store" }, 6_000);
    if (!res.ok) {
      throw await this.toApiError(res, "Health check failed");
    }
    return (await res.json()) as HealthResponse;
  }

  async fetchLatestApk(): Promise<LatestApkInfo> {
    const res = await fetchWithTimeout("/api/app/latest", { cache: "no-store" }, 8_000);
    if (!res.ok) {
      return { available: false, downloadUrl: "/download/castman-latest.apk" };
    }
    return (await res.json()) as LatestApkInfo;
  }

  async startPairing(
    paramsOrRoomId?:
      | string
      | {
          roomId?: string;
          browserId?: string;
          browserLabel?: string;
        },
  ): Promise<PairingStartResponse> {
    const opts =
      typeof paramsOrRoomId === "string"
        ? { roomId: paramsOrRoomId }
        : (paramsOrRoomId ?? {});
    const bodyObj: Record<string, string> = {};
    const cleanRoomId = opts.roomId?.trim();
    if (cleanRoomId) bodyObj.roomId = cleanRoomId;
    const cleanBrowserId = opts.browserId?.trim();
    if (cleanBrowserId) bodyObj.browserId = cleanBrowserId;
    const cleanBrowserLabel = opts.browserLabel?.trim();
    if (cleanBrowserLabel) bodyObj.browserLabel = cleanBrowserLabel;

    const res = await fetchWithRetry(
      "/api/pairing/start",
      {
        method: "POST",
        headers: this.headers(),
        body: Object.keys(bodyObj).length > 0 ? JSON.stringify(bodyObj) : undefined,
      },
      8_000,
      1,
    );
    if (!res.ok) {
      throw await this.toApiError(res, "Pairing start failed");
    }
    return (await res.json()) as PairingStartResponse;
  }

  async unpairRoom(
    roomId: string,
    options?: {
      by?: PeerRole;
      pairEpoch?: number;
      reason?: string;
    },
  ): Promise<{ ok: boolean; stale?: boolean; pairing?: RoomPairingState }> {
    const cleanRoomId = roomId.trim();
    const res = await fetchWithTimeout(
      `/api/room/${encodeURIComponent(cleanRoomId)}/unpair`,
      {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          by: options?.by ?? "web",
          pairEpoch: options?.pairEpoch,
          reason: options?.reason,
        }),
      },
      7_000,
    );
    if (!res.ok) {
      throw await this.toApiError(res, "Unpair failed");
    }
    return (await res.json()) as {
      ok: boolean;
      stale?: boolean;
      pairing?: RoomPairingState;
    };
  }

  async pollPairing(code: string): Promise<PairingStartResponse> {
    const res = await fetchWithTimeout(
      `/api/pairing/poll?code=${encodeURIComponent(code)}`,
      { headers: this.headers(), cache: "no-store" },
      6_000,
    );
    if (res.status === 404) {
      return {
        code,
        status: "expired",
        roomId: "",
        createdAt: 0,
        expiresAt: 0,
      };
    }
    if (!res.ok) {
      throw await this.toApiError(res, "Pairing poll failed");
    }
    return (await res.json()) as PairingStartResponse;
  }

  async checkRoomHealth(roomId: string): Promise<RoomHealthProbeStatus> {
    let res: Response;
    try {
      res = await fetchWithTimeout(
        `/api/room/${encodeURIComponent(roomId)}/health`,
        { headers: this.headers(), cache: "no-store" },
        6_000,
      );
    } catch {
      return "network_error";
    }

    if (res.status === 401) {
      return "unauthorized";
    }

    let body: RoomHealthResponse | null = null;
    try {
      body = (await res.json()) as RoomHealthResponse;
    } catch {
      body = null;
    }

    if (res.status === 400 && body?.error === "INVALID_ROOM_ID") {
      return "invalid_room";
    }
    if (res.ok && body?.ok === true) {
      return "healthy";
    }
    if (res.status >= 500 && body?.error === "ROOM_UNRECOVERABLE") {
      return "room_unrecoverable";
    }
    return "network_error";
  }
}

export interface SignalingCloseMeta {
  openedBeforeClose: boolean;
  consecutiveFailedOpens: number;
}

export type SignalingConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting";

export interface SignalingEvents {
  onStateChange?: (state: SignalingConnectionState) => void;
  onOpen?: () => void;
  onPhonePresence?: (state: PhonePresenceState) => void;
  onClose?: (code: number, reason: string, meta: SignalingCloseMeta) => void;
  onMessage: (msg: SignalingMessage) => void;
}

/**
 * Native WebSocket signaling client connecting to the Cloudflare Durable Object
 * SignalingRoom (`/ws/room/:roomId?role=web`) for pairing and hotspot SDP exchange.
 */
export class SignalingClient {
  private ws: WebSocket | null = null;
  private readonly phone = new PhonePresence();
  private reportedPresence: PhonePresenceState = "offline";
  private phoneTimer: number | null = null;
  private lastReceivedAt = 0;
  private pendingPing: { ts: number; start: number; foreground: boolean } | null = null;
  private lastRttLog = -Infinity;
  private heartbeatTimer: number | null = null;
  private pongTimeoutTimer: number | null = null;
  private connectTimeoutTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private reconnectAttempt = 0;
  private lastRepairAt = -Infinity;
  private consecutiveFailedOpens = 0;
  private roomId = "";
  private deviceName = "Web";
  private passcode = "";
  private browserId = "";
  private browserLabel = "";
  private shouldReconnect = false;
  private connState: SignalingConnectionState = "disconnected";
  private readonly clientId: string;
  private readonly events: SignalingEvents;
  private readonly onBrowserOnline = (): void => {
    if (!this.shouldReconnect || !this.roomId) return;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN ||
        this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    this.reconnectAttempt = 0;
    this.stopTimers();
    this.openSocket(false);
  };

  constructor(events: SignalingEvents) {
    this.events = events;
    const storage =
      typeof sessionStorage !== "undefined" ? sessionStorage : null;
    this.clientId = getOrCreateTabClientId(storage, () =>
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `web_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`,
    );
  }

  connect(
    roomId: string,
    deviceName: string,
    passcode = "",
    takeover = false,
    identity?: {
      browserId?: string;
      browserLabel?: string;
    },
  ): void {
    this.disconnect();
    this.roomId = roomId;
    this.lastRepairAt = -Infinity;
    this.deviceName = deviceName;
    this.passcode = passcode;
    this.browserId = identity?.browserId?.trim() ?? "";
    this.browserLabel = identity?.browserLabel?.trim() ?? "";
    this.shouldReconnect = true;
    this.reconnectAttempt = 0;
    this.consecutiveFailedOpens = 0;
    if (typeof window !== "undefined") {
      window.addEventListener("online", this.onBrowserOnline);
      document.addEventListener("visibilitychange", this.onVisibility);
    }
    this.openSocket(takeover);
  }

  setBrowserLabel(label: string): void {
    this.browserLabel = label.trim();
  }

  disconnect(): void {
    this.shouldReconnect = false;
    this.reconnectAttempt = 0;
    this.consecutiveFailedOpens = 0;
    this.stopTimers();
    if (typeof window !== "undefined") {
      window.removeEventListener("online", this.onBrowserOnline);
      document.removeEventListener("visibilitychange", this.onVisibility);
    }
    const oldWs = this.ws;
    this.ws = null;
    this.resetPhone();
    this.setConnState("disconnected");
    if (oldWs) {
      try {
        oldWs.onopen = null;
        oldWs.onmessage = null;
        oldWs.onclose = null;
        oldWs.close(1000, "client_disconnect");
      } catch {
        // ignore
      }
    }
  }

  /**
   * Stops future automatic reconnect timers (e.g. after bounded initial failures)
   * without tearing down room configuration so the user can manually retry later.
   */
  stopReconnect(): void {
    this.shouldReconnect = false;
    this.stopTimers();
    if (typeof window !== "undefined") {
      window.removeEventListener("online", this.onBrowserOnline);
      document.removeEventListener("visibilitychange", this.onVisibility);
    }
    if (!this.isConnected()) {
      this.setConnState("disconnected");
    }
  }

  send(msg: SignalingMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  getConnectionState(): SignalingConnectionState {
    return this.connState;
  }

  getPhonePresenceState(): PhonePresenceState {
    return this.phone.state;
  }

  private setConnState(next: SignalingConnectionState): void {
    if (this.connState === next) return;
    this.connState = next;
    this.events.onStateChange?.(next);
  }

  isActive(): boolean {
    return this.shouldReconnect && this.roomId.length > 0;
  }

  getRoomId(): string {
    return this.roomId;
  }

  repairSession(reason: string): boolean {
    if (!this.isActive() || !this.isConnected() || this.lanActive) return false;
    const now = performance.now();
    if (now - this.lastRepairAt < 45_000) return false;
    this.lastRepairAt = now;
    webDiagLog.warn("SIG", "rejoining paired room", { reason });
    const old = this.ws;
    this.stopTimers();
    this.openSocket(false, true);
    old?.close(1000, "signaling_repair");
    return true;
  }

  private openSocket(takeover: boolean, repair = false): void {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const params = new URLSearchParams({
      role: "web",
      name: this.deviceName,
      clientId: this.clientId,
      probe: "1",
    });
    if (this.browserId) params.set("browserId", this.browserId);
    if (this.browserLabel) params.set("browserLabel", this.browserLabel);
    if (this.passcode) params.set("passcode", this.passcode);
    if (takeover) params.set("takeover", "1");
    if (repair) params.set("repair", "1");

    if (channel === "preview") params.set("channel", channel);
    const wsUrl = `${proto}//${location.host}/ws/room/${encodeURIComponent(
      this.roomId,
    )}?${params.toString()}`;

    const ws = new WebSocket(wsUrl);
    this.ws = ws;
    this.resetPhone();
    this.setConnState(this.reconnectAttempt > 0 ? "reconnecting" : "connecting");
    let openedBeforeClose = false;

    this.connectTimeoutTimer = window.setTimeout(() => {
      this.connectTimeoutTimer = null;
      if (this.ws === ws && ws.readyState === WebSocket.CONNECTING) {
        try {
          ws.close(4000, "connect_timeout");
        } catch {
          // ignore
        }
      }
    }, WS_CONNECT_TIMEOUT_MS);

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.clearConnectTimeout();
      openedBeforeClose = true;
      this.lastReceivedAt = performance.now();
      this.lastRttLog = -Infinity;
      webDiagLog.info("SIG", "socket open", { repair });
      this.reconnectAttempt = 0;
      this.consecutiveFailedOpens = 0;
      this.setConnState("connected");
      this.startHeartbeat();
      this.events.onOpen?.();
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.lastReceivedAt = performance.now();
      try {
        const msg = JSON.parse(String(ev.data)) as SignalingMessage;
        const ping = this.pendingPing;
        if (msg.type === "pong" && ping && msg.ts === ping.ts) {
          this.clearPongTimeout();
          const rttMs = Math.round(this.lastReceivedAt - ping.start);
          if (ping.foreground || rttMs >= 2000 || this.lastReceivedAt - this.lastRttLog >= 60_000) {
            webDiagLog.info("SIG", "heartbeat pong", { rttMs, foreground: ping.foreground });
            this.lastRttLog = this.lastReceivedAt;
          }
        }
        if (
          msg.type === "command" &&
          msg.cmdType === "device.probe" &&
          msg.role === "phone"
        ) {
          this.send({ type: "command", cmdType: "web.ready" });
        }
        if (this.phone.observe(msg, performance.now())) this.pollPhone();
        this.events.onMessage(msg);
      } catch {
        // ignore malformed message
      }
    };

    ws.onclose = (ev) => this.handleClose(ws, ev, openedBeforeClose);
  }

  private handleClose(ws: WebSocket, ev: Pick<CloseEvent, "code" | "reason">, openedBeforeClose: boolean): void {
    if (this.ws !== ws) return;
    webDiagLog.warn("SIG", "socket closed", { code: ev.code });
    this.ws = null;
    this.stopTimers();
    this.resetPhone();
    if (ev.code === WS_CLOSE_CODE.REPLACED_BY_SELF) {
      return;
    }
    if (!openedBeforeClose || ev.code === 1011) {
      this.consecutiveFailedOpens++;
    } else {
      this.consecutiveFailedOpens = 0;
    }
    const meta: SignalingCloseMeta = {
      openedBeforeClose,
      consecutiveFailedOpens: this.consecutiveFailedOpens,
    };
    const willAutoReconnect =
      this.shouldReconnect &&
      ev.code !== WS_CLOSE_CODE.OCCUPIED &&
      ev.code !== WS_CLOSE_CODE.SUPERSEDED &&
      ev.code !== WS_CLOSE_CODE.PAIRING_REVOKED &&
      !isFatalRoomCloseCode(ev.code);
    this.setConnState(willAutoReconnect ? "reconnecting" : "disconnected");
    this.events.onClose?.(ev.code, ev.reason, meta);
    // Do not auto-reconnect when occupied (4001), superseded (4002), pairing revoked (4005), or fatally broken
    if (willAutoReconnect && this.shouldReconnect && !this.ws) {
      const delays = [1000, 2500, 5000, 8000, 30000, 60000];
      const delayMs =
        delays[Math.min(this.reconnectAttempt, delays.length - 1)];
      this.reconnectAttempt++;
      this.reconnectTimer = window.setTimeout(() => {
        if (this.shouldReconnect) this.openSocket(false);
      }, delayMs);
    }
  }

  private lanActive = false;

  private resetPhone(): void {
    this.phone.reset();
    this.pollPhone();
  }

  private readonly pollPhone = (): void => {
    if (this.phoneTimer !== null) {
      clearTimeout(this.phoneTimer);
      this.phoneTimer = null;
    }
    if (this.isConnected() && !document.hidden) {
      const { probe, delayMs } = this.phone.poll(performance.now(), this.lanActive);
      if (this.phone.state === "unresponsive" && this.repairSession("probe timeout")) return;
      if (probe) {
        this.send({ type: "command", cmdType: "device.probe", payload: { action: "query" } });
      }
      if (delayMs !== null) this.phoneTimer = window.setTimeout(this.pollPhone, delayMs);
    }
    if (this.reportedPresence !== this.phone.state) {
      webDiagLog.info("SIG", "phone presence", { state: this.phone.state });
      this.reportedPresence = this.phone.state;
      this.events.onPhonePresence?.(this.phone.state);
    }
  };

  setLanActive(active: boolean): void {
    if (active === this.lanActive) return;
    this.lanActive = active;
    if (this.isConnected()) {
      this.startHeartbeat();
      this.pollPhone();
    }
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer !== null) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = window.setInterval(
      () => this.checkHeartbeat(false),
      this.lanActive ? 45_000 : WS_HEARTBEAT_INTERVAL_MS,
    );
  }

  private readonly onVisibility = (): void => {
    if (!document.hidden) this.checkHeartbeat(true);
    this.pollPhone();
  };

  private checkHeartbeat(foreground: boolean): void {
    const ws = this.ws;
    if (!ws || this.connState !== "connected") return;
    // A visibility change must never extend an outstanding deadline.
    if (this.pendingPing) {
      if (performance.now() - this.pendingPing.start >= WS_PONG_TIMEOUT_MS) {
        this.failHeartbeat(ws, "heartbeat_timeout");
      }
      return;
    }
    const ping = { ts: Date.now(), start: performance.now(), foreground };
    if (!this.send({ type: "ping", ts: ping.ts })) {
      this.failHeartbeat(ws, "heartbeat_send_failed");
      return;
    }
    this.pendingPing = ping;
    this.pongTimeoutTimer = window.setTimeout(() => {
      if (this.pendingPing === ping) this.failHeartbeat(ws, "heartbeat_timeout");
    }, WS_PONG_TIMEOUT_MS);
  }

  private failHeartbeat(ws: WebSocket, reason: string): void {
    if (this.ws !== ws) return;
    const now = performance.now();
    webDiagLog.warn("SIG", "heartbeat failed", {
      reason, lastReceivedMsAgo: Math.round(now - this.lastReceivedAt),
      waitedMs: this.pendingPing ? Math.round(now - this.pendingPing.start) : 0,
      foreground: this.pendingPing?.foreground, lanActive: this.lanActive,
    });
    // Retire first. A half-open socket may never dispatch close.
    this.handleClose(ws, { code: 4000, reason }, true);
    try {
      ws.close(4000, reason);
    } catch {
      // Already retired.
    }
  }

  private clearConnectTimeout(): void {
    if (this.connectTimeoutTimer !== null) {
      clearTimeout(this.connectTimeoutTimer);
      this.connectTimeoutTimer = null;
    }
  }

  private clearPongTimeout(): void {
    this.pendingPing = null;
    if (this.pongTimeoutTimer !== null) {
      clearTimeout(this.pongTimeoutTimer);
      this.pongTimeoutTimer = null;
    }
  }

  private stopTimers(): void {
    this.clearConnectTimeout();
    this.clearPongTimeout();
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
