import type { IceServersResponse, SignalingMessage } from "@niocast/shared";

export interface PairingStartResponse {
  code: string;
  status: "pending" | "approved" | "expired";
  roomId: string;
  deviceName?: string;
  deviceModel?: string;
  createdAt: number;
  expiresAt: number;
}

export interface HealthResponse {
  ok: boolean;
  turnConfigured: boolean;
  passcodeRequired: boolean;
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

export class EdgeApiClient {
  private passcode: string = localStorage.getItem("cast_passcode") || "";

  setPasscode(code: string): void {
    this.passcode = code.trim();
    localStorage.setItem("cast_passcode", this.passcode);
  }

  getPasscode(): string {
    return this.passcode;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (this.passcode) h["X-Access-Passcode"] = this.passcode;
    return h;
  }

  async health(): Promise<HealthResponse> {
    const res = await fetch("/api/health");
    return (await res.json()) as HealthResponse;
  }

  async fetchLatestApk(): Promise<LatestApkInfo> {
    const res = await fetch("/api/app/latest", { cache: "no-store" });
    if (!res.ok) {
      return { available: false, downloadUrl: "/download/niocast-latest.apk" };
    }
    return (await res.json()) as LatestApkInfo;
  }

  async startPairing(): Promise<PairingStartResponse> {
    const res = await fetch("/api/pairing/start", {
      method: "POST",
      headers: this.headers(),
    });
    if (!res.ok) throw new Error(`Pairing start failed (${res.status})`);
    return (await res.json()) as PairingStartResponse;
  }

  async pollPairing(code: string): Promise<PairingStartResponse> {
    const res = await fetch(
      `/api/pairing/poll?code=${encodeURIComponent(code)}`,
      { headers: this.headers() },
    );
    if (!res.ok) throw new Error(`Pairing poll failed (${res.status})`);
    return (await res.json()) as PairingStartResponse;
  }

  async fetchIceServers(roomId: string): Promise<IceServersResponse> {
    const res = await fetch(
      `/api/ice-servers?roomId=${encodeURIComponent(roomId)}`,
      { method: "POST", headers: this.headers() },
    );
    if (!res.ok) throw new Error(`ICE server fetch failed (${res.status})`);
    return (await res.json()) as IceServersResponse;
  }
}

export interface SignalingEvents {
  onOpen?: () => void;
  onClose?: (code: number, reason: string) => void;
  onMessage: (msg: SignalingMessage) => void;
}

/**
 * Native WebSocket signaling client connecting to the Cloudflare Durable Object
 * SignalingRoom (`/ws/room/:roomId?role=web`).
 */
export class SignalingClient {
  private ws: WebSocket | null = null;
  private heartbeatTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private reconnectAttempt = 0;
  private roomId = "";
  private deviceName = "Web";
  private passcode = "";
  private shouldReconnect = false;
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
    this.clientId =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : `web_${Math.random().toString(36).slice(2)}_${Date.now().toString(36)}`;
  }

  connect(
    roomId: string,
    deviceName: string,
    passcode = "",
    takeover = false,
  ): void {
    this.disconnect();
    this.roomId = roomId;
    this.deviceName = deviceName;
    this.passcode = passcode;
    this.shouldReconnect = true;
    this.reconnectAttempt = 0;
    if (typeof window !== "undefined") {
      window.addEventListener("online", this.onBrowserOnline);
    }
    this.openSocket(takeover);
  }

  disconnect(): void {
    this.shouldReconnect = false;
    this.reconnectAttempt = 0;
    this.stopTimers();
    if (typeof window !== "undefined") {
      window.removeEventListener("online", this.onBrowserOnline);
    }
    const oldWs = this.ws;
    this.ws = null;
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

  send(msg: SignalingMessage): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    this.ws.send(JSON.stringify(msg));
    return true;
  }

  isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  getRoomId(): string {
    return this.roomId;
  }

  private openSocket(takeover: boolean): void {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const params = new URLSearchParams({
      role: "web",
      name: this.deviceName,
      clientId: this.clientId,
    });
    if (this.passcode) params.set("passcode", this.passcode);
    if (takeover) params.set("takeover", "1");

    const wsUrl = `${proto}//${location.host}/ws/room/${encodeURIComponent(
      this.roomId,
    )}?${params.toString()}`;

    const ws = new WebSocket(wsUrl);
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.reconnectAttempt = 0;
      this.startHeartbeat();
      this.events.onOpen?.();
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      try {
        const msg = JSON.parse(String(ev.data)) as SignalingMessage;
        this.events.onMessage(msg);
      } catch {
        // ignore malformed message
      }
    };

    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopTimers();
      if (ev.code === 4003) {
        return;
      }
      this.events.onClose?.(ev.code, ev.reason);
      // Do not auto-reconnect when occupied (4001) or superseded (4002)
      if (this.shouldReconnect && ev.code !== 4001 && ev.code !== 4002) {
        const delays = [2500, 5000, 8000, 10000];
        const delayMs =
          delays[Math.min(this.reconnectAttempt, delays.length - 1)];
        this.reconnectAttempt++;
        this.reconnectTimer = window.setTimeout(() => {
          if (this.shouldReconnect) this.openSocket(false);
        }, delayMs);
      }
    };
  }

  private startHeartbeat(): void {
    this.stopTimers();
    this.heartbeatTimer = window.setInterval(() => {
      this.send({ type: "ping", ts: Date.now() });
    }, 20_000);
  }

  private stopTimers(): void {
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
