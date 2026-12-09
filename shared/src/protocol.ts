/**
 * Shared signaling, DataChannel control, and multi-display protocol definitions
 * used by Cloudflare Worker, Web client, and mirrored by the Android client.
 */

export const PACKET_TYPE = {
  VIDEO_0: 0,
  VIDEO_1: 1,
  VIDEO_2: 2,
  AUDIO: 10,
  CONTROL: 20,
} as const;

export type PacketType = (typeof PACKET_TYPE)[keyof typeof PACKET_TYPE];

export const DISPLAY_NAMES = ["display_0", "display_1", "display_2"] as const;
export type DisplayName = (typeof DISPLAY_NAMES)[number];

export const LAUNCHER_PKG = "launcher";

export const CTRL_CMD = {
  EVENT_DATA: "event_data",
  REQUEST_ALL_APPS: "cmd_request_allapp",
  RESPONSE_ALL_APPS: "cmd_response_allapp",
  UPDATE_SIDEBAR_APPS: "cmd_update_sideapp",
  GET_APP_ICON: "cmd_get_appicon",
  RESPONSE_APP_ICON: "cmd_response_appicon",
  OPEN_APP: "scrcpy_open_app",
  CLOSE_APP: "scrcpy_close_app",
  RESTART_APP: "scrcpy_restart_app",
  DOUBLE_APP: "scrcpy_double_app",
  KEY_CODE: "scrcpy_key_code",
  INJECT_TEXT: "scrcpy_inject_text",
  SCREEN_SWITCH: "scrcpy_screen_switch",
  DISPLAY_CHANGE: "scrcpy_display_change",
  DISPLAY_FULL: "cmd_display_full",
  AV_BACKPRESSURE_STATS: "av_backpressure_stats",
  BITRATE_CONTROL: "bitrate_control",
  AUDIO_ROUTE: "audio_route",
  STOP_CASTING: "stop_casting",
} as const;

export type ControlCommandType = (typeof CTRL_CMD)[keyof typeof CTRL_CMD];

export type PeerRole = "web" | "phone";

export type ActivationMethod = "none" | "wireless_adb" | "adb_tcpip";

export interface ActivationStatusPayload {
  /** 0=dev off, 1=usb debug off, 2=need wireless adb / 5555, 3=ready */
  activeStatus: 0 | 1 | 2 | 3;
  method: ActivationMethod;
  usbConnected?: boolean;
  deviceId?: string;
  brand?: string;
  model?: string;
  appVersionName?: string;
  appVersionCode?: number;
  appForeground?: boolean;
  xiaomiSecurityAdbInputEnabled?: boolean | null;
}

/**
 * Default STUN servers prioritized for Mainland China reachability,
 * with Cloudflare global STUN as fallback (omits Google STUN which is
 * unreachable in Mainland China).
 */
export const DEFAULT_STUN_URLS = [
  "stun:stun.miwifi.com:3478",
  "stun:stun.chat.bilibili.com:3478",
  "stun:stun.qq.com:3478",
  "stun:stun.cloudflare.com:3478",
] as const;

export interface IceServerEntry {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface IceServersResponse {
  iceServers: IceServerEntry[];
  hasTurn: boolean;
  provider: "cloudflare-turn" | "custom-turn" | "hybrid-turn" | "stun-only";
  ttl?: number;
}

export type TransportPath = "host" | "srflx" | "prflx" | "relay" | "unknown";

export type QualityPreset = "auto" | "saver" | "balanced" | "hd";

export interface BitrateControlMessage {
  type: typeof CTRL_CMD.BITRATE_CONTROL;
  displayName?: DisplayName;
  /** Target video bitrate in bps (e.g. 500_000 .. 6_000_000) */
  targetBitrateBps: number;
  /** Target max FPS (15..60) */
  maxFps: number;
  /** Request an immediate IDR keyframe (e.g. after packet loss) */
  requestKeyFrame?: boolean;
  /** Quality preset chosen by user */
  preset?: QualityPreset;
  /** Detected active ICE path */
  transportPath?: TransportPath;
  /** Observed RTT in ms */
  rttMs?: number;
}

export interface AppInfo {
  name: string;
  packageName: string;
  isSystem?: boolean;
  icon?: string;
}

export interface TouchEventMessage {
  type: typeof CTRL_CMD.EVENT_DATA;
  event_type: "touchstart" | "touchmove" | "touchend" | "swipe" | "pagescroll";
  displayName: DisplayName;
  webWidth: number;
  webHeight: number;
  isfullScreen: boolean;
  x: number;
  y: number;
  x2?: number;
  y2?: number;
  pointerId?: number;
  direction?: "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight";
}

export interface KeyCodeMessage {
  type: typeof CTRL_CMD.KEY_CODE;
  displayName: DisplayName;
  packageName?: string;
  keycode: number;
}

export interface InjectTextMessage {
  type: typeof CTRL_CMD.INJECT_TEXT;
  displayName: DisplayName;
  textString: string;
}

export interface ScreenSwitchMessage {
  type: typeof CTRL_CMD.SCREEN_SWITCH;
  screenOn: boolean;
}

export interface OpenAppMessage {
  type: typeof CTRL_CMD.OPEN_APP;
  displayName: DisplayName;
  packageName: string;
  width?: number;
  height?: number;
  dpi?: number;
}

export interface CloseAppMessage {
  type: typeof CTRL_CMD.CLOSE_APP;
  displayName: DisplayName;
  packageName: string;
}

export interface RestartAppMessage {
  type: typeof CTRL_CMD.RESTART_APP;
  displayName: DisplayName;
  packageName: string;
}

export interface DoubleAppMessage {
  type: typeof CTRL_CMD.DOUBLE_APP;
  displayName: DisplayName;
  packageName: string;
  space: 1 | 2;
  width?: number;
  height?: number;
}

export interface DisplayChangeMessage {
  type: typeof CTRL_CMD.DISPLAY_CHANGE;
  displayName: DisplayName;
  needLandscape: boolean;
}

export interface DisplayFullMessage {
  type: typeof CTRL_CMD.DISPLAY_FULL;
  displayName: DisplayName;
  isfull: boolean;
  width: number;
  height: number;
}

export interface RequestAllAppsMessage {
  type: typeof CTRL_CMD.REQUEST_ALL_APPS;
}

export interface ResponseAllAppsMessage {
  type: typeof CTRL_CMD.RESPONSE_ALL_APPS;
  listapp: AppInfo[];
}

export interface GetAppIconMessage {
  type: typeof CTRL_CMD.GET_APP_ICON;
  packageName: string;
}

export interface ResponseAppIconMessage {
  type: typeof CTRL_CMD.RESPONSE_APP_ICON;
  packageName: string;
  icon: string;
}

export interface AvBackpressureStatsMessage {
  type: typeof CTRL_CMD.AV_BACKPRESSURE_STATS;
  audioQueueFrames?: number;
  audioQueueMax?: number;
  audioDroppedFrames?: number;
  videoBufferedBytes?: number;
  currentBitrateBps?: number;
}

export interface AudioRouteMessage {
  type: typeof CTRL_CMD.AUDIO_ROUTE;
  /** "web" = capture REMOTE_SUBMIX to browser/car; "phone" = release capture to phone speaker/Bluetooth */
  target: "web" | "phone";
}

export interface StopCastingMessage {
  type: typeof CTRL_CMD.STOP_CASTING;
  reason?: string;
}

export type ControlMessage =
  | TouchEventMessage
  | KeyCodeMessage
  | InjectTextMessage
  | ScreenSwitchMessage
  | OpenAppMessage
  | CloseAppMessage
  | RestartAppMessage
  | DoubleAppMessage
  | DisplayChangeMessage
  | DisplayFullMessage
  | RequestAllAppsMessage
  | ResponseAllAppsMessage
  | GetAppIconMessage
  | ResponseAppIconMessage
  | AvBackpressureStatsMessage
  | BitrateControlMessage
  | AudioRouteMessage
  | StopCastingMessage;

/**
 * WebSocket signaling envelopes exchanged between Web, Phone, and Durable Object.
 */
export type SignalingMessage =
  | { type: "ping"; ts?: number }
  | { type: "pong"; ts?: number }
  | {
      type: "roomJoined";
      roomId: string;
      role: PeerRole;
      peerId: string;
      peers: Array<{ role: PeerRole; name: string }>;
    }
  | { type: "peerJoined"; role: PeerRole; name: string; roomSize: number }
  | { type: "peerLeft"; role: PeerRole; name: string; roomSize: number }
  | { type: "web:occupied"; activeName: string }
  | { type: "web:takeover-request"; requesterName: string }
  | { type: "web:superseded"; reason: "switched" | "expired" }
  | {
      type: "signal";
      signalType: "offer" | "answer" | "candidate";
      role?: PeerRole;
      sdp?: string;
      candidate?: string;
      sdpMid?: string | null;
      sdpMLineIndex?: number | null;
    }
  | {
      type: "cmd";
      cmdType:
        | "startOffer"
        | "stopCasting"
        | "webSize"
        | "phoneSize"
        | "activationStatus"
        | "activationProbe"
        | "openPhoneSetting"
        | "openPhoneSettingResult";
      role?: PeerRole;
      payload?: Record<string, unknown>;
    }
  | { type: "error"; code: string; message: string };

export const ROOM_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
export const PAIR_CODE_RE = /^[A-Z0-9]{6}$/;

export function isValidRoomId(roomId: string): boolean {
  return ROOM_ID_RE.test(roomId);
}

export const WS_CLOSE_CODE = {
  OCCUPIED: 4001,
  SUPERSEDED: 4002,
  REPLACED_BY_SELF: 4003,
  ROOM_UNRECOVERABLE: 4004,
} as const;

export interface RoomHealthResponse {
  ok: boolean;
  roomId?: string;
  error?: string;
  message?: string;
}
