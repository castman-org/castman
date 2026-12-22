/**
 * Shared signaling, DataChannel control, and multi-display protocol definitions
 * used by Cloudflare Worker, Web client, and mirrored by the Android client.
 *
 * Transport architecture: car-hotspot direct LAN WebRTC (zero TURN / zero STUN).
 */

export const BROWSER_KIND = "browserKind";
export const BROWSER_KINDS = ["nio", "tesla", "byd", "car", "edge", "chrome", "firefox", "safari", "browser"] as const;
export type BrowserKind = typeof BROWSER_KINDS[number];
export const LABEL_AT = "browserLabelAt";
export const WAKE_SOCKET_PREFIX = "/ws/wake/";

export const DATA_CHANNELS = {
  CONTROL: "nc.control",
  VIDEO: ["nc.video.0", "nc.video.1", "nc.video.2"] as const,
  AUDIO: "nc.audio",
  DLNA: "nc.dlna",
} as const;

export type VideoChannelName = (typeof DATA_CHANNELS.VIDEO)[number];

export const STAGE_IDS = ["stage-0", "stage-1", "stage-2"] as const;
export type StageId = (typeof STAGE_IDS)[number];

export const HOME_SCREEN_TARGET = "@castman/home";

export function stageIdToSlotIndex(stageId: StageId): 0 | 1 | 2 {
  switch (stageId) {
    case "stage-0":
      return 0;
    case "stage-1":
      return 1;
    case "stage-2":
      return 2;
  }
}

export function slotIndexToStageId(slotIndex: number): StageId {
  if (slotIndex === 1) return "stage-1";
  if (slotIndex === 2) return "stage-2";
  return "stage-0";
}

export const NC_CMD = {
  INPUT_POINTER: "input.pointer",
  INPUT_KEY: "input.key",
  INPUT_TEXT: "input.text",
  APPS_LIST_REQ: "apps.list.req",
  APPS_LIST_RES: "apps.list.res",
  APPS_ICON_REQ: "apps.icon.req",
  APPS_ICON_RES: "apps.icon.res",
  SLOT_VISIBILITY: "slot.visibility",
  LAN_SIGNAL: "session.lanSignal",
  SURFACE_OPEN: "surface.open",
  SURFACE_CLOSE: "surface.close",
  SURFACE_RELAUNCH: "surface.relaunch",
  SURFACE_UI_FALLBACK: "surface.uiFallback",
  SURFACE_LAYOUT: "surface.layout",
  SURFACE_FULLSCREEN: "surface.fullscreen",
  SURFACE_ORIENTATION: "surface.orientation",
  SURFACE_ORIENTATION_CHANGED: "surface.orientationChanged",
  NOTIFICATION_POST: "notification.post",
  NOTIFICATION_REMOVE: "notification.remove",
  NOTIFICATION_DISMISS: "notification.dismiss",
  NOTIFICATION_LIST_REQ: "notification.list.req",
  NOTIFICATION_LIST_RES: "notification.list.res",
  DEVICE_SCREEN_POWER: "device.screenPower",
  DEVICE_SCREEN_POWER_ACK: "device.screenPowerAck",
  STREAM_QUALITY: "stream.quality",
  STREAM_TELEMETRY: "stream.telemetry",
  AUDIO_OUTPUT: "audio.output",
  SESSION_TERMINATE: "session.terminate",
} as const;

export type NcCmd = (typeof NC_CMD)[keyof typeof NC_CMD];

export type PeerRole = "web" | "phone";

export type ActivationMode = "none" | "wireless_adb" | "adb_tcpip";

export type TransportMode = "hotspot-lan";

export type TransportPath = "lan-udp" | "lan-tcp" | "lan-prflx" | "unknown";

export type QualityPreset = "auto" | "saver" | "balanced" | "hd";

export type WifiBand = "2.4g" | "5g" | "6g" | "unknown";

export type NetworkMismatchReason =
  | "no_wifi"
  | "subnet_mismatch"
  | "mdns_masked"
  | "lan_blocked";

export type PointerAction = "down" | "move" | "up" | "swipe" | "scroll";

export type PointerAxisDir = "up" | "down" | "left" | "right";

export type AudioOutputRoute = "car" | "device";

export type DeviceReadinessPayload = {
  /** 0=dev off, 1=usb debug off, 2=need wireless adb / 5555, 3=ready */
  readyState: 0 | 1 | 2 | 3;
  activationMode: ActivationMode;
  brand?: string;
  model?: string;
  appVersionName?: string;
  appVersionCode?: number;
  appBuild?: { commit: string; buildTime: string; type: string };
  protocol?: { versions: number[]; capabilities?: string[] };
  miuiInputAllowed?: boolean | null;
  notificationAccessGranted?: boolean;
  wirelessPaired?: boolean;
  wifiConnected: boolean;
  wifiBand?: WifiBand;
  wifiIp?: string;
  wifiPrefixLength?: number;
};

export type SessionNegotiatePayload = {
  iceRestart?: boolean;
};

export type NetworkMismatchPayload = {
  reason: NetworkMismatchReason;
  phoneWifiIp?: string;
  carHostIp?: string;
  detail?: string;
};

export interface AppEntry {
  name: string;
  packageName: string;
  isSystem?: boolean;
  icon?: string;
  defaultLandscape?: boolean;
  portraitOnly?: boolean;
  carUi?: boolean;
}

export interface PhoneNotificationItem {
  key: string;
  packageName: string;
  appName: string;
  title: string;
  text: string;
  postTime: number;
  icon?: string;
  category?: string;
  hasContentIntent?: boolean;
}

export interface InputPointerMessage {
  cmd: typeof NC_CMD.INPUT_POINTER;
  action: PointerAction;
  stageId: StageId;
  viewportW: number;
  viewportH: number;
  fullscreen: boolean;
  x: number;
  y: number;
  endX?: number;
  endY?: number;
  pointerId?: number;
  axisDir?: PointerAxisDir;
}

export interface InputKeyMessage {
  cmd: typeof NC_CMD.INPUT_KEY;
  keyCode: number;
  stageId?: StageId;
}

export interface InputTextMessage {
  cmd: typeof NC_CMD.INPUT_TEXT;
  text: string;
  stageId?: StageId;
}

export interface AppsListReqMessage {
  cmd: typeof NC_CMD.APPS_LIST_REQ;
}

export interface AppsListResMessage {
  cmd: typeof NC_CMD.APPS_LIST_RES;
  apps: AppEntry[];
}

export interface AppsIconReqMessage {
  cmd: typeof NC_CMD.APPS_ICON_REQ;
  packageName: string;
}

export interface AppsIconResMessage {
  cmd: typeof NC_CMD.APPS_ICON_RES;
  packageName: string;
  dataUrl: string;
}

export type AppUiMode = "native" | "car";

export interface SurfaceUiFallbackMessage {
  cmd: typeof NC_CMD.SURFACE_UI_FALLBACK;
  stageId: StageId;
  packageName: string;
}

export interface SurfaceOpenMessage {
  uiMode?: AppUiMode;
  cmd: typeof NC_CMD.SURFACE_OPEN;
  stageId: StageId;
  packageName: string;
  width?: number;
  height?: number;
  dpi?: number;
  landscape?: boolean;
  largeScreen?: boolean;
  targetBitrateBps?: number;
  maxFps?: number;
}

export interface SurfaceCloseMessage {
  cmd: typeof NC_CMD.SURFACE_CLOSE;
  stageId: StageId;
}

export interface SurfaceRelaunchMessage {
  uiMode?: AppUiMode;
  cmd: typeof NC_CMD.SURFACE_RELAUNCH;
  stageId: StageId;
  packageName: string;
}

export interface SurfaceLayoutMessage {
  cmd: typeof NC_CMD.SURFACE_LAYOUT;
  stageId: StageId;
  width: number;
  height: number;
  dpi?: number;
  landscape?: boolean;
  span?: 1 | 2;
  largeScreen?: boolean;
  targetBitrateBps?: number;
  maxFps?: number;
}

export interface SurfaceFullscreenMessage {
  cmd: typeof NC_CMD.SURFACE_FULLSCREEN;
  stageId: StageId;
  enabled: boolean;
  width?: number;
  height?: number;
  largeScreen?: boolean;
}

export interface SurfaceOrientationMessage {
  cmd: typeof NC_CMD.SURFACE_ORIENTATION;
  stageId: StageId;
  landscape: boolean;
}

export interface SurfaceOrientationChangedMessage {
  cmd: typeof NC_CMD.SURFACE_ORIENTATION_CHANGED;
  stageId: StageId;
  packageName: string;
  landscape: boolean;
  source?: "app" | "manifest" | "user";
}

export interface NotificationPostMessage {
  cmd: typeof NC_CMD.NOTIFICATION_POST;
  notification: PhoneNotificationItem;
}

export interface NotificationRemoveMessage {
  cmd: typeof NC_CMD.NOTIFICATION_REMOVE;
  key: string;
}

export interface NotificationDismissMessage {
  cmd: typeof NC_CMD.NOTIFICATION_DISMISS;
  key?: string;
  keys?: string[];
}

export interface NotificationListReqMessage {
  cmd: typeof NC_CMD.NOTIFICATION_LIST_REQ;
}

export interface NotificationListResMessage {
  cmd: typeof NC_CMD.NOTIFICATION_LIST_RES;
  notifications: PhoneNotificationItem[];
}

export interface DeviceScreenPowerMessage {
  cmd: typeof NC_CMD.DEVICE_SCREEN_POWER;
  poweredOn: boolean;
}

export interface DeviceScreenPowerAckMessage {
  cmd: typeof NC_CMD.DEVICE_SCREEN_POWER_ACK;
  poweredOn: boolean;
  applied: boolean;
}

export interface StreamSlotQualityTarget {
  staticContent?: boolean;
  stageId: StageId;
  bitrateBps: number;
  maxFps: number;
}

export interface StreamQualityMessage {
  cmd: typeof NC_CMD.STREAM_QUALITY;
  stageId?: StageId;
  bitrateBps?: number;
  maxFps?: number;
  requestKeyFrame?: boolean;
  preset?: QualityPreset;
  transportPath?: TransportPath;
  rttMs?: number;
  slots?: StreamSlotQualityTarget[];
}

export interface StreamSlotTelemetry {
  slot: number;
  encodeFps: number;
  encodeBitrateBps: number;
  dcBufferedBytes: number;
  daemonDrops: number;
  sendDrops: number;
}

export interface StreamAudioTelemetry {
  captured: number;
  silenceSkipped: number;
  dropped: number;
  dcBufferedBytes: number;
  unsupportedReason?: string;
}

export interface StreamDeviceTelemetry {
  /** Most recent real pointer down submitted to Android in this casting session. */
  touchAccepted?: boolean;
  thermalStatus: number;
  wifiFreqMhz?: number;
  wifiBand?: WifiBand;
  wifiRssiDbm?: number;
  wifiLinkMbps?: number;
}

export interface StreamTelemetryMessage {
  cmd: typeof NC_CMD.STREAM_TELEMETRY;
  slots: StreamSlotTelemetry[];
  audio: StreamAudioTelemetry;
  device: StreamDeviceTelemetry;
}

export interface AudioOutputMessage {
  cmd: typeof NC_CMD.AUDIO_OUTPUT;
  route: AudioOutputRoute;
}

export interface SessionTerminateMessage {
  cmd: typeof NC_CMD.SESSION_TERMINATE;
  reason?: string;
}

export type ControlMessage =
  | { cmd: typeof NC_CMD.SLOT_VISIBILITY; stageId: StageId; visible: boolean; policy: "light" | "deep" }
  | { cmd: typeof NC_CMD.LAN_SIGNAL; signal?: Extract<SignalingMessage, { type: "command" | "offer" | "answer" | "candidate" }> }
  | InputPointerMessage
  | InputKeyMessage
  | InputTextMessage
  | AppsListReqMessage
  | AppsListResMessage
  | AppsIconReqMessage
  | AppsIconResMessage
  | SurfaceUiFallbackMessage
  | SurfaceOpenMessage
  | SurfaceCloseMessage
  | SurfaceRelaunchMessage
  | SurfaceLayoutMessage
  | SurfaceFullscreenMessage
  | SurfaceOrientationMessage
  | SurfaceOrientationChangedMessage
  | NotificationPostMessage
  | NotificationRemoveMessage
  | NotificationDismissMessage
  | NotificationListReqMessage
  | NotificationListResMessage
  | DeviceScreenPowerMessage
  | DeviceScreenPowerAckMessage
  | StreamQualityMessage
  | StreamTelemetryMessage
  | AudioOutputMessage
  | SessionTerminateMessage;

export interface RoomPairingState {
  paired: boolean;
  pairEpoch: number;
  browserId?: string;
  browserLabel?: string;
  browserKind?: BrowserKind;
  browserLabelAt?: number;
  pairedPhoneId?: string;
  pairedPhoneName?: string;
  pairedPhoneModel?: string;
  pairedAt?: number;
  unpairedAt?: number;
  phoneStandby?: boolean;
  pendingCastRequestedAt?: number;
  pendingCastExpiresAt?: number;
}

export type SignalingCmdType =
  | "session.negotiate"
  | "session.negotiate_ack"
  | "session.start_request"
  | "session.start_ack"
  | "session.wake_request"
  | "session.wake_cancel"
  | "session.end"
  | "phone.standby"
  | "device.probe"
  | "device.readiness"
  | "web.ready"
  | "session.unavailable"
  | "network.mismatch"
  | "pairing.unpair"
  | "pairing.update_label";

/**
 * WebSocket signaling envelopes exchanged between Web, Phone, and Durable Object.
 */
export type SignalingMessage =
  | { type: "ping"; ts?: number }
  | { type: "pong"; ts?: number }
  | {
      type: "session.joined";
      roomId: string;
      role: PeerRole;
      peerId: string;
      peers: Array<{ role: PeerRole; name: string; probeCapable?: boolean }>;
      pairing?: RoomPairingState;
    }
  | { type: "pairing.state"; pairing: RoomPairingState }
  | { type: "pairing.unpaired"; pairEpoch: number; reason?: string; by?: PeerRole }
  | { type: "peer.online"; role: PeerRole; name: string; roomSize: number; probeCapable?: boolean }
  | { type: "peer.offline"; role: PeerRole; name: string; roomSize: number }
  | { type: "host.occupied"; activeName: string }
  | { type: "host.superseded"; reason: "switched" | "expired" }
  | { type: "offer"; protocol?: unknown; role?: PeerRole; sdp: string; negotiationId?: string }
  | { type: "answer"; wireVersion?: number; role?: PeerRole; sdp: string; negotiationId?: string }
  | {
      type: "candidate";
      role?: PeerRole;
      negotiationId?: string;
      candidate: string;
      sdpMid?: string | null;
      sdpMLineIndex?: number | null;
    }
  | {
      type: "command";
      cmdType: SignalingCmdType;
      role?: PeerRole;
      negotiationId?: string;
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
  PAIRING_REVOKED: 4005,
  SIGNALING_REPAIR: 4006,
  IDLE_TIMEOUT: 4007,
} as const;

export interface HealthResponse {
  ok: boolean;
  service?: string;
  transportMode: TransportMode;
  passcodeRequired: boolean;
  ts?: number;
}

export interface RoomHealthResponse {
  ok: boolean;
  roomId?: string;
  error?: string;
  message?: string;
}
