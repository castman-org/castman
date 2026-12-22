/// <reference types="vite/client" />
import "./styles/main.css";
import { AppUiPreferences, renderAppUi } from "./core/appUi";
import { isLegacyPhone, reminderDue } from "./core/legacyMigration";
import QRCode from "qrcode";
import {
  HOME_SCREEN_TARGET,
  isValidRoomId,
  NC_CMD,
  STAGE_IDS,
  type AppEntry,
  type AudioOutputRoute,
  type ControlMessage,
  type DeviceReadinessPayload,
  type NetworkMismatchPayload,
  type PhoneNotificationItem,
  type QualityPreset,
  type RoomPairingState,
  type SignalingMessage,
  type StageId,
  type StreamTelemetryMessage,
} from "@castman/shared";
import {
  ALPHA_INDEX_LETTERS,
  groupAppsAlphabetically,
  pickAlphaIndexLetter,
} from "./core/appSort.ts";
import {
  formatCompactBuildBadge,
  formatBuildDetails,
  formatBuildTime,
  formatDetailedBuildInfo,
  getWebBuildInfo,
  type WebBuildInfo,
} from "./core/buildInfo.ts";
import {
  createWebUpdateChecker,
  prepareAndReloadForUpdate,
  stripForceReloadParam,
} from "./core/versionCheck.ts";
import {
  formatCastStatusText,
  formatNetworkMismatchGuidance,
  formatSignalingBadgeState,
  shouldIgnoreSignalingPeerOffline,
} from "./core/connectionPolicy.ts";
import { DisplaySlot } from "./core/displaySlot.ts";
import { AppIconCache } from "./core/iconCache.ts";
import { isCinemaApp, SteeringWheelMediaController } from "./core/mediaKey.ts";
import {
  evaluatePhoneAppVersion,
  resolvePhoneBrand,
} from "./core/phoneBrand.ts";
import { formatTouchDiagnostics } from "./core/touchDiagnostics.ts";
import {
  buildNotificationDismissCommand,
  countNotificationsByPackage,
  createNotificationItemElement,
  formatNotificationBadgeCount,
  removeNotificationByKey,
  syncElementNotificationBadge,
} from "./core/notifications.ts";
import {
  canReuseCachedPairingGrant,
  defaultBrowserLabel,
  evaluatePairingStartError,
  evaluateRoomHealthProbeResult,
  evaluateSignalingCloseRecovery,
  getOrCreateBrowserId,
  isFatalRoomErrorCode,
  loadBrowserLabel,
  MAX_AUTO_ROOM_REGENERATIONS,
  PAIRING_GRANT_STORAGE_KEY,
  resolveInitialRoom,
  ROOM_STORAGE_KEY,
  saveBrowserLabel,
  shouldStopSignalingAutoReconnect,
  type CachedPairingGrant,
} from "./core/roomPolicy.ts";
import {
  ApiError,
  EdgeApiClient,
  SignalingClient,
  type LatestApkInfo,
  type PairingStartResponse,
  type SignalingConnectionState,
} from "./core/signaling.ts";
import {
  resolveAppSize,
  type AppSize,
  computeStageLayout,
  shouldKeepSlotActive,
  isValidSlotCombination,
  pickSlotToReplace,
  resolveEffectiveLargeScreen,
  type LargeScreenPolicy,
} from "./core/slotLayout.ts";
import {
  exitNativeFullscreen,
  getNativeFullscreenElement,
  initAutoTheme,
  initViewportLayout,
  requestNativeFullscreen,
  setupCarFullscreenBanner,
} from "./core/themeAndEnv.ts";
import { WebRtcManager, type TransportDiagnostics } from "./core/webrtc.ts";
import { formatMetricsBadgeText } from "./core/videoDecoder.ts";
import { protocolLabel, webProtocol } from "./core/wireNegotiation.ts";
import { formatAndroidVersion, getDiagnosticVersions } from "./core/diagnosticVersions.ts";
import { VideoHealth } from "./core/videoHealth.ts";
import { webDiagLog } from "./core/diagLog.ts";
import "./styles/diagnostics.css";
import "./styles/cockpit.css";
import { CarDiagnosticsWorkbench } from "./diagnostics/carDiagnosticsWorkbench.ts";
import type { DlnaStageController } from "./dlna/dlnaPlayer.ts";

const $ = <T extends HTMLElement>(id: string): T =>
  document.getElementById(id) as T;

const api = new EdgeApiClient();
const iconCache = new AppIconCache();
const themeCtrl = initAutoTheme(syncThemeUi);

// UI elements — Topbar & Dock
const connDot = $<HTMLElement>("conn-dot");
const signalingBadge = $<HTMLButtonElement>("signaling-badge");
const signalingDot = $<HTMLElement>("signaling-dot");
const signalingBadgeText = $<HTMLElement>("signaling-badge-text");
const metricsBadge = $<HTMLElement>("metrics-badge");
const btnBrowserLabel = $<HTMLButtonElement>("btn-browser-label");
const browserLabelText = $<HTMLElement>("browser-label-text");
const btnImmersive = $<HTMLButtonElement>("btn-immersive");
const btnTheme = $<HTMLButtonElement>("btn-theme");
const immersiveExitZone = $<HTMLElement>("immersive-exit-zone");
const notifUnreadBadge = $<HTMLElement>("notif-unread-badge");
const btnControlCenter = $<HTMLButtonElement>("btn-control-center");

const sidebar = $<HTMLElement>("sidebar");
const btnDockDlna = $<HTMLButtonElement>("btn-dock-dlna");
const btnLauncherToggle = $<HTMLButtonElement>("btn-launcher-toggle");
const btnDockUnpinDone = $<HTMLButtonElement>("btn-dock-unpin-done");
const sidebarPinned = $<HTMLElement>("sidebar-pinned");
const btnDockScreen = $<HTMLButtonElement>("btn-dock-screen");
const dockScreenPopover = $<HTMLElement>("dock-screen-popover");
const dockScreenPopoverTitle = $<HTMLElement>("dock-screen-popover-title");
const dockScreenPopoverSub = $<HTMLElement>("dock-screen-popover-sub");
const btnDockNotif = $<HTMLButtonElement>("btn-dock-notif");
const btnDockControl = $<HTMLButtonElement>("btn-dock-control");

// UI elements — Pairing / Online Standby / Occupied View
const pairingView = $<HTMLElement>("pairing-view");
const pairingCheck = $<HTMLElement>("pairing-check");
const unpairedPanel = $<HTMLElement>("unpaired-panel");
const pairedStandbyPanel = $<HTMLElement>("paired-standby-panel");
const occupiedPanel = $<HTMLElement>("occupied-panel");
const occupiedTitle = $<HTMLElement>("occupied-title");
const occupiedDesc = $<HTMLElement>("occupied-desc");
const standbyDeviceIcon = $<HTMLElement>("standby-device-icon");
const pairedPhoneTitle = $<HTMLElement>("paired-phone-title");
const pairedPhonePresence = $<HTMLElement>("paired-phone-presence");
const pairedPhonePresenceText = $<HTMLElement>("paired-phone-presence-text");
const pairedReadinessSummary = $<HTMLElement>("paired-readiness-summary");
const pairedAppVersion = $<HTMLElement>("paired-app-version");
const btnPairedAppUpdate = $<HTMLButtonElement>("btn-paired-app-update");
const btnStandbyStartCast = $<HTMLButtonElement>("btn-standby-start-cast");
const btnStandbyUnpair = $<HTMLButtonElement>("btn-standby-unpair");
const btnStandbyDiag = $<HTMLButtonElement>("btn-standby-diag");
const btnStandbyActivateGuide = $<HTMLButtonElement>("btn-standby-activate-guide");
const btnStandbyDownload = $<HTMLButtonElement>("btn-standby-download");

const qrBox = $<HTMLElement>("qr-box");
const pairingCodePill = $<HTMLElement>("pairing-code-pill");
const pairingCodeValue = $<HTMLElement>("pairing-code-value");
const passcodeRow = $<HTMLElement>("passcode-row");
const passcodeForm = document.getElementById("passcode-form") as HTMLFormElement | null;
const passcodeInput = $<HTMLInputElement>("passcode-input");
const btnPasscodeSubmit = $<HTMLButtonElement>("btn-passcode-submit");
const phoneStatusBox = $<HTMLElement>("phone-status-box");
const phoneStatusTitle = $<HTMLElement>("phone-status-title");
const phoneStatusDesc = $<HTMLElement>("phone-status-desc");
const btnStartCast = $<HTMLButtonElement>("btn-start-cast");
const btnRetryConnect = $<HTMLButtonElement>("btn-retry-connect");
const btnResetConnection = $<HTMLButtonElement>("btn-reset-connection");
const btnTakeover = $<HTMLButtonElement>("btn-takeover");
const btnReinitRoom = $<HTMLButtonElement>("btn-reinit-room");

// UI elements — Cast Workspace (Launcher Pad + Stage)
const castView = $<HTMLElement>("cast-view");
const launcherPad = $<HTMLElement>("launcher-pad");
const stageContainer = $<HTMLElement>("stage-container");
const dlnaStage = $<HTMLElement>("dlna-stage");
const btnDlnaMirror = $<HTMLButtonElement>("btn-dlna-mirror");
const btnDlnaFullscreen = $<HTMLButtonElement>("btn-dlna-fullscreen");
const dlnaFullscreenText = $<HTMLElement>("dlna-fullscreen-text");
const stageFocusBanner = $<HTMLElement>("stage-focus-banner");
const stageFocusText = $<HTMLElement>("stage-focus-text");
const btnExitSlotFull = $<HTMLButtonElement>("btn-exit-slot-full");
const slotsStage = $<HTMLElement>("slots-stage");
const slotsWrapper = $<HTMLElement>("slots-wrapper");
const btnAddSlot = $<HTMLButtonElement>("btn-add-slot");
const launcherNotifStrip = $<HTMLElement>("launcher-notif-strip");
const launcherNotifText = $<HTMLButtonElement>("launcher-notif-text");
const btnLauncherNotifAll = $<HTMLButtonElement>("btn-launcher-notif-all");
const launcherAppCount = $<HTMLElement>("launcher-app-count");
const appsGrid = $<HTMLElement>("apps-grid");
const appsAlphaIndex = $<HTMLElement>("apps-alpha-index");
const appsAlphaBubble = $<HTMLElement>("apps-alpha-bubble");
const appsSearchInput = $<HTMLInputElement>("apps-search-input");
const btnHomeView = $<HTMLButtonElement>("btn-home-view");
const btnLauncherStopCast = $<HTMLButtonElement>("btn-launcher-stop-cast");

// UI elements — Control Center, Notifications, Modals
const controlCenterModal = $<HTMLElement>("control-center-modal");
const qualityPills = $<HTMLElement>("quality-pills");
const largeScreenPills = $<HTMLElement>("large-screen-pills");
const btnAudioRoute = $<HTMLButtonElement>("btn-audio-route");
const audioRouteSub = $<HTMLElement>("audio-route-sub");
const btnScreenToggle = $<HTMLButtonElement>("btn-screen-toggle");
const screenToggleSub = $<HTMLElement>("screen-toggle-sub");
const btnCcTheme = $<HTMLButtonElement>("btn-cc-theme");
const ccThemeIcon = document.getElementById("cc-theme-icon") as SVGElement | null;
const ccThemeSub = $<HTMLElement>("cc-theme-sub");
const diagTileSub = $<HTMLElement>("diag-tile-sub");
const ccMuteRow = $<HTMLElement>("cc-mute-row");
const btnMuteAudio = $<HTMLButtonElement>("btn-mute-audio");
const btnCcImmersive = $<HTMLButtonElement>("btn-cc-immersive");
const ccImmersiveLabel = $<HTMLElement>("cc-immersive-label");
const btnStopCast = $<HTMLButtonElement>("btn-stop-cast");
const btnUnpairOpen = $<HTMLButtonElement>("btn-unpair-open");
const btnDiagReinitRoom = $<HTMLButtonElement>("btn-diag-reinit-room");

const notifBannerWrap = $<HTMLElement>("notif-banner-wrap");
const notifBannerCard = $<HTMLElement>("notif-banner-card");
const notifBannerIcon = $<HTMLElement>("notif-banner-icon");
const notifBannerApp = $<HTMLElement>("notif-banner-app");
const notifBannerTitle = $<HTMLElement>("notif-banner-title");
const notifBannerText = $<HTMLElement>("notif-banner-text");
const btnNotifBannerOpen = $<HTMLButtonElement>("btn-notif-banner-open");
const btnNotifBannerClose = $<HTMLButtonElement>("btn-notif-banner-close");
const notifCenterModal = $<HTMLElement>("notif-center-modal");
const btnToggleDrivingDnd = $<HTMLButtonElement>("btn-toggle-driving-dnd");
const btnNotifClear = $<HTMLButtonElement>("btn-notif-clear");
const notifCenterList = $<HTMLElement>("notif-center-list");

const renameBrowserModal = $<HTMLElement>("rename-browser-modal");
const renameBrowserInput = $<HTMLInputElement>("rename-browser-input");
const btnRenameSave = $<HTMLButtonElement>("btn-rename-save");
const unpairConfirmModal = $<HTMLElement>("unpair-confirm-modal");
const btnUnpairConfirm = $<HTMLButtonElement>("btn-unpair-confirm");

const toastContainer = $<HTMLElement>("toast-container");
const diagMismatchAlert = $<HTMLElement>("diag-mismatch-alert");

// Persistent identity & user prefs
const PINNED_STORAGE_KEY = "castman_pinned_apps";
const RECENT_STORAGE_KEY = "castman_recent_apps";
const ORIENTATION_PREFS_STORAGE_KEY = "castman_app_orientation_prefs";
const LARGE_SCREEN_POLICY_STORAGE_KEY = "castman_large_screen_policy";
const AUDIO_ROUTE_STORAGE_KEY = "castman_audio_route";
const DRIVING_DND_STORAGE_KEY = "castman_driving_dnd";
const MAX_RECENT_APPS = 3;
const DEFAULT_PINNED_APPS = [
  "com.autonavi.minimap",
  "com.netease.cloudmusic",
  "com.ss.android.ugc.aweme",
  "com.tencent.mm",
];
const DRIVING_DND_ALLOWLIST = new Set([
  "com.autonavi.minimap",
  "com.baidu.BaiduMap",
  "com.tencent.map",
  "com.tencent.mm",
]);

function getSafeStorage(): Storage | undefined {
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

function generateBrowserId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `br_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

const browserId = getOrCreateBrowserId(getSafeStorage(), generateBrowserId);
let browserLabel = loadBrowserLabel(
  getSafeStorage(),
  typeof navigator !== "undefined" ? navigator.userAgent : "",
  browserId,
);

const labelClockKey = "castman.labelAt." + browserId;
let labelAt = 0;
try { labelAt = Number(getSafeStorage()?.getItem(labelClockKey)) || 0; } catch { /* memory only */ }

function persistLabelClock(at: number) {
  labelAt = at;
  try { getSafeStorage()?.setItem(labelClockKey, String(at)); } catch { /* memory only */ }
}

function sendBrowserLabel() {
  signaling.send({ type: "command", cmdType: "pairing.update_label",
    payload: { label: browserLabel, browserLabelAt: labelAt } });
}

// Application state
let currentRoomId = "";
let roomPairingState: RoomPairingState | null = null;
let occupiedMode: "occupied" | "superseded" | null = null;
let pairingPollTimer: number | null = null;
let wakeExpiryTimer: number | null = null;
let pairingFlowSeq = 0;
let pairingRequestInFlight = false;
let pairingNeedsOnlineRetry = false;
let probingRoomHealth = false;
let lastRoomProbeAt = 0;
let lastRoomProbedId = "";
let regeneratingRoom = false;
let autoRegenerateCount = 0;
let phoneOnline = false;
let phoneCheck: "checking" | "unresponsive" | null = null;
let phoneScreenOn = true;
let pendingAutoScreenOffPopover = false;
let hasPresentedWindow = false;
let dockScreenPopoverTimer: number | null = null;
let audioRouteTarget = loadAudioRoute();
let phoneReadiness: DeviceReadinessPayload | null = null;
let touchReadinessAt = -Infinity;
let touchTelemetryAt = -Infinity;
let touchAccepted: boolean | undefined;
let lastKnownPhoneVersion: {
  phoneKey: string;
  appVersionName?: string;
  appVersionCode?: number;
} | null = null;
let allApps: AppEntry[] = [];
const uiPreferences = new AppUiPreferences();
let showAllUiModes = false;

function uiPhone() {
  return roomPairingState?.pairedPhoneId || currentRoomId;
}

function useCarUi(pkg: string) {
  return uiPreferences.mode(uiPhone(), allApps.find(app => app.packageName === pkg)) === "car";
}

function refreshAppUi() {
  if (controlCenterModal.style.display !== "flex") return;
  const active = getOrderedActiveSlots();
  renderAppUi(allApps, new Set(active.map(s => s.packageName)), showAllUiModes,
    app => uiPreferences.mode(uiPhone(), app),
    (app, mode) => {
      const phone = uiPhone();
      const before = uiPreferences.mode(phone, app);
      const persisted = uiPreferences.set(phone, app, mode);
      const slot = active.find(s => s.packageName === app.packageName);
      if (slot && !slot.relaunch()) {
        uiPreferences.set(phone, app, before);
        showToast("连接不可用，未切换界面", "warn");
      } else {
        if (slot) {
          slot.syncActionButtonStates();
          webrtc.resetSlotAssembler(slot.index);
        }
        if (!persisted) showToast("无法保存设置，仅本次连接生效", "warn");
      }
      refreshAppUi();
    });
}
webDiagLog.info("APP", "page loaded", { ...getWebBuildInfo(), online: navigator.onLine });
window.setInterval(() => webDiagLog.prune(), 60_000);
for (const event of ["online", "offline", "pagehide", "pageshow"] as const) {
  window.addEventListener(event, () => webDiagLog.info("APP", event));
}
document.addEventListener("visibilitychange", () => webDiagLog.info("APP", document.visibilityState));
window.addEventListener("error", (event) => {
  webDiagLog.error("APP", "uncaught error", {
    kind: event.error?.name, line: event.lineno, column: event.colno,
    file: event.filename?.split(/[?#]/)[0].split("/").pop(),
  });
});
window.addEventListener("unhandledrejection", (event) => {
  webDiagLog.error("APP", "unhandled rejection", { kind: event.reason?.name ?? typeof event.reason });
});
function isPortraitOnly(pkg: string): boolean {
  return !useCarUi(pkg) && allApps.some((app) => app.packageName === pkg && app.portraitOnly === true);
}
let lastThermalWarnAt = 0;
let lastDecoderErrorToastAt = 0;
let audioUnsupportedWarned = false;

let carView: "launcher" | "stage" | "dlna" = "launcher";
let dlnaController: DlnaStageController | null = null;
let dlnaAttachSeq = 0;
let immersiveMode = false;
let dockUnpinMode = false;
let slotVisualOrder: StageId[] = [...STAGE_IDS];
const appSizes = loadAppSizes();
let largeScreenPolicy: LargeScreenPolicy = loadLargeScreenPolicy();
let drivingDndEnabled = loadDrivingDndPref();
let phoneNotifications: PhoneNotificationItem[] = [];
let unreadNotifCount = 0;
let notifBannerTimer: number | null = null;
let activeBannerNotification: PhoneNotificationItem | null = null;

interface ConnectionErrorState {
  kind: "network_mismatch" | "fatal" | "unavailable" | "signaling";
  title: string;
  desc: string;
  canRetry: boolean;
}

let activeConnectionError: ConnectionErrorState | null = null;
let isNegotiatingConnection = false;
let skipPendingPermission: (() => void) | undefined;

function loadAppSizes(): Record<string, AppSize> {
  try {
    const raw = localStorage.getItem(ORIENTATION_PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const out: Record<string, AppSize> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "boolean") {
          out[k] = v ? "landscape" : "1x";
        } else if (v === "1x" || v === "2x" || v === "landscape") {
          out[k] = v;
        }
      }
      return out;
    }
  } catch {
    // ignore storage errors
  }
  return {};
}

function saveAppSize(pkg: string, size: AppSize): void {
  if (!pkg || pkg === HOME_SCREEN_TARGET) return;
  appSizes[pkg] = size;
  try {
    localStorage.setItem(
      ORIENTATION_PREFS_STORAGE_KEY,
      JSON.stringify(appSizes),
    );
  } catch {
    // ignore storage quota errors
  }
}

function loadLargeScreenPolicy(): LargeScreenPolicy {
  try {
    const raw = localStorage.getItem(LARGE_SCREEN_POLICY_STORAGE_KEY);
    if (raw === "off" || raw === "wide" || raw === "always") {
      return raw;
    }
  } catch {
    // ignore storage errors
  }
  return "wide";
}

function saveLargeScreenPolicy(policy: LargeScreenPolicy): void {
  try {
    localStorage.setItem(LARGE_SCREEN_POLICY_STORAGE_KEY, policy);
  } catch {
    // ignore storage quota errors
  }
}

function resolvePreferredLargeScreen(
  pkg: string,
  opts: { landscape: boolean; space: 1 | 2; isFullscreen: boolean },
): boolean {
  return resolveEffectiveLargeScreen({
    packageName: pkg,
    homeTarget: HOME_SCREEN_TARGET,
    policy: largeScreenPolicy,
    landscape: opts.landscape,
    space: opts.space,
    isFullscreen: opts.isFullscreen,
  });
}

function syncLargeScreenPolicyUI(): void {
  largeScreenPills
    .querySelectorAll<HTMLButtonElement>("[data-large-screen]")
    .forEach((pill) => {
      pill.classList.toggle(
        "active",
        pill.dataset.largeScreen === largeScreenPolicy,
      );
    });
}

function loadDrivingDndPref(): boolean {
  try {
    return localStorage.getItem(DRIVING_DND_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function saveDrivingDndPref(enabled: boolean): void {
  try {
    localStorage.setItem(DRIVING_DND_STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // ignore
  }
}

function refreshBrowserLabelUI(): void {
  browserLabelText.textContent = browserLabel;
}

function isPendingWakeActive(state: RoomPairingState | null = roomPairingState): boolean {
  return Boolean(
    state?.paired &&
      state.pendingCastExpiresAt &&
      state.pendingCastExpiresAt > Date.now(),
  );
}

function syncWakeExpiryTimer(): void {
  if (wakeExpiryTimer !== null) {
    clearTimeout(wakeExpiryTimer);
    wakeExpiryTimer = null;
  }
  const expiresAt = roomPairingState?.pendingCastExpiresAt;
  if (!roomPairingState?.paired || !expiresAt) return;
  const remainingMs = expiresAt - Date.now();
  if (remainingMs <= 0) return;
  wakeExpiryTimer = window.setTimeout(() => {
    wakeExpiryTimer = null;
    updatePairingUiVisibility();
    updatePhoneStatusCard();
  }, remainingMs + 50);
}

function clearConnectionUiState(): void {
  activeConnectionError = null;
  isNegotiatingConnection = false;
  phoneStatusBox.classList.remove("error", "connecting");
  btnRetryConnect.style.display = "none";
  btnResetConnection.style.display = "none";
  btnStartCast.disabled = false;
  btnStartCast.textContent = "开始投屏";
  updatePairingUiVisibility();
}

function showConnectionProgress(title: string, desc: string): void {
  activeConnectionError = null;
  isNegotiatingConnection = true;
  setConnectionIndicator("connecting", title);
  if (!isInActiveCast()) {
    phoneStatusBox.style.display = "block";
    phoneStatusBox.classList.remove("error");
    phoneStatusBox.classList.add("connecting");
    phoneStatusTitle.textContent = title;
    phoneStatusDesc.textContent = desc;
    btnStartCast.style.display = "none";
    btnRetryConnect.style.display = "none";
    btnResetConnection.style.display = "inline-block";
    btnStandbyStartCast.disabled = true;
    btnStandbyStartCast.textContent = "连接中…";
  }
}

function showConnectionError(err: ConnectionErrorState): void {
  if (activeConnectionError !== err) webDiagLog.warn("APP", "connection error", { kind: err.kind, title: err.title });
  activeConnectionError = err;
  isNegotiatingConnection = false;
  if (skipPendingPermission) {
    skipPendingPermission();
    skipPendingPermission = undefined;
  }
  setConnectionIndicator("error", err.title);
  if (!isInActiveCast()) {
    phoneStatusBox.style.display = "block";
    phoneStatusBox.classList.remove("connecting");
    phoneStatusBox.classList.add("error");
    phoneStatusTitle.textContent = err.title;
    phoneStatusDesc.textContent = err.desc;
    btnStartCast.style.display = "none";
    btnRetryConnect.style.display = err.canRetry ? "inline-block" : "none";
    btnResetConnection.style.display = "inline-block";
    btnStandbyStartCast.disabled = phoneCheck === "checking";
    if (phoneCheck === "checking") {
      btnStandbyStartCast.textContent = "正在确认手机状态…";
    } else if (phoneOnline) {
      btnStandbyStartCast.textContent = "重试投屏";
    } else if (isPendingWakeActive()) {
      btnStandbyStartCast.textContent = "取消远程唤醒";
    } else {
      btnStandbyStartCast.textContent = "远程唤醒并开始投屏";
    }
  }
}

function readStoredRoomId(): string | null {
  try {
    return localStorage.getItem(ROOM_STORAGE_KEY);
  } catch {
    return null;
  }
}

function saveStoredRoomId(roomId: string): void {
  try {
    localStorage.setItem(ROOM_STORAGE_KEY, roomId);
  } catch {
    // ignore storage errors
  }
}

function readCachedPairingGrant(): CachedPairingGrant | null {
  try {
    const raw = localStorage.getItem(PAIRING_GRANT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<CachedPairingGrant>;
    if (
      typeof parsed.code === "string" &&
      typeof parsed.roomId === "string" &&
      (parsed.status === "pending" ||
        parsed.status === "approved" ||
        parsed.status === "expired") &&
      typeof parsed.expiresAt === "number"
    ) {
      return {
        code: parsed.code,
        roomId: parsed.roomId,
        status: parsed.status,
        expiresAt: parsed.expiresAt,
      };
    }
  } catch {
    // ignore malformed cache
  }
  return null;
}

function saveCachedPairingGrant(grant: CachedPairingGrant): void {
  try {
    localStorage.setItem(PAIRING_GRANT_STORAGE_KEY, JSON.stringify(grant));
  } catch {
    // ignore storage errors
  }
}

function clearCachedPairingGrant(): void {
  try {
    localStorage.removeItem(PAIRING_GRANT_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

function clearStoredRoomState(): void {
  try {
    localStorage.removeItem(ROOM_STORAGE_KEY);
    localStorage.removeItem(PAIRING_GRANT_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

function syncUrlRoomParam(nextRoomId: string | null): void {
  try {
    const url = new URL(location.href);
    if (!url.searchParams.has("room")) return;
    if (nextRoomId) {
      url.searchParams.set("room", nextRoomId);
    } else {
      url.searchParams.delete("room");
    }
    history.replaceState(null, "", url.toString());
  } catch {
    // ignore history errors in restricted WebViews
  }
}

function loadStringArray(key: string, fallback: string[]): string[] {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return [...fallback];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (x): x is string => typeof x === "string" && x.length > 0,
      );
    }
  } catch {
    // ignore malformed storage
  }
  return [...fallback];
}

let pinnedPackages: string[] = loadStringArray(
  PINNED_STORAGE_KEY,
  DEFAULT_PINNED_APPS,
);
let recentPackages: string[] = loadStringArray(RECENT_STORAGE_KEY, []);
const requestedIcons = new Set<string>();
let slots: DisplaySlot[] = [];

function saveDockPrefs(): void {
  try {
    localStorage.setItem(PINNED_STORAGE_KEY, JSON.stringify(pinnedPackages));
    localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(recentPackages));
  } catch {
    // ignore storage quota errors
  }
}

function recordRecentApp(pkg: string): void {
  if (!pkg || pkg === HOME_SCREEN_TARGET) return;
  recentPackages = [pkg, ...recentPackages.filter((p) => p !== pkg)].slice(
    0,
    12,
  );
  saveDockPrefs();
  renderSidebarPinned();
}

function setDockUnpinMode(enabled: boolean): void {
  const next = enabled && pinnedPackages.length > 0;
  dockUnpinMode = next;
  sidebar.classList.toggle("dock-unpin-mode", next);
  btnDockUnpinDone.style.display = next ? "inline-flex" : "none";
}

function togglePinApp(pkg: string, label?: string): void {
  if (!pkg || pkg === HOME_SCREEN_TARGET) return;
  const idx = pinnedPackages.indexOf(pkg);
  if (idx >= 0) {
    pinnedPackages.splice(idx, 1);
    showToast(`已取消固定「${label ?? pkg}」`, "info");
  } else {
    pinnedPackages.push(pkg);
    showToast(`已固定「${label ?? pkg}」到左侧 Dock`, "success");
  }
  if (pinnedPackages.length === 0) {
    setDockUnpinMode(false);
  }
  saveDockPrefs();
  renderSidebarPinned();
  if (castView.style.display !== "none" && carView === "launcher") {
    renderAppsGrid();
  }
}

function unpinApp(pkg: string, label?: string): void {
  const idx = pinnedPackages.indexOf(pkg);
  if (idx < 0) return;
  pinnedPackages.splice(idx, 1);
  showToast(`已移除固定「${label ?? pkg}」`, "info");
  if (pinnedPackages.length === 0) {
    setDockUnpinMode(false);
  }
  saveDockPrefs();
  renderSidebarPinned();
  if (castView.style.display !== "none" && carView === "launcher") {
    renderAppsGrid();
  }
}

function showToast(
  message: string,
  kind: "info" | "success" | "warn" | "error" = "info",
): void {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = message;
  toastContainer.appendChild(el);
  window.setTimeout(() => el.remove(), 4500);
}

function setConnectionIndicator(
  state: "idle" | "connecting" | "online" | "error",
  text: string,
): void {
  connDot.className = `status-dot ${state === "idle" ? "" : state}`;
  btnBrowserLabel.title = `${browserLabel} · ${text}（点击修改当前车机名称）`;
}

function updateSignalingBadge(
  state: SignalingConnectionState = signaling.getConnectionState(),
): void {
  const desc = formatSignalingBadgeState(state);
  signalingDot.className = `status-dot ${desc.dotClass}`;
  signalingBadgeText.textContent = desc.label;
  signalingBadge.title = desc.title;
  signalingBadge.dataset.state = state;
}

const THEME_SUN_SVG = `<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/>`;
const THEME_MOON_SVG = `<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>`;

function syncThemeUi(): void {
  const mode = themeCtrl.getMode();
  const svgMarkup = mode === "dark" ? THEME_SUN_SVG : THEME_MOON_SVG;
  const topSvg = btnTheme.querySelector("svg");
  if (topSvg) topSvg.innerHTML = svgMarkup;
  if (ccThemeIcon) ccThemeIcon.innerHTML = svgMarkup;
  ccThemeSub.textContent = mode === "dark" ? "夜间雪松深空" : "日间天光浅境";
}

function isInActiveCast(): boolean {
  return castView.style.display !== "none" && webrtc.isSessionActive();
}

function getOrderedActiveSlots(): DisplaySlot[] {
  const playingById = new Map<StageId, DisplaySlot>();
  for (const s of slots) {
    if (s.isPlaying) playingById.set(s.stageId, s);
  }
  const ordered: DisplaySlot[] = [];
  for (const id of slotVisualOrder) {
    const slot = playingById.get(id);
    if (slot) ordered.push(slot);
  }
  return ordered;
}

function updateDockBadgesAndChrome(): void {
  const activeCount = slots.filter((s) => s.isPlaying).length;
  const canImmersive = activeCount > 0 || carView === "dlna";
  document.documentElement.toggleAttribute(
    "data-playing-stage",
    carView === "stage" && castView.style.display !== "none" && activeCount > 0,
  );
  btnLauncherToggle.classList.toggle("active", carView === "launcher");
  btnDockDlna.classList.toggle("active", carView === "dlna");
  btnDlnaFullscreen.setAttribute("aria-pressed", immersiveMode ? "true" : "false");
  dlnaFullscreenText.textContent = immersiveMode ? "退出全屏" : "全屏";
  btnImmersive.style.display =
    castView.style.display !== "none" && canImmersive
      ? "inline-flex"
      : "none";
  btnCcImmersive.disabled = !canImmersive;
  ccImmersiveLabel.textContent =
    canImmersive ? "全屏模式" : "打开应用后可开启全屏模式";
  btnCcImmersive.title =
    canImmersive
      ? "进入全屏模式（隐藏全部控件，仅保留当前舞台）"
      : "打开应用后可开启全屏模式";
}

function setImmersiveMode(
  enabled: boolean,
  options?: { syncBrowserFullscreen?: boolean },
): void {
  const syncBrowserFs = options?.syncBrowserFullscreen ?? true;
  const active = getOrderedActiveSlots();
  const canImmersive = active.length > 0 || carView === "dlna";
  const next = Boolean(
    enabled && castView.style.display !== "none" && canImmersive,
  );
  if (immersiveMode === next) {
    if (!next && syncBrowserFs && getNativeFullscreenElement(document)) {
      void exitNativeFullscreen(document);
    }
    return;
  }
  if (next) {
    hideDockScreenPopover();
  }
  immersiveMode = next;
  webDiagLog.info("APP", "immersive", { enabled: next, slots: active.length, carView });
  document.documentElement.setAttribute("data-immersive", next ? "true" : "false");
  if (carView === "dlna") {
    document.documentElement.setAttribute("data-immersive-flush", next ? "true" : "false");
  }
  immersiveExitZone.style.display = next ? "flex" : "none";
  if (syncBrowserFs) {
    if (next) {
      void requestNativeFullscreen(document.documentElement, document);
    } else {
      void exitNativeFullscreen(document);
    }
  }
  if (next && carView === "launcher" && active.length > 0) {
    setCarView("stage");
  } else if (carView === "dlna") {
    updateDockBadgesAndChrome();
  } else {
    relayoutSlots();
  }
}

const videoHealth = new Map<number, VideoHealth>();
function logHealth(index: number, sample: object | undefined): void {
  if (sample) webDiagLog.info("VIDEO", "slot health", {
    slot: index, negId: webrtc.diagnosticNegotiation, ...sample,
  });
}
window.setInterval(() => {
  for (const [index, health] of videoHealth) logHealth(index, health.sample(performance.now()));
}, 1000);

const sentVisibility = new Map<DisplaySlot, string>();
function syncSlotVisibility(): void {
  if (document.hidden || carView !== "stage") webrtc.cancelFirstFrameWatchdog();
  const full = slots.find((s) => s.isPlaying && s.isFullscreen);
  for (const [index, slot] of slots.entries()) {
    if (!slot.isPlaying) {
      videoHealth.delete(index);
      sentVisibility.delete(slot);
      continue;
    }
    const visible = shouldKeepSlotActive(carView, !!full && full !== slot);
    const key = slot.packageName + ":" + visible;
    if (!visible) videoHealth.delete(index);
    else if (!videoHealth.has(index) || (sentVisibility.has(slot) && sentVisibility.get(slot) !== key)) {
      videoHealth.set(index, new VideoHealth(performance.now()));
    }
    if (sentVisibility.get(slot) === key) continue;
    if (webrtc.sendControl({
      cmd: NC_CMD.SLOT_VISIBILITY,
      stageId: slot.stageId,
      visible,
      policy: isCinemaApp(slot.packageName) ? "deep" : "light",
    })) sentVisibility.set(slot, key);
  }
}

document.addEventListener("visibilitychange", syncSlotVisibility);

function setCarView(next: "launcher" | "stage" | "dlna"): void {
  if (carView !== next) webDiagLog.info("VIEW", "switch", { from: carView, to: next, negId: webrtc.diagnosticNegotiation });
  const leavingDlna = carView === "dlna" && next !== "dlna";
  carView = next;
  if (leavingDlna) {
    void dlnaController?.pause();
    if (immersiveMode) {
      setImmersiveMode(false);
    }
  }
  syncSlotVisibility();
  if (carView === "launcher" && immersiveMode) {
    immersiveMode = false;
    document.documentElement.setAttribute("data-immersive", "false");
    document.documentElement.setAttribute("data-immersive-flush", "false");
    immersiveExitZone.style.display = "none";
    void exitNativeFullscreen(document);
  }
  launcherPad.style.display = carView === "launcher" ? "flex" : "none";
  stageContainer.style.display = carView === "stage" ? "flex" : "none";
  dlnaStage.style.display = carView === "dlna" ? "flex" : "none";
  updateDockBadgesAndChrome();
  if (carView === "launcher") {
    renderAppsGrid();
    updateLauncherNotifStrip();
  } else if (carView === "stage") {
    relayoutSlots();
  }
}

function refreshActiveCastIndicator(): void {
  if (!isInActiveCast()) return;
  const formatted = formatCastStatusText({
    connectionState: webrtc.getConnectionState(),
    transportPath: webrtc.getTransportPath(),
    signalingConnected: signaling.isConnected(),
    phoneOnline,
  });
  setConnectionIndicator(formatted.indicator, formatted.text);
}

function handleNetworkMismatch(payload: NetworkMismatchPayload): void {
  const guidance = formatNetworkMismatchGuidance(payload);
  diagMismatchAlert.className = "diag-alert error";
  diagMismatchAlert.textContent = `${guidance.title}：${guidance.detail} ${guidance.actionHint}`;
  diagMismatchAlert.style.display = "block";
  showToast(`${guidance.title}：${guidance.actionHint}`, "error");
  if (!isInActiveCast()) {
    showConnectionError({
      kind: "network_mismatch",
      title: guidance.title,
      desc: `${guidance.detail} ${guidance.actionHint}（后台自动重试已停止，请排查后手动重试或重置连接）`,
      canRetry: signaling.isConnected() && phoneOnline,
    });
  }
}

const migrationModal = $<HTMLElement>("migration-modal");
const migrationDownload = $<HTMLAnchorElement>("migration-download");
const dismissalKey = "castman.legacyDismissedAt";
let lastDismissal = 0;

function showMigrationReminder(): void {
  try {
    lastDismissal = Number(localStorage.getItem(dismissalKey));
  } catch { /* Keep the in-memory timestamp when storage is unavailable. */ }
  if (!reminderDue(lastDismissal, Date.now())) return;
  migrationModal.style.display = "flex";
  const qr = $<HTMLElement>("migration-qr");
  if (!qr.querySelector("svg")) {
    void QRCode.toString(migrationDownload.href, { type: "svg", margin: 2 })
      .then(svg => { qr.innerHTML = svg; })
      .catch(() => { qr.textContent = "请访问 www.castman.org 下载"; });
  }
}

function closeOverlay(overlay: HTMLElement): void {
  if (overlay === migrationModal) {
    lastDismissal = Date.now();
    try {
      localStorage.setItem(dismissalKey, String(lastDismissal));
    } catch { /* Storage may be disabled on the head unit. */ }
  }
  if (overlay.id === "diag-modal") {
    carDiagWorkbench?.deactivate();
    overlay.removeAttribute("data-standalone");
    try {
      const normalizedPath = location.pathname.replace(/\/+$/, "");
      if (normalizedPath === "/diagnostics") {
        const nextUrl = new URL(location.href);
        nextUrl.pathname = "/";
        history.pushState(null, "", nextUrl.toString());
      } else if (
        new URLSearchParams(location.search).get("view") === "diagnostics" ||
        location.hash === "#diagnostics"
      ) {
        const nextUrl = new URL(location.href);
        nextUrl.searchParams.delete("view");
        if (nextUrl.hash === "#diagnostics") nextUrl.hash = "";
        history.replaceState(null, "", nextUrl.toString());
      }
    } catch {
      // ignore history errors
    }
  }
  overlay.style.display = "none";
}

migrationDownload.addEventListener("click", () => closeOverlay(migrationModal));

const signaling = new SignalingClient({
  onStateChange: (state) => {
    updateSignalingBadge(state);
    refreshLiveDiagPanel();
  },
  onPhonePresence: (state) => {
    webrtc.notifyPhonePresence(state);
    phoneOnline = state === "online";
    phoneCheck = state === "checking" || state === "unresponsive" ? state : null;
    if (!phoneOnline) {
      migrationModal.style.display = "none";
      phoneReadiness = null;
      touchReadinessAt = -Infinity;
      webrtc.setPhoneWifiStatus(null);
    }
    refreshLiveDiagPanel();
    updatePairingUiVisibility();
    if (isInActiveCast()) {
      refreshActiveCastIndicator();
      if (phoneOnline) webrtc.onSignalingAvailable();
    } else {
      updatePhoneStatusCard();
    }
  },
  onOpen: () => {
    $<HTMLElement>("diag-room").textContent = currentRoomId;
    if (isInActiveCast()) {
      refreshActiveCastIndicator();
    } else {
      if (activeConnectionError?.kind === "signaling") {
        clearConnectionUiState();
        updatePhoneStatusCard();
      }
      if (!activeConnectionError && !isNegotiatingConnection) {
        if (roomPairingState?.paired) {
          setConnectionIndicator(
            phoneOnline ? "online" : "connecting",
            phoneOnline ? "手机在线" : `等待已配对手机上线 · 房间 ${currentRoomId}`,
          );
        } else {
          setConnectionIndicator("idle", `等待手机扫码配对 · 房间 ${currentRoomId}`);
        }
      }
      if (
        pairingNeedsOnlineRetry &&
        !pairingRequestInFlight &&
        currentRoomId &&
        !roomPairingState?.paired
      ) {
        void ensurePairingForRoom(currentRoomId, {
          forceNewCode: false,
          showErrorToast: false,
        });
      }
    }
  },
  onClose: (code, reason, meta) => {
    touchReadinessAt = -Infinity;
    const action = evaluateSignalingCloseRecovery({
      code,
      openedBeforeClose: meta.openedBeforeClose,
      consecutiveFailedOpens: meta.consecutiveFailedOpens,
      inActiveCast: isInActiveCast(),
    });

    if (action === "ignore") {
      return;
    }

    if (action === "pairing_revoked") {
      signaling.stopReconnect();
      void handlePairingRevoked("手机端已解除与当前车机的配对");
      return;
    }

    if (action === "occupied") {
      if (isInActiveCast()) {
        refreshActiveCastIndicator();
        return;
      }
      showOccupiedPrompt();
      return;
    }

    if (action === "superseded") {
      showSupersededPrompt();
      return;
    }

    if (action === "regenerate_room") {
      const detail = reason ? `${code}: ${reason}` : String(code);
      void handleUnrecoverableRoomError(`信令房间发生不可恢复错误 (${detail})`);
      return;
    }

    if (
      shouldStopSignalingAutoReconnect({
        consecutiveFailedOpens: meta.consecutiveFailedOpens,
        inActiveCast: isInActiveCast(),
      })
    ) {
      signaling.stopReconnect();
      showConnectionError({
        kind: "signaling",
        title: "无法连接到信令服务器",
        desc: "自动重连多次失败，已停止后台重试。请检查车机网络后点击「手动重试」或「重置连接」。",
        canRetry: true,
      });
      showToast("信令连接多次失败，已停止自动重试", "error");
      return;
    }

    if (action === "probe_room_health") {
      setConnectionIndicator("connecting", "信令重连中…");
      void probeAndRecoverRoomIfUnrecoverable(currentRoomId);
      return;
    }

    if (isInActiveCast()) {
      // Cloud signaling dropped while hotspot LAN WebRTC data plane is still alive:
      // keep casting uninterrupted while SignalingClient reconnects in background.
      refreshActiveCastIndicator();
    } else if (!activeConnectionError) {
      setConnectionIndicator("connecting", "信令重连中…");
    }
  },
  onMessage: (msg) => void handleSignalingMessage(msg),
});

function showOccupiedPrompt(activeName?: string): void {
  clearConnectionUiState();
  occupiedMode = "occupied";
  setConnectionIndicator("error", "房间已被另一个网页占用");
  phoneStatusBox.style.display = "none";
  occupiedTitle.textContent = activeName
    ? `房间正由「${activeName}」投屏中`
    : "当前车机房间正在另一个页面运行";
  occupiedDesc.textContent =
    "检测到同设备多开标签页、PWA 独立窗口或旧页面心跳尚未过期。接管后原页面会自动释放。";
  updatePairingUiVisibility();
}

function showSupersededPrompt(): void {
  clearConnectionUiState();
  exitCastView();
  occupiedMode = "superseded";
  setConnectionIndicator("idle", "投屏已被另一台设备接管");
  phoneStatusBox.style.display = "none";
  occupiedTitle.textContent = "投屏已被另一台设备接管";
  occupiedDesc.textContent =
    "点击「接管到当前屏幕」可切回当前屏幕，或重新初始化连接通道扫码配对。";
  updatePairingUiVisibility();
  showToast("当前投屏已被另一台设备接管", "warn");
}

// This private debug probe is absent from production bundles and disabled by default.
const dlnaProbe = import.meta.env.DEV && new URLSearchParams(location.search).get("dlna") === "1"
  ? new BroadcastChannel("castman-dlna-poc") : null;

const pairedProbe = import.meta.env.DEV && new URLSearchParams(location.search).get("dlna") === "paired"
  ? import("./pairedDlna") : null;

function handleDlnaDataChannel(channel: RTCDataChannel): void {
  const seq = ++dlnaAttachSeq;
  const dismiss = () => {
    if (seq !== dlnaAttachSeq) return;
    dlnaAttachSeq++;
    dlnaController?.destroy();
    btnDockDlna.style.display = "none";
    if (carView === "dlna") {
      setCarView(getOrderedActiveSlots().length ? "stage" : "launcher");
    }
  };
  if (castView.style.display === "none") enterCastView();
  btnDockDlna.style.display = "flex";
  setCarView("dlna");
  void import("./dlna/dlnaPlayer.ts")
    .then(({ createDlnaStageController }) => {
      if (seq !== dlnaAttachSeq || !webrtc.isSessionActive()) return;
      dlnaController ??= createDlnaStageController(dlnaStage);
      if (channel.readyState === "closing" || channel.readyState === "closed") {
        dismiss();
        return;
      }
      dlnaController.attachChannel(channel, dismiss);
    })
    .catch((err) => {
      channel.close();
      if (seq !== dlnaAttachSeq) return;
      dismiss();
      webDiagLog.error("DLNA", "load player failed", { error: String(err) });
      showToast("视频投屏播放器加载失败", "error");
    });
}

const webrtc = new WebRtcManager(signaling, {
  onDlnaChannel: handleDlnaDataChannel,
  onProbeChannel: pairedProbe ? channel => {
    if (channel.label !== "debug.dlna.av1") return false;
    void pairedProbe.then(probe => probe.attach(channel));
    return true;
  } : undefined,
  onVideoPacket: (slotIdx, data, ptsUs, gap, flags) => {
    videoHealth.get(slotIdx)?.receive(performance.now(), gap);
    slots[slotIdx]?.feedH264(data, ptsUs, gap, flags);
  },
  onControlMessage: (msg) => {
    if (pairedProbe && String(msg.cmd) === "debug.dlna.result") {
      const ready = "value" in msg && msg.value === "paired-v1";
      document.body.dataset.dlna = ready ? "ready" : "unavailable";
      showToast(ready ? "CastMan PoC 已可接收投屏" : "投屏接收器不可用");
      return;
    }
    if (dlnaProbe && String(msg.cmd) === "debug.dlna.result") {
      dlnaProbe.postMessage((msg as unknown as { value: string }).value);
      return;
    }
    handleControlMessage(msg);
  },
  onConnectionStateChange: (state) => {
    if (state !== "connected") touchTelemetryAt = -Infinity;
    if (state === "connected") {
      diagMismatchAlert.style.display = "none";
    }
    const formatted = formatCastStatusText({
      connectionState: state,
      transportPath: webrtc.getTransportPath(),
      signalingConnected: signaling.isConnected(),
      phoneOnline,
    });
    setConnectionIndicator(formatted.indicator, formatted.text);
  },
  onFatalDisconnect: (reason) => {
    exitCastView();
    showConnectionError({
      kind: "fatal",
      title: "投屏连接失败",
      desc: `${reason}（已停止后台自动重试）`,
      canRetry: signaling.isConnected() && phoneOnline,
    });
    showToast(reason, "error");
  },
  onConnectRetry: ({ attempt, maxAttempts, reason }) => {
    if (!isInActiveCast()) {
      const hint =
        reason === "signaling" ? "正在恢复原配对的信令连接" : reason === "ice_reroll"
          ? "正在切换直连候选重协商"
          : "正在尝试建立热点 LAN 直连";
      showConnectionProgress(
        `正在自动重试连接 (${attempt}/${maxAttempts})…`,
        `${hint}；若自动重试失败，将立即停止并提示您手动处理`,
      );
    }
  },
  canRenegotiateViaSignaling: () => signaling.isConnected() && phoneOnline,
  onChannelsReady: () => {
    webDiagLog.info("APP", "cast ready", {
      negId: webrtc.diagnosticNegotiation, retainedSlots: slots.filter(s => s.isPlaying).length,
      recovery: slots.some(s => s.isPlaying) ? "request keyframes" : "launcher",
    });
    touchTelemetryAt = -Infinity;
    const wasAlreadyInCastView = castView.style.display !== "none";
    clearConnectionUiState();
    diagMismatchAlert.style.display = "none";
    sentVisibility.clear();
    if (!wasAlreadyInCastView) enterCastView();
    sendAudioRoute();
    refreshActiveCastIndicator();
    if (pairedProbe) webrtc.sendControl({ cmd: "debug.dlna.start", mediaVersion: 1 } as unknown as ControlMessage);
    if (dlnaProbe) webrtc.sendControl({ cmd: "debug.dlna.start" } as unknown as ControlMessage);
    webrtc.sendControl({ cmd: NC_CMD.APPS_LIST_REQ });
    if (webrtc.supportsCapability("notification_sync")) {
      webrtc.sendControl({ cmd: NC_CMD.NOTIFICATION_LIST_REQ });
    }
    const active = slots.filter((s) => s.isPlaying);
    if (active.length > 0) {
      setCarView("stage");
      for (const health of videoHealth.values()) health.recovering("channels ready", performance.now());
      for (const slot of active) webrtc.requestKeyFrame(slot.stageId);
    } else if (carView !== "dlna") {
      setCarView("launcher");
    }
    showToast("热点直连通道已就绪，点击应用即可开启独立虚拟屏", "success");
  },
  onDiagnostics: (diag) => updateDiagnosticsUI(diag),
  getActiveSlotSnapshots: () =>
    slots
      .filter((s) => s.isPlaying)
      .map((s) => ({
        stageId: s.stageId,
        isFocused: s.isFocused,
        droppedRecent: s.consumeDroppedCount(),
        metrics: s.getDecoderMetrics(),
      })),
  onRttUpdate: (rttMs) => {
    for (const s of slots) {
      if (s.isPlaying) s.setRttMs(rttMs);
    }
  },
  onLocalCandidatesChanged: (summary) => {
    $<HTMLElement>("diag-local-hosts").textContent = summary;
  },
  onNetworkMismatch: (payload) => handleNetworkMismatch(payload),
});

let touchRefreshTimer: number | undefined;
let carDiagWorkbench: CarDiagnosticsWorkbench | null = null;
let activeDiagnosticsTab: "link" | "probe" = "link";

function ensureCarDiagWorkbench(): CarDiagnosticsWorkbench {
  if (!carDiagWorkbench) {
    carDiagWorkbench = new CarDiagnosticsWorkbench({
      mountEl: $<HTMLElement>("diag-probe-root"),
      getContext: () => {
        const buildInfo = getWebBuildInfo();
        return {
          roomId: currentRoomId ?? undefined,
          appVersion: `${buildInfo.version} (${buildInfo.commit})`,
          webBuild: buildInfo,
          recentLogEvents: () => webDiagLog.getEvents(),
        };
      },
      onToast: showToast,
    });
  }
  return carDiagWorkbench;
}

function isDiagnosticsRoute(loc: Location): boolean {
  const path = loc.pathname.replace(/\/+$/, "");
  if (path === "/diagnostics") return true;
  if (new URLSearchParams(loc.search).get("view") === "diagnostics") return true;
  if (loc.hash === "#diagnostics") return true;
  return false;
}

function switchDiagnosticsTab(tab: "link" | "probe"): void {
  activeDiagnosticsTab = tab;
  const card = document.getElementById("diag-modal-card");
  const linkBody = document.getElementById("diag-body");
  const linkFooter = document.getElementById("diag-link-footer");
  const probeRoot = document.getElementById("diag-probe-root");
  const btnLink = document.getElementById("btn-diag-tab-link");
  const btnProbe = document.getElementById("btn-diag-tab-probe");

  card?.setAttribute("data-active-tab", tab);
  btnLink?.classList.toggle("active", tab === "link");
  btnProbe?.classList.toggle("active", tab === "probe");
  btnLink?.setAttribute("aria-selected", String(tab === "link"));
  btnProbe?.setAttribute("aria-selected", String(tab === "probe"));

  if (tab === "probe") {
    if (linkBody) linkBody.style.display = "none";
    if (linkFooter) linkFooter.style.display = "none";
    if (probeRoot) probeRoot.style.display = "block";
    ensureCarDiagWorkbench().activate();
  } else {
    carDiagWorkbench?.deactivate();
    if (probeRoot) probeRoot.style.display = "none";
    if (linkBody) linkBody.style.display = "flex";
    if (linkFooter) linkFooter.style.display = "flex";
  }
}

function openDiagnostics(
  initialTab?: "link" | "probe" | Event,
  options?: { standalone?: boolean },
): void {
  const modal = $<HTMLElement>("diag-modal");
  const tab: "link" | "probe" =
    initialTab === "probe" || initialTab === "link"
      ? initialTab
      : isDiagnosticsRoute(location)
        ? "probe"
        : "link";

  if (options?.standalone) {
    modal.setAttribute("data-standalone", "true");
  } else {
    modal.removeAttribute("data-standalone");
  }

  modal.style.display = "flex";
  switchDiagnosticsTab(tab);
  refreshLiveDiagPanel();
  if (phoneOnline && signaling.isConnected()) {
    signaling.send({ type: "command", cmdType: "device.probe", payload: { action: "query" } });
  }

  // Refresh while visible even if missing data means there are no further callbacks.
  const refreshTouch = () => {
    if (modal.style.display === "none") return;
    if (activeDiagnosticsTab === "link") {
      const now = performance.now();
      const wire = $<HTMLElement>("diag-wire-version");
      const label = protocolLabel(webrtc.sessionProtocol);
      if (wire.textContent !== label) wire.textContent = label;
      $<HTMLElement>("diag-touch").textContent = formatTouchDiagnostics({
        readiness: phoneReadiness,
        readinessAgeMs: now - touchReadinessAt,
        telemetryAgeMs: now - touchTelemetryAt,
        touchAccepted,
        phoneOnline: phoneOnline && signaling.isConnected(),
        casting: isInActiveCast(),
        transportHealthy: webrtc.isTransportHealthy(),
      });
    }
    touchRefreshTimer = window.setTimeout(refreshTouch, 500);
  };
  window.clearTimeout(touchRefreshTimer);
  refreshTouch();
}

function diagnosticVersions() {
  const protocol = webrtc.sessionProtocol;
  return {
    ...getDiagnosticVersions(getWebBuildInfo().version, protocol?.negotiatedVersion ?? null, phoneOnline, phoneCheck, phoneReadiness),
    webSupportedVersions: webProtocol.versions,
    ...protocol,
  };
}

function refreshAndroidVersion(): void {
  const versions = diagnosticVersions();
  $<HTMLElement>("diag-android-version").textContent = formatAndroidVersion(versions);
  const build = versions.androidBuild;
  $<HTMLElement>("diag-android-build").textContent = build
    ? `Android 构建 · ${build.commit.slice(0, 12)} · ${formatBuildTime(build.buildTime)} · ${build.type}`
    : (versions.androidVersion || versions.androidVersionCode != null) ? "Android 构建 · 未上报" : "";
}

function refreshLiveDiagPanel(): void {
  refreshAndroidVersion();
  const summary = webrtc.getDiagnosticSummary();
  const stateEl = document.getElementById("diag-live-state");
  if (stateEl) {
    stateEl.textContent = `云信令:${signaling.isConnected() ? "在线" : "离线"} · 手机信令:${
      phoneOnline ? "在线" : phoneCheck === "checking" ? "确认中" : phoneCheck === "unresponsive" ? "未响应" : "离线"
    } · PC:${String(summary.connectionState)} · ICE:${String(summary.iceConnectionState)} · DC:${String(
      summary.controlChannel,
    )}/${String(summary.video0Channel)}`;
  }
  const logEl = document.getElementById("diag-live-log");
  const countEl = document.getElementById("diag-log-count");
  const events = webDiagLog.getEvents();
  if (countEl) {
    countEl.textContent = `${events.length} 条`;
  }
  if (logEl) {
    logEl.textContent =
      events.length > 0 ? webDiagLog.formatRecentText(100) : "等待诊断事件…";
    logEl.scrollTop = logEl.scrollHeight;
  }
}

let logRefreshPending = false;
webDiagLog.subscribe(() => {
  if (logRefreshPending || document.getElementById("diag-modal")?.style.display !== "flex") return;
  logRefreshPending = true;
  requestAnimationFrame(() => {
    logRefreshPending = false;
    refreshLiveDiagPanel();
  });
});

const mediaKeyCtrl = new SteeringWheelMediaController(() =>
  slots.map((s) => ({
    stageId: s.stageId,
    packageName: s.packageName,
    isPlaying: s.isPlaying,
    isFocused: s.isFocused,
    sendHardKey: (kc) => s.sendHardKey(kc),
    sendSwipe: (dir) => s.sendSwipe(dir),
    sendPageScroll: (dir) => s.sendPageScroll(dir),
  })),
);

function swapSlotsInOrder(aId: StageId, bId: StageId): void {
  const idxA = slotVisualOrder.indexOf(aId);
  const idxB = slotVisualOrder.indexOf(bId);
  if (idxA < 0 || idxB < 0 || idxA === idxB) return;
  const next = [...slotVisualOrder];
  [next[idxA], next[idxB]] = [next[idxB], next[idxA]];
  slotVisualOrder = next;
  // Re-append existing slot rootEls in order without recreating canvas or WebCodecs decoder
  for (const id of slotVisualOrder) {
    const slot = slots.find((s) => s.stageId === id);
    if (slot) slotsWrapper.appendChild(slot.rootEl);
  }
  slotsWrapper.appendChild(btnAddSlot);
  relayoutSlots();
}

function startSlotDragReorder(dragSlot: DisplaySlot, startEv: PointerEvent): void {
  if (startEv.button !== 0 || immersiveMode || dragSlot.isFullscreen) return;
  startEv.preventDefault();
  dragSlot.rootEl.classList.add("dragging-slot");
  let hoveredTarget: DisplaySlot | null = null;
  try {
    dragSlot.dragHandleEl.setPointerCapture(startEv.pointerId);
  } catch {
    // ignore pointer capture issues in unsupported environments
  }

  const findHoveredSibling = (clientX: number, clientY: number): DisplaySlot | null => {
    const candidates = getOrderedActiveSlots().filter(
      (s) => s !== dragSlot && s.rootEl.style.display !== "none",
    );
    for (const s of candidates) {
      const r = s.rootEl.getBoundingClientRect();
      if (
        clientX >= r.left &&
        clientX <= r.right &&
        clientY >= r.top &&
        clientY <= r.bottom
      ) {
        return s;
      }
    }
    return null;
  };

  const onMove = (ev: PointerEvent) => {
    const nextHover = findHoveredSibling(ev.clientX, ev.clientY);
    if (nextHover !== hoveredTarget) {
      hoveredTarget?.rootEl.classList.remove("drag-over-slot");
      hoveredTarget = nextHover;
      hoveredTarget?.rootEl.classList.add("drag-over-slot");
    }
  };

  const cleanup = () => {
    dragSlot.rootEl.classList.remove("dragging-slot");
    hoveredTarget?.rootEl.classList.remove("drag-over-slot");
    try {
      if (dragSlot.dragHandleEl.hasPointerCapture(startEv.pointerId)) {
        dragSlot.dragHandleEl.releasePointerCapture(startEv.pointerId);
      }
    } catch {
      // ignore
    }
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onCancel);
  };

  const onUp = (ev: PointerEvent) => {
    const target = hoveredTarget ?? findHoveredSibling(ev.clientX, ev.clientY);
    cleanup();
    if (target) {
      const nameA = dragSlot.appLabel || dragSlot.packageName;
      const nameB = target.appLabel || target.packageName;
      swapSlotsInOrder(dragSlot.stageId, target.stageId);
      slots.forEach((s) => s.setFocused(s === dragSlot));
      webrtc.notifyFocusChanged();
      renderSidebarPinned();
      showToast(`已交换「${nameA}」与「${nameB}」的位置`, "info");
    }
  };

  const onCancel = () => {
    cleanup();
  };

  window.addEventListener("pointermove", onMove);
  window.addEventListener("pointerup", onUp);
  window.addEventListener("pointercancel", onCancel);
}

function initDisplaySlots(): void {
  slotsWrapper.innerHTML = "";
  slotVisualOrder = [...STAGE_IDS];
  slots = STAGE_IDS.map(
    (stageId, idx) =>
      new DisplaySlot(idx, stageId, {
        isPortraitOnly,
        sendControl: (m) => {
          if ((m.cmd === NC_CMD.SURFACE_OPEN || m.cmd === NC_CMD.SURFACE_RELAUNCH) &&
              useCarUi(m.packageName)) {
            m.uiMode = "car";
          }
          const sent = webrtc.sendControl(m);
          if (m.cmd.startsWith("surface.")) {
            webDiagLog.info("SLOT", m.cmd, { stageId, packageName: slots[idx]?.packageName, sent });
          }
          return sent;
        },
        onFrameRendered: () => {
          logHealth(idx, videoHealth.get(idx)?.draw(performance.now()));
          webrtc.onVideoFrameRendered();
          if (hasPresentedWindow || !slots[idx]?.isPlaying || !isInActiveCast()) return;
          hasPresentedWindow = true;
          syncScreenPowerUI();
          pendingAutoScreenOffPopover = webrtc.sendControl({
            cmd: NC_CMD.DEVICE_SCREEN_POWER,
            poweredOn: false,
          });
        },
        onFocusChanged: (target) => {
          const prevFocused = slots.find((s) => s.isFocused);
          slots.forEach((s) => s.setFocused(s === target));
          if (prevFocused !== target) {
            webrtc.syncVideoBufferTargetMs(target.getDecoderMetrics().bufferMs);
            webrtc.notifyFocusChanged();
            renderSidebarPinned();
          }
        },
        onSlotStateChanged: () => {
          refreshAppUi();
          const active = getOrderedActiveSlots();
          if (active.length === 0) {
            // Older daemons need an explicit restore on last close. New ones also
            // restore locally when the browser vanishes before this message arrives.
            if (hasPresentedWindow && (!phoneScreenOn || pendingAutoScreenOffPopover)) {
              webrtc.sendControl({ cmd: NC_CMD.DEVICE_SCREEN_POWER, poweredOn: true });
            }
            hasPresentedWindow = false;
            pendingAutoScreenOffPopover = false;
            phoneScreenOn = true;
            hideDockScreenPopover();
            syncScreenPowerUI();
            webrtc.cancelFirstFrameWatchdog();
            if (immersiveMode) {
              immersiveMode = false;
              document.documentElement.setAttribute("data-immersive", "false");
              document.documentElement.setAttribute("data-immersive-flush", "false");
              immersiveExitZone.style.display = "none";
              void exitNativeFullscreen(document);
            }
          }
          relayoutSlots();
          renderSidebarPinned();
          if (castView.style.display !== "none" && carView === "launcher") {
            renderAppsGrid();
          }
          updateDockBadgesAndChrome();
          const activeNames = active.map((s) => s.appLabel || s.packageName);
          if (activeNames.length > 0) {
            mediaKeyCtrl.activate(activeNames);
          } else {
            mediaKeyCtrl.release();
          }
        },
        onNeedKeyFrame: (slot) => {
          webrtc.requestKeyFrame(slot.stageId);
        },
        onFullscreenToggle: (target, wantFull) => {
          slots.forEach((s) => {
            if (s === target) {
              s.setFullscreen(wantFull, false);
              s.rootEl.style.display = "flex";
            } else if (s.isPlaying) {
              s.setFullscreen(false, false);
              s.rootEl.style.display = wantFull ? "none" : "flex";
            }
          });
          target.setLargeScreen(
            resolvePreferredLargeScreen(target.packageName, {
              landscape: target.landscape,
              space: target.space,
              isFullscreen: wantFull,
            }),
            false,
          );
          relayoutSlots();
          target.notifyFullscreenSize();
        },
        resolveDefaultLargeScreen: (slot, next) =>
          resolvePreferredLargeScreen(slot.packageName, next),
        onSpaceToggle: (target, wantSpace) => {
          const active = getOrderedActiveSlots();
          if (wantSpace === 2 && active.some((s) => s !== target && s.landscape)) {
            showToast("横竖屏并排时，竖屏窗口固定为 1x 宽度", "warn");
            return false;
          }
          const candidate = active.map((s) =>
            s === target ? { space: wantSpace, landscape: false } : { space: s.space, landscape: s.landscape },
          );
          if (!isValidSlotCombination(candidate)) {
            showToast("当前窗口数量过多，无法切换至 2x 宽屏", "warn");
            return false;
          }
          saveAppSize(target.packageName, wantSpace === 2 ? "2x" : "1x");
          return true;
        },
        onLandscapeToggle: (target, wantLandscape) => {
          const active = getOrderedActiveSlots();
          if (wantLandscape) {
            if (active.length >= 3) {
              showToast("三屏并列时请先关闭一个窗口后再切换横屏", "warn");
              return false;
            }
            if (active.length === 2) {
              const sibling = active.find((s) => s !== target);
              if (sibling && !sibling.landscape && sibling.space === 2) {
                sibling.applyOrientationAndSpace({
                  landscape: false,
                  space: 1,
                  sendLayoutCmd: true,
                });
                showToast("已将并行竖屏调整为 1x，切换横竖屏并排", "info");
              }
            }
          }
          saveAppSize(target.packageName, wantLandscape ? "landscape" : "1x");
          return true;
        },
        onPinToggle: (target, wantPinned) => {
          target.setPinned(wantPinned);
          const label = target.appLabel || target.packageName;
          showToast(
            wantPinned
              ? `已固定「${label}」槽位（新开应用不会顶掉此窗口）`
              : `已取消固定「${label}」`,
            "info",
          );
        },
        onDragReorderStart: (slot, ev) => {
          startSlotDragReorder(slot, ev);
        },
        onBufferTargetChange: (slot, bufferMs) => {
          if (slot.isFocused) {
            webrtc.syncVideoBufferTargetMs(bufferMs);
          }
        },
        onDecoderError: (slot, err) => {
          videoHealth.get(idx)?.recovering("decoder recovery", performance.now());
          webDiagLog.warn("VIDEO", "decoder recovery", { stageId: slot.stageId, error: String(err).slice(0, 300) });
          const now = Date.now();
          if (now - lastDecoderErrorToastAt > 5_000) {
            lastDecoderErrorToastAt = now;
            showToast(
              `${slot.appLabel || slot.stageId} 解码器已自动恢复（${err}）`,
              "warn",
            );
          }
        },
        getTargetStreamConfig: (slot) => webrtc.getCurrentSlotTarget(slot.stageId),
        onToast: (msg, kind) => showToast(msg, kind),
      }),
  );
  slots.forEach((s) => slotsWrapper.appendChild(s.rootEl));
  slotsWrapper.appendChild(btnAddSlot);
}

function relayoutSlots(): void {
  // surface.open is sent after synchronous layout measurements.
  queueMicrotask(syncSlotVisibility);
  for (const s of slots) {
    if (!s.isPlaying) {
      s.rootEl.style.display = "none";
    }
  }

  const active = getOrderedActiveSlots();
  updateDockBadgesAndChrome();
  if (active.length === 0) {
    slotsWrapper.classList.remove("column-layout");
    slotsWrapper.classList.add("is-empty-stage");
    stageFocusBanner.style.display = "none";
    slotsStage.style.display = "flex";
    btnAddSlot.style.display = immersiveMode ? "none" : "flex";
    if (carView !== "dlna") {
      document.documentElement.setAttribute("data-immersive-flush", "false");
    }
    return;
  }
  slotsWrapper.classList.remove("is-empty-stage");
  slotsStage.style.display = "flex";

  if (!active.some((s) => s.isFocused)) {
    slots.forEach((s) => s.setFocused(s === active[0]));
  }

  const fullSlot = active.find((s) => s.isFullscreen);
  if (!immersiveMode && fullSlot && active.length > 1) {
    stageFocusBanner.style.display = "flex";
    stageFocusText.textContent = `全屏焦点模式 · ${fullSlot.appLabel || fullSlot.stageId}（后台保留另外 ${active.length - 1} 个虚拟屏）`;
  } else {
    stageFocusBanner.style.display = "none";
  }

  const flushSingleSlot =
    immersiveMode && (active.length === 1 || Boolean(fullSlot));
  document.documentElement.setAttribute(
    "data-immersive-flush",
    flushSingleSlot ? "true" : "false",
  );

  const containerW =
    slotsStage.clientWidth || stageContainer.clientWidth || slotsWrapper.clientWidth;
  const containerH =
    slotsStage.clientHeight || stageContainer.clientHeight || slotsWrapper.clientHeight;
  if (containerW <= 0 || containerH <= 0) return;

  const hasLandscape = active.some((s) => s.landscape);
  for (const slot of active) {
    slot.setHasLandscapeSibling(hasLandscape && !slot.landscape);
  }

  // The cockpit dock already opens the launcher. Reserve no second add tile.
  const cockpitToolbar = parseFloat(
    getComputedStyle(slotsStage).getPropertyValue("--cockpit-toolbar-height"),
  );
  const dockAddsApps = cockpitToolbar > 0;
  const stageLayout = computeStageLayout({
    toolbarHeight: dockAddsApps ? cockpitToolbar : undefined,
    addReservePx: dockAddsApps ? 0 : undefined,
    wrapperWidth: containerW,
    wrapperHeight: containerH,
    immersive: immersiveMode,
    slots: active.map((s) => ({
      id: s.stageId,
      space: s.space,
      landscape: s.landscape,
      isFullscreen: s.isFullscreen,
      videoWidth: s.videoWidth,
      videoHeight: s.videoHeight,
      preferFillContainer: s.preferFillContainer,
    })),
  });

  slotsWrapper.classList.toggle(
    "column-layout",
    stageLayout.layoutDirection === "column",
  );
  btnAddSlot.style.display =
    !immersiveMode && !dockAddsApps && stageLayout.showAddTile ? "flex" : "none";

  const hasFull = Boolean(fullSlot);
  for (let i = 0; i < active.length; i++) {
    const slot = active[i];
    const layout = stageLayout.slots[i];
    slot.applyChromeState({
      showDragBar: !immersiveMode && !hasFull && active.length > 1,
      showToolbar: !immersiveMode,
      immersive: immersiveMode,
      flushSingleSlot,
    });
    slot.applyLayout(layout);
  }
}

function openAppInBestSlot(pkg: string, label?: string): void {
  if (castView.style.display === "none") {
    showToast("请先连接手机并开始投屏", "warn");
    return;
  }
  recordRecentApp(pkg);

  const otherFull = slots.find(
    (s) => s.isPlaying && s.isFullscreen && s.packageName !== pkg,
  );
  if (otherFull) {
    otherFull.setFullscreen(false, false);
    otherFull.setLargeScreen(
      resolvePreferredLargeScreen(otherFull.packageName, {
        landscape: otherFull.landscape,
        space: otherFull.space,
        isFullscreen: false,
      }),
      false,
    );
    relayoutSlots();
    otherFull.notifyFullscreenSize();
  }

  const existing = slots.find((s) => s.isPlaying && s.packageName === pkg);
  if (existing) {
    slots.forEach((s) => s.setFocused(s === existing));
    webrtc.notifyFocusChanged();
    setCarView("stage");
    showToast(`${label ?? pkg} 已在独立虚拟屏运行`, "info");
    return;
  }

  let active = getOrderedActiveSlots();
  const preferred = pkg === HOME_SCREEN_TARGET ? "1x" : appSizes[pkg];
  const size = preferred === "landscape" && isPortraitOnly(pkg) ? "1x" : preferred;
  let layout = resolveAppSize(active, size);
  let targetSlot = slots.find((s) => !s.isPlaying);
  let replacedFocused = false;

  if (!targetSlot || !layout) {
    const prevCount = active.length;
    const replaceCandidate = pickSlotToReplace(active);
    const replaceSlot = replaceCandidate
      ? active.find((s) => s.stageId === replaceCandidate.stageId)
      : undefined;
    if (!replaceSlot) {
      showToast(
        "当前所有运行槽位均已固定，无法新开应用；请先取消某个固定或关闭一个窗口",
        "warn",
      );
      return;
    }
    const wasFocused = replaceSlot.isFocused;
    replaceSlot.closeSlot(true);
    targetSlot = replaceSlot;
    replacedFocused = true;
    active = getOrderedActiveSlots();
    layout = resolveAppSize(active, size);
    if (!layout) return;
    showToast(
      `当前布局容量已满（${prevCount} 屏），已在${wasFocused ? "焦点" : "非固定"}槽位切换为 ${label ?? pkg}`,
      "info",
    );
  }

  if (!replacedFocused) {
    // Put newly opened slot at the end of current visual order so user controls arrangement cleanly
    slotVisualOrder = [
      ...slotVisualOrder.filter((id) => id !== targetSlot.stageId),
      targetSlot.stageId,
    ];
    for (const id of slotVisualOrder) {
      const s = slots.find((x) => x.stageId === id);
      if (s) slotsWrapper.appendChild(s.rootEl);
    }
    slotsWrapper.appendChild(btnAddSlot);
  }

  setCarView("stage");
  webrtc.resetSlotAssembler(targetSlot.index);
  webrtc.armFirstFrameWatchdog();
  const wantLargeScreen = resolvePreferredLargeScreen(pkg, {
    ...layout,
    isFullscreen: false,
  });
  targetSlot.startApp(pkg, label, {
    ...layout,
    largeScreen: wantLargeScreen,
  });
}

function loadAudioRoute(): AudioOutputRoute {
  try {
    return getSafeStorage()?.getItem(AUDIO_ROUTE_STORAGE_KEY) === "car" ? "car" : "device";
  } catch {
    return "device";
  }
}

function rememberAudioRoute(route: AudioOutputRoute): void {
  audioRouteTarget = route;
  try {
    getSafeStorage()?.setItem(AUDIO_ROUTE_STORAGE_KEY, route);
  } catch {
    // Keep the selection in memory when browser storage is unavailable.
  }
  updateAudioRouteUI();
}

function sendAudioRoute(): void {
  webrtc.sendControl({ cmd: NC_CMD.AUDIO_OUTPUT, route: audioRouteTarget });
}

function updateAudioRouteUI(): void {
  const isCarRoute = audioRouteTarget === "car";
  btnAudioRoute.classList.toggle("active", isCarRoute);
  audioRouteSub.textContent = isCarRoute ? "车机网页" : "手机 / 蓝牙";
  const showMute = castView.style.display !== "none" && isCarRoute;
  ccMuteRow.style.display = showMute ? "flex" : "none";
}

function syncScreenPowerUI(): void {
  btnDockScreen.disabled = btnScreenToggle.disabled = !hasPresentedWindow;
  const isScreenOff = !phoneScreenOn;
  btnDockScreen.classList.toggle("active", isScreenOff);
  btnDockScreen.setAttribute("aria-pressed", isScreenOff ? "true" : "false");
  btnDockScreen.title = isScreenOff
    ? "手机已息屏（点击恢复手机亮屏）"
    : "手机息屏（点击关闭手机屏幕省电投屏）";
  btnScreenToggle.classList.toggle("active", isScreenOff);
  screenToggleSub.textContent = !hasPresentedWindow ? "打开应用后可用" : isScreenOff ? "已熄屏投屏" : "当前亮屏";
  if (!hasPresentedWindow) btnDockScreen.title = "打开投屏应用后可用";
}

function hideDockScreenPopover(): void {
  if (dockScreenPopoverTimer !== null) {
    clearTimeout(dockScreenPopoverTimer);
    dockScreenPopoverTimer = null;
  }
  dockScreenPopover.style.display = "none";
}

function showDockScreenPopover(
  title = "手机屏幕已熄灭",
  sub = "点击按钮随时恢复亮屏",
  durationMs = 5500,
): void {
  if (immersiveMode || castView.style.display === "none") return;
  if (dockScreenPopoverTimer !== null) {
    clearTimeout(dockScreenPopoverTimer);
    dockScreenPopoverTimer = null;
  }
  dockScreenPopoverTitle.textContent = title;
  dockScreenPopoverSub.textContent = sub;
  dockScreenPopover.style.display = "flex";
  dockScreenPopoverTimer = window.setTimeout(() => {
    dockScreenPopoverTimer = null;
    dockScreenPopover.style.display = "none";
  }, durationMs);
}

function requestTogglePhoneScreenPower(): void {
  if (!hasPresentedWindow) return;
  const wantOn = !phoneScreenOn;
  if (wantOn) {
    hideDockScreenPopover();
  }
  const sent = webrtc.sendControl({
    cmd: NC_CMD.DEVICE_SCREEN_POWER,
    poweredOn: wantOn,
  });
  if (sent) {
    showToast(wantOn ? "已请求恢复手机亮屏…" : "已请求手机熄屏投屏…", "info");
  } else {
    showToast("请先开始投屏", "warn");
  }
}

function enterCastView(): void {
  occupiedMode = null;
  pairingView.style.display = "none";
  castView.style.display = "flex";
  sidebar.style.display = "flex";
  audioUnsupportedWarned = false;
  phoneScreenOn = true;
  pendingAutoScreenOffPopover = false;
  hideDockScreenPopover();
  btnScreenToggle.style.display = "flex";
  syncScreenPowerUI();
  btnAudioRoute.style.display = "flex";
  updateAudioRouteUI();
  btnControlCenter.style.display = "inline-flex";
  metricsBadge.style.display = "inline-flex";
  metricsBadge.textContent = "--";
  btnStopCast.style.display = "inline-block";
  updatePairingUiVisibility();
  updateLauncherNotifStrip();
  relayoutSlots();
  renderSidebarPinned();
  updateDockBadgesAndChrome();
}

function exitCastView(): void {
  if (pairedProbe) {
    delete document.body.dataset.dlna;
    void pairedProbe.then(probe => probe.disconnect());
  }
  dlnaAttachSeq++;
  dlnaController?.destroy();
  btnDockDlna.style.display = "none";
  dlnaStage.style.display = "none";
  carView = "launcher";
  webDiagLog.info("VIEW", "exit cast", { negId: webrtc.diagnosticNegotiation });
  videoHealth.clear();
  touchTelemetryAt = -Infinity;
  touchAccepted = undefined;
  setImmersiveMode(false);
  setDockUnpinMode(false);
  slots.forEach((s) => s.closeSlot(false));
  webrtc.cancelFirstFrameWatchdog();
  allApps = [];
  requestedIcons.clear();
  mediaKeyCtrl.release();
  webrtc.close();
  castView.style.display = "none";
  sidebar.style.display = "none";
  pairingView.style.display = "flex";
  btnAudioRoute.style.display = "none";
  ccMuteRow.style.display = "none";
  btnMuteAudio.textContent = "静音";
  phoneScreenOn = true;
  pendingAutoScreenOffPopover = false;
  hideDockScreenPopover();
  btnScreenToggle.style.display = "none";
  syncScreenPowerUI();
  btnControlCenter.style.display = "none";
  btnStopCast.style.display = "none";
  btnImmersive.style.display = "none";
  metricsBadge.style.display = "none";
  phoneNotifications = [];
  unreadNotifCount = 0;
  hideNotificationBanner();
  updateNotificationBadgesAndViews();
  updateDockBadgesAndChrome();
  renderSidebarPinned();
  updatePairingUiVisibility();
}

function applyRoomPairingState(next: RoomPairingState | undefined): void {
  if (!next) return;
  if (next.browserLabelAt !== undefined && (!next.browserId || next.browserId === browserId)) {
    if (labelAt > next.browserLabelAt) {
      sendBrowserLabel();
    } else if (next.browserLabelAt && next.browserLabel) {
      browserLabel = saveBrowserLabel(getSafeStorage(), next.browserLabel);
      persistLabelClock(next.browserLabelAt);
      signaling.setBrowserLabel(browserLabel);
      refreshBrowserLabelUI();
    }
  }
  const wasPaired = roomPairingState?.paired ?? false;
  roomPairingState = next;
  syncWakeExpiryTimer();
  if (next.paired && !wasPaired && !isInActiveCast()) {
    const devLabel = next.pairedPhoneName || next.pairedPhoneModel || "手机";
    showToast(`已与「${devLabel}」建立固定配对`, "success");
  }
  updatePairingUiVisibility();
  updatePhoneStatusCard();
}

function updatePairingUiVisibility(): void {
  const isPaired = Boolean(roomPairingState?.paired);
  const isOccupied = occupiedMode !== null;
  // Authentication can be required before the first pairing snapshot.
  if (!roomPairingState && passcodeRow.parentElement !== pairingCheck) {
    pairingCheck.append(passcodeRow);
  } else if (roomPairingState && passcodeRow.parentElement === pairingCheck) {
    unpairedPanel.querySelector(".pairing-cta-row")!.before(passcodeRow);
  }
  pairingCheck.style.display = !isOccupied && !roomPairingState ? "block" : "none";
  unpairedPanel.style.display = !isOccupied && roomPairingState?.paired === false ? "grid" : "none";
  pairedStandbyPanel.style.display = !isOccupied && isPaired ? "flex" : "none";
  occupiedPanel.style.display = isOccupied ? "flex" : "none";
  btnUnpairOpen.style.display = isPaired ? "inline-block" : "none";

  if (!isOccupied && isPaired && roomPairingState) {
    const phoneTitle =
      roomPairingState.pairedPhoneName ||
      roomPairingState.pairedPhoneModel ||
      (phoneReadiness?.model
        ? `${phoneReadiness.brand ?? ""} ${phoneReadiness.model}`.trim()
        : "已配对 Android 手机");
    pairedPhoneTitle.textContent = phoneTitle;

    const brand = resolvePhoneBrand({
      brand: phoneReadiness?.brand,
      model: phoneReadiness?.model ?? roomPairingState.pairedPhoneModel,
      deviceName: roomPairingState.pairedPhoneName,
    });
    standbyDeviceIcon.innerHTML = brand.svg;
    standbyDeviceIcon.className = `standby-device-icon brand-${brand.id}`;
    standbyDeviceIcon.title = brand.label;

    const phoneKey =
      roomPairingState.pairedPhoneId ||
      roomPairingState.pairedPhoneName ||
      roomPairingState.pairedPhoneModel ||
      "paired";
    const versionSource =
      phoneReadiness &&
      (phoneReadiness.appVersionName || phoneReadiness.appVersionCode)
        ? phoneReadiness
        : lastKnownPhoneVersion && lastKnownPhoneVersion.phoneKey === phoneKey
          ? lastKnownPhoneVersion
          : null;
    const versionEval = evaluatePhoneAppVersion(versionSource, cachedApkInfo);
    if (versionEval.installedLabel) {
      pairedAppVersion.textContent = versionEval.installedLabel;
      pairedAppVersion.style.display = "inline-flex";
    } else {
      pairedAppVersion.style.display = "none";
    }
    if (versionEval.hasUpdate && versionEval.latestLabel) {
      btnPairedAppUpdate.textContent = `有新版本 ${versionEval.latestLabel}`;
      btnPairedAppUpdate.style.display = "inline-flex";
    } else {
      btnPairedAppUpdate.style.display = "none";
    }

    const standbyMode = Boolean(!phoneOnline && roomPairingState.phoneStandby);
    const pendingWake = !phoneOnline && isPendingWakeActive(roomPairingState);

    pairedPhonePresence.classList.toggle("online", phoneOnline);
    pairedPhonePresence.classList.toggle("standby", standbyMode && !pendingWake);
    pairedPhonePresence.classList.toggle("waking", pendingWake);
    if (phoneOnline) {
      pairedPhonePresenceText.textContent = "在线待命";
    } else if (phoneCheck === "checking") {
      pairedPhonePresenceText.textContent = "确认中…";
    } else if (pendingWake) {
      pairedPhonePresenceText.textContent = "远程唤醒中…";
    } else if (standbyMode) {
      pairedPhonePresenceText.textContent = "手机待机";
    } else if (phoneCheck === "unresponsive") {
      pairedPhonePresenceText.textContent = "手机未响应";
    } else {
      pairedPhonePresenceText.textContent = "等待上线";
    }

    if (!phoneOnline) {
      if (phoneCheck === "checking") {
        pairedReadinessSummary.textContent = "正在等待手机确认连接…";
      } else if (pendingWake) {
        pairedReadinessSummary.textContent =
          "正在等待手机响应，请求 2 分钟内有效";
      } else if (standbyMode) {
        pairedReadinessSummary.textContent =
          "手机后台待机（零耗电）· 点下方远程唤醒并打开 App";
      } else {
        pairedReadinessSummary.textContent =
          "正在等待手机连入车机热点或打开手机 castman…";
      }
    } else if (!phoneReadiness) {
      pairedReadinessSummary.textContent = "正在获取手机权限与网络状态…";
    } else if (phoneReadiness.readyState === 3) {
      const bandStr = phoneReadiness?.wifiConnected
        ? `${formatWifiBandLabel(phoneReadiness.wifiBand)} 热点已连接`
        : "手机尚未连接车机 Wi-Fi 热点";
      const modeStr =
        phoneReadiness?.activationMode === "wireless_adb"
          ? "无线调试已激活"
          : phoneReadiness?.activationMode === "adb_tcpip"
            ? "ADB 5555 已激活"
            : "虚拟屏已就绪";
      const notifStr = phoneReadiness?.notificationAccessGranted
        ? "通知同步已开启"
        : "通知权限未开（可在手机内授权）";
      pairedReadinessSummary.textContent = `${modeStr} · ${bandStr} · ${notifStr}`;
    } else {
      pairedReadinessSummary.textContent =
        "手机端虚拟屏权限尚未激活，可点击下方「激活指引」按引导 1 分钟免电脑激活。";
    }

    btnStandbyStartCast.disabled = isNegotiatingConnection || phoneCheck === "checking";
    if (!isNegotiatingConnection) {
      if (phoneCheck === "checking") {
        btnStandbyStartCast.textContent = "正在确认手机状态…";
      } else if (phoneOnline) {
        btnStandbyStartCast.textContent = activeConnectionError
          ? "重试投屏"
          : "开始投屏";
      } else if (pendingWake) {
        btnStandbyStartCast.textContent = "取消远程唤醒";
      } else {
        btnStandbyStartCast.textContent = "远程唤醒并开始投屏";
      }
    }
  }
}

async function handlePairingRevoked(reasonText: string): Promise<void> {
  signaling.disconnect();
  clearConnectionUiState();
  occupiedMode = null;
  exitCastView();
  roomPairingState = null;
  syncWakeExpiryTimer();
  lastKnownPhoneVersion = null;
  clearStoredRoomState();
  currentRoomId = "";
  updatePairingUiVisibility();
  updatePhoneStatusCard();
  showToast(reasonText, "warn");
  autoRegenerateCount = 0;
  await createAndConnectNewRoom({ reason: "manual" });
}

async function executeWebUnpair(): Promise<void> {
  const targetRoom = currentRoomId;
  const epoch = roomPairingState?.pairEpoch;
  unpairConfirmModal.style.display = "none";
  controlCenterModal.style.display = "none";

  try {
    if (targetRoom) {
      await api.unpairRoom(targetRoom, {
        by: "web",
        pairEpoch: epoch,
        reason: "web_unpair",
      });
    }
  } catch (err) {
    if (signaling.isConnected()) {
      signaling.send({
        type: "command",
        cmdType: "pairing.unpair",
        payload: { pairEpoch: epoch, reason: "web_unpair" },
      });
    } else {
      console.warn("[castman] unpairRoom failed:", err);
    }
  }

  await handlePairingRevoked("已解除当前车机与手机的配对");
}

function shouldShowBannerNotification(item: PhoneNotificationItem): boolean {
  if (!drivingDndEnabled) return true;
  if (DRIVING_DND_ALLOWLIST.has(item.packageName)) return true;
  if (item.category === "navigation" || item.category === "call") return true;
  return false;
}

function hideNotificationBanner(): void {
  if (notifBannerTimer !== null) {
    clearTimeout(notifBannerTimer);
    notifBannerTimer = null;
  }
  activeBannerNotification = null;
  notifBannerWrap.style.display = "none";
}

function syncAppNotificationBadges(): void {
  const counts = countNotificationsByPackage(phoneNotifications);
  const gridHosts = appsGrid.querySelectorAll<HTMLElement>(
    ".app-tile-icon-wrap[data-app-pkg]",
  );
  for (const host of gridHosts) {
    const pkg = host.dataset.appPkg ?? "";
    syncElementNotificationBadge(host, counts.get(pkg) ?? 0);
  }
  const dockHosts = sidebarPinned.querySelectorAll<HTMLElement>(
    ".dock-item-wrap[data-app-pkg]",
  );
  for (const host of dockHosts) {
    const pkg = host.dataset.appPkg ?? "";
    syncElementNotificationBadge(host, counts.get(pkg) ?? 0);
  }
}

function updateNotificationBadgesAndViews(): void {
  const unreadLabel = formatNotificationBadgeCount(unreadNotifCount);
  notifUnreadBadge.style.display = unreadLabel ? "inline-flex" : "none";
  notifUnreadBadge.textContent = unreadLabel || "0";
  btnDockNotif.setAttribute(
    "aria-label",
    unreadLabel ? `通知中心（${Math.floor(unreadNotifCount)} 条未读通知）` : "通知中心",
  );
  updateLauncherNotifStrip();
  renderNotificationCenterList();
  syncAppNotificationBadges();
}

function updateLauncherNotifStrip(): void {
  launcherNotifStrip.style.display = "flex";
  btnLauncherNotifAll.textContent = `全部 (${phoneNotifications.length}) →`;
  if (phoneNotifications.length === 0) {
    launcherNotifText.textContent = "暂无新通知";
    launcherNotifText.classList.add("notif-strip-muted");
    return;
  }
  const latest = phoneNotifications[0];
  const prefix = latest.appName || latest.packageName;
  const detail = [latest.title, latest.text].filter(Boolean).join(" · ");
  launcherNotifText.classList.remove("notif-strip-muted");
  launcherNotifText.textContent = `${prefix}：${detail || "收到一条手机通知"}`;
}

function formatNotifClock(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const dt = new Date(ts);
  return dt.toLocaleTimeString("zh-CN", {
    hour: "2-digit",
    minute: "2-digit",
  });
}

function applyNotificationIcon(
  el: HTMLElement,
  item: PhoneNotificationItem,
  fallbackInitial: string,
): void {
  if (item.icon) {
    el.innerHTML = `<img src="${item.icon}" alt="" />`;
    return;
  }
  const appIcon = item.packageName
    ? allApps.find((a) => a.packageName === item.packageName)?.icon
    : undefined;
  if (appIcon) {
    el.innerHTML = `<img src="${appIcon}" alt="" />`;
    return;
  }
  el.textContent = fallbackInitial;
  if (item.packageName) {
    void iconCache.get(item.packageName).then((cached) => {
      if (cached && el.isConnected) {
        el.innerHTML = `<img src="${cached}" alt="" />`;
      }
    });
  }
}

function renderNotificationCenterList(): void {
  btnNotifClear.disabled = phoneNotifications.length === 0;
  if (phoneNotifications.length === 0) {
    notifCenterList.innerHTML = `<div class="notif-empty">暂无手机通知（需在手机端授予「通知读取权限」）</div>`;
    return;
  }
  const prevScrollTop = notifCenterList.scrollTop;
  notifCenterList.innerHTML = "";
  for (const item of phoneNotifications) {
    const timeLabel = formatNotifClock(item.postTime);
    const row = createNotificationItemElement(item, {
      timeLabel,
      applyIcon: applyNotificationIcon,
      onOpen: (clicked) => {
        notifCenterModal.style.display = "none";
        if (clicked.packageName) {
          openAppInBestSlot(clicked.packageName, clicked.appName);
        }
      },
      onDismiss: (dismissed) => {
        dismissPhoneNotification(dismissed.key);
      },
    });
    notifCenterList.appendChild(row);
  }
  notifCenterList.scrollTop = prevScrollTop;
}

function dismissPhoneNotification(key: string): void {
  const { next, removed } = removeNotificationByKey(phoneNotifications, key);
  if (!removed) return;
  phoneNotifications = next;
  unreadNotifCount = Math.min(unreadNotifCount, phoneNotifications.length);
  if (activeBannerNotification?.key === key) {
    hideNotificationBanner();
  }
  updateNotificationBadgesAndViews();
  const cmd = buildNotificationDismissCommand(key);
  if (cmd) {
    webrtc.sendControl(cmd);
  }
}

function clearAllPhoneNotifications(): void {
  const keys = phoneNotifications.map((n) => n.key);
  phoneNotifications = [];
  unreadNotifCount = 0;
  hideNotificationBanner();
  updateNotificationBadgesAndViews();
  const cmd = buildNotificationDismissCommand(keys);
  if (cmd) {
    webrtc.sendControl(cmd);
  }
}

function pushPhoneNotification(item: PhoneNotificationItem): void {
  phoneNotifications = [
    item,
    ...phoneNotifications.filter((n) => n.key !== item.key),
  ].slice(0, 40);
  unreadNotifCount += 1;
  updateNotificationBadgesAndViews();

  if (castView.style.display === "none") return;
  if (!shouldShowBannerNotification(item)) return;

  activeBannerNotification = item;
  const appLabel = item.appName || item.packageName;
  notifBannerApp.textContent = appLabel;
  notifBannerTitle.textContent = item.title || "";
  notifBannerText.textContent = item.text || "点击打开对应应用";
  applyNotificationIcon(
    notifBannerIcon,
    item,
    (appLabel || "通").slice(0, 1).toUpperCase(),
  );
  notifBannerWrap.style.display = "block";
  if (notifBannerTimer !== null) clearTimeout(notifBannerTimer);
  notifBannerTimer = window.setTimeout(() => {
    hideNotificationBanner();
  }, 5000);
}

function handleSurfaceOrientationChanged(
  msg: Extract<ControlMessage, { cmd: typeof NC_CMD.SURFACE_ORIENTATION_CHANGED }>,
): void {
  const slot = slots.find((s) => s.stageId === msg.stageId && s.isPlaying);
  if (!slot) return;
  if (slot.landscape === msg.landscape) return;

  const active = getOrderedActiveSlots();
  if (msg.landscape) {
    if (active.length >= 3) {
      // Three portrait windows cannot mix landscape without closing one
      return;
    }
    if (active.length === 2) {
      const sibling = active.find((s) => s !== slot);
      if (sibling && !sibling.landscape && sibling.space === 2) {
        sibling.applyOrientationAndSpace({
          landscape: false,
          space: 1,
          sendLayoutCmd: true,
        });
      }
    }
  }
  slot.applyOrientationAndSpace({
    landscape: msg.landscape,
    space: 1,
    sendOrientationCmd: false,
    sendLayoutCmd: true,
  });
}

async function handleSignalingMessage(msg: SignalingMessage): Promise<void> {
  switch (msg.type) {
    case "session.joined": {
      autoRegenerateCount = 0;
      occupiedMode = null;
      btnStartCast.style.display = "inline-block";
      if (msg.pairing) {
        applyRoomPairingState(msg.pairing);
      } else {
        roomPairingState ??= { paired: false, pairEpoch: 0 };
        updatePairingUiVisibility();
      }
      updatePhoneStatusCard();
      break;
    }
    case "pairing.state": {
      applyRoomPairingState(msg.pairing);
      break;
    }
    case "pairing.unpaired": {
      await handlePairingRevoked(
        msg.by === "phone" ? "手机端已解除设备配对" : "当前设备配对已解除",
      );
      break;
    }
    case "peer.online": {
      if (msg.role === "phone") {
        if (roomPairingState) {
          roomPairingState = { ...roomPairingState, phoneStandby: false };
        }
        updatePairingUiVisibility();
        updatePhoneStatusCard();
      }
      break;
    }
    case "peer.offline": {
      if (msg.role === "phone") {
        updatePairingUiVisibility();
        if (webrtc.isWaitingForOffer()) break;
        if (
          shouldIgnoreSignalingPeerOffline({
            inCastView: castView.style.display !== "none",
            dataPlaneSessionActive: webrtc.isSessionActive(),
          })
        ) {
          refreshActiveCastIndicator();
          break;
        }
        showToast(
          roomPairingState?.phoneStandby
            ? "手机已切入后台待机（零耗电）"
            : "手机端已离线",
          roomPairingState?.phoneStandby ? "info" : "warn",
        );
        exitCastView();
        updatePhoneStatusCard();
      }
      break;
    }
    case "host.occupied": {
      if (!isInActiveCast()) {
        showOccupiedPrompt(msg.activeName);
      }
      break;
    }
    case "host.superseded": {
      showSupersededPrompt();
      break;
    }
    case "offer":
    case "answer":
    case "candidate": {
      await webrtc.handleSignal(msg);
      break;
    }
    case "command": {
      if (msg.cmdType === "session.negotiate_ack" && msg.role === "phone") {
        webrtc.acknowledgeNegotiation(msg.negotiationId);
        break;
      }
      if (msg.cmdType === "device.readiness" && msg.payload) {
        if (!phoneOnline || msg.role !== "phone") break;
        const firstReadiness = phoneReadiness === null;
        phoneReadiness = msg.payload as unknown as DeviceReadinessPayload;
        refreshAndroidVersion();
        if (!isLegacyPhone(phoneReadiness.appVersionName, phoneReadiness.appVersionCode)) {
          migrationModal.style.display = "none";
        } else if (firstReadiness && !isInActiveCast()) {
          showMigrationReminder();
        }
        touchReadinessAt = performance.now();
        if (phoneReadiness.appVersionName || phoneReadiness.appVersionCode) {
          const phoneKey =
            roomPairingState?.pairedPhoneId ||
            roomPairingState?.pairedPhoneName ||
            roomPairingState?.pairedPhoneModel ||
            "paired";
          lastKnownPhoneVersion = {
            phoneKey,
            appVersionName: phoneReadiness.appVersionName,
            appVersionCode: phoneReadiness.appVersionCode,
          };
        }
        webrtc.setPhoneWifiStatus(
          Boolean(phoneReadiness.wifiConnected),
          phoneReadiness.wifiIp,
          phoneReadiness.wifiPrefixLength,
        );
        updatePairingUiVisibility();
        if (!isInActiveCast()) {
          updatePhoneStatusCard();
          if (firstReadiness && isPendingWakeActive() && !isNegotiatingConnection && !skipPendingPermission) {
            showToast("检测到手机已唤醒上线，正在自动开始投屏…", "info");
            startCastFlowTrigger?.();
          }
        }
      } else if (msg.cmdType === "session.start_request") {
        if (msg.role !== "phone") break;
        if (msg.negotiationId) {
          signaling.send({ type: "command", cmdType: "session.start_ack", negotiationId: msg.negotiationId });
        }
        webDiagLog.info("SIG", "phone requested cast");
        if (!isInActiveCast() && !isNegotiatingConnection && !skipPendingPermission && phoneOnline) {
          showToast("手机端已发起一键投屏，正在建立热点直连…", "info");
          startCastFlowTrigger?.();
        }
      } else if (msg.cmdType === "session.end") {
        clearConnectionUiState();
        exitCastView();
        updatePhoneStatusCard();
        showToast("手机端已停止投屏", "info");
      } else if (msg.cmdType === "session.unavailable") {
        if (!webrtc.acceptsNegotiationMessage(msg.negotiationId)) break;
        const detail = String(
          msg.payload?.detail ?? "请在手机 App 内检查投屏服务状态",
        );
        webrtc.close(true);
        exitCastView();
        showConnectionError({
          kind: "unavailable",
          title: msg.payload?.reason === "protocol_mismatch" ? "通信协议不兼容" : "手机端投屏服务未就绪",
          desc: `${detail}（已停止后台自动重试）`,
          canRetry: signaling.isConnected() && phoneOnline,
        });
        showToast(detail, "error");
      } else if (msg.cmdType === "network.mismatch" && msg.payload) {
        if (!webrtc.acceptsNegotiationMessage(msg.negotiationId)) break;
        webrtc.handleRemoteNetworkMismatch(
          msg.payload as unknown as NetworkMismatchPayload,
        );
      }
      break;
    }
    case "error": {
      if (msg.code === "PEER_UNREACHABLE") {
        webDiagLog.warn("SIG", msg.code);
        break;
      }
      if (!isInActiveCast() && isFatalRoomErrorCode(msg.code)) {
        void handleUnrecoverableRoomError(
          msg.message || `房间发生不可恢复错误 (${msg.code})`,
        );
        break;
      }
      showToast(msg.message, "error");
      break;
    }
  }
}

function handleTelemetryAlerts(telemetry: StreamTelemetryMessage): void {
  const now = Date.now();
  if (
    telemetry.device.thermalStatus >= 3 &&
    now - lastThermalWarnAt > 60_000
  ) {
    lastThermalWarnAt = now;
    showToast("手机温度偏高，已自动限制码率与帧率防止过热卡顿", "warn");
  }
  if (telemetry.audio.unsupportedReason && !audioUnsupportedWarned) {
    audioUnsupportedWarned = true;
    showToast(
      `手机内录音频受限（${telemetry.audio.unsupportedReason}），可切换「手机/蓝牙」出声`,
      "warn",
    );
  }
}

function handleControlMessage(msg: ControlMessage): void {
  switch (msg.cmd) {
    case NC_CMD.SURFACE_UI_FALLBACK: {
      const app = allApps.find(a => a.packageName === msg.packageName);
      const slot = slots.find(s => s.stageId === msg.stageId && s.isPlaying);
      if (app && slot?.packageName === msg.packageName && useCarUi(msg.packageName)) {
        uiPreferences.set(uiPhone(), app, "native");
        slot.syncActionButtonStates();
        refreshAppUi();
        showToast("车载界面不可用，已切回原生 UI", "warn");
      }
      break;
    }
    case NC_CMD.APPS_LIST_RES: {
      allApps = msg.apps ?? [];
      refreshAppUi();
      for (const slot of slots) slot.syncActionButtonStates();
      renderAppsGrid();
      renderSidebarPinned();
      break;
    }
    case NC_CMD.APPS_ICON_RES: {
      if (msg.packageName && msg.dataUrl) {
        const pkg = msg.packageName;
        const iconData = msg.dataUrl;
        void iconCache.set(pkg, iconData).then(() => {
          const tileIcon = appsGrid.querySelector<HTMLElement>(
            `[data-app-icon="${CSS.escape(pkg)}"]`,
          );
          if (tileIcon) {
            tileIcon.innerHTML = `<img src="${iconData}" alt="" />`;
          }
          renderSidebarPinned();
        });
      }
      break;
    }
    case NC_CMD.AUDIO_OUTPUT: {
      if (msg.route !== "device" && msg.route !== "car") break;
      rememberAudioRoute(msg.route);
      showToast(
        audioRouteTarget === "car"
          ? "音频输出已切换至：车机/网页"
          : "音频输出已切换至：手机扬声器 / 蓝牙",
        "info",
      );
      break;
    }
    case NC_CMD.DEVICE_SCREEN_POWER_ACK: {
      if (!hasPresentedWindow) break;
      const wasAutoOff = pendingAutoScreenOffPopover;
      pendingAutoScreenOffPopover = false;
      if (msg.applied) {
        phoneScreenOn = msg.poweredOn;
        syncScreenPowerUI();
        if (!msg.poweredOn) {
          showDockScreenPopover("手机屏幕已熄灭", "点击按钮随时恢复亮屏");
          if (!wasAutoOff) {
            showToast("手机已进入熄屏投屏", "success");
          }
        } else {
          hideDockScreenPopover();
          showToast("手机屏幕已恢复亮屏", "success");
        }
      } else if (!wasAutoOff) {
        showToast(
          "当前手机系统限制未能切换物理屏幕电源，投屏画面不受影响",
          "warn",
        );
      }
      break;
    }
    case NC_CMD.SURFACE_ORIENTATION: {
      const targetSlot = slots.find((s) => s.stageId === msg.stageId && s.isPlaying);
      if (targetSlot) {
        handleSurfaceOrientationChanged({
          cmd: NC_CMD.SURFACE_ORIENTATION_CHANGED,
          stageId: msg.stageId,
          packageName: targetSlot.packageName,
          landscape: msg.landscape,
        });
      }
      break;
    }
    case NC_CMD.SURFACE_ORIENTATION_CHANGED: {
      handleSurfaceOrientationChanged(msg);
      break;
    }
    case NC_CMD.NOTIFICATION_POST: {
      if (msg.notification) {
        pushPhoneNotification(msg.notification);
      }
      break;
    }
    case NC_CMD.NOTIFICATION_REMOVE: {
      if (msg.key) {
        const { next, removed } = removeNotificationByKey(
          phoneNotifications,
          msg.key,
        );
        phoneNotifications = next;
        unreadNotifCount = Math.min(unreadNotifCount, phoneNotifications.length);
        const bannerMatched = activeBannerNotification?.key === msg.key;
        if (bannerMatched) {
          hideNotificationBanner();
        }
        if (removed || bannerMatched) {
          updateNotificationBadgesAndViews();
        }
      }
      break;
    }
    case NC_CMD.NOTIFICATION_LIST_RES: {
      phoneNotifications = [...(msg.notifications ?? [])].slice(0, 40);
      unreadNotifCount = phoneNotifications.length;
      updateNotificationBadgesAndViews();
      break;
    }
    case NC_CMD.STREAM_TELEMETRY: {
      touchTelemetryAt = performance.now();
      touchAccepted = msg.device?.touchAccepted;
      handleTelemetryAlerts(msg);
      break;
    }
    case NC_CMD.SESSION_TERMINATE: {
      clearConnectionUiState();
      exitCastView();
      updatePhoneStatusCard();
      showToast("手机端已停止投屏", "info");
      break;
    }
  }
}

function formatWifiBandLabel(band?: string): string {
  if (band === "5g") return "5 GHz";
  if (band === "6g") return "6 GHz";
  if (band === "2.4g") return "2.4 GHz";
  return "Wi-Fi";
}

function updatePhoneStatusCard(): void {
  if (isInActiveCast()) {
    refreshActiveCastIndicator();
    return;
  }
  if (activeConnectionError) {
    showConnectionError(activeConnectionError);
    return;
  }
  if (isNegotiatingConnection || occupiedMode !== null) {
    return;
  }
  phoneStatusBox.classList.remove("error", "connecting");
  btnRetryConnect.style.display = "none";
  btnResetConnection.style.display = "none";

  if (!phoneOnline) {
    phoneStatusBox.style.display = "none";
    if (phoneCheck === "checking") {
      setConnectionIndicator("connecting", "正在确认手机状态…");
      return;
    }
    const pendingWake = isPendingWakeActive();
    const pairedStatusText = pendingWake
      ? "已预约唤醒投屏（等待手机上线）"
      : roomPairingState?.phoneStandby
        ? "手机待机（可远程唤醒投屏）"
        : "等待已配对手机上线";
    setConnectionIndicator(
      roomPairingState?.paired ? "connecting" : "idle",
      roomPairingState?.paired
        ? pairedStatusText
        : signaling.isConnected()
          ? `等待手机扫码或加入房间 (${currentRoomId})`
          : "等待手机配对",
    );
    return;
  }

  // When paired, the Paired Standby Panel already displays full online & readiness controls
  if (roomPairingState?.paired) {
    phoneStatusBox.style.display = "none";
    const model = phoneReadiness?.model
      ? `${phoneReadiness.brand ?? ""} ${phoneReadiness.model}`.trim()
      : roomPairingState.pairedPhoneName || "Android 手机";
    setConnectionIndicator("online", `${model} 在线`);
    return;
  }

  phoneStatusBox.style.display = "block";
  btnStartCast.style.display = "inline-block";
  const rd = phoneReadiness;
  const model = rd?.model
    ? `${rd.brand ?? ""} ${rd.model}`.trim()
    : "Android 手机";
  phoneStatusTitle.textContent = `${model} ${rd?.readyState === 3 ? "已就绪" : "在线"}`;

  const updateHint =
    rd?.appVersionCode &&
    cachedApkInfo?.available &&
    cachedApkInfo.versionCode &&
    cachedApkInfo.versionCode > rd.appVersionCode
      ? ` · 手机端 v${rd.appVersionName ?? "?"} 可升级至 v${cachedApkInfo.versionName ?? "最新版"}`
      : "";

  const wifiHint = !rd
    ? ""
    : !rd.wifiConnected
      ? " · 手机尚未连接车机 Wi-Fi 热点，请先连热点"
      : rd.wifiBand === "2.4g"
        ? ` · ${formatWifiBandLabel(rd.wifiBand)} 热点（建议切 5 GHz 避开蓝牙干扰）`
        : ` · ${formatWifiBandLabel(rd.wifiBand)} 热点${rd.wifiIp ? ` (${rd.wifiIp})` : ""}`;

  if (!rd) {
    phoneStatusDesc.textContent = "正在获取手机权限与网络状态…";
  } else if (rd.readyState === 3) {
    const modeLabel =
      rd?.activationMode === "wireless_adb"
        ? "内置无线调试已激活"
        : rd?.activationMode === "adb_tcpip"
          ? "ADB 5555 已激活"
          : "已连接";
    phoneStatusDesc.textContent = `${modeLabel} · 车机热点零中继直连 · 最多 3 路独立虚拟屏${wifiHint}${updateHint}`;
    btnStartCast.disabled = false;
  } else {
    phoneStatusDesc.textContent =
      `手机尚未激活权限（请在手机 App 首页点击「立即自动激活（图文向导）」纯本地激活，或打开本页「激活指引 / 使用手册」使用 WebUSB 激活）。${wifiHint}${updateHint}`;
    btnStartCast.disabled = false;
  }
  setConnectionIndicator("online", `${model} 在线`);
}

function formatThermalLabel(status: number): string {
  if (status >= 4) return "严重过热 (紧急限流)";
  if (status === 3) return "高温降频 (L3)";
  if (status === 2) return "中度发热 (L2 限30fps)";
  if (status === 1) return "微热 (L1)";
  return "正常";
}

function updateDiagnosticsUI(diag: TransportDiagnostics): void {
  metricsBadge.style.display = "inline-flex";

  const pathLabel =
    diag.transportPath === "lan-udp"
      ? "热点 LAN (UDP)"
      : diag.transportPath === "lan-tcp"
        ? "热点 LAN (TCP)"
        : diag.transportPath === "lan-prflx"
          ? "热点 LAN (直连)"
          : "热点协商中";

  const hasActiveSlot = slots.some((s) => s.isPlaying);
  metricsBadge.textContent = formatMetricsBadgeText(diag.rttMs, diag.decodedFps, hasActiveSlot);
  diagTileSub.textContent = `${diag.rttMs}ms · ${pathLabel}`;

  const protoDetail = diag.tcpType
    ? `${diag.protocol.toUpperCase()}/${diag.tcpType}`
    : diag.protocol.toUpperCase();
  $<HTMLElement>("diag-ice-path").textContent = `${pathLabel} [${protoDetail}]`;
  $<HTMLElement>("diag-ice-addrs").textContent = `${diag.localAddr} ⇄ ${diag.remoteAddr}`;
  $<HTMLElement>("diag-local-hosts").textContent = `${
    diag.mdnsUnmasked ? "IPv4 已解封" : "mDNS 隐藏中"
  } · ${diag.localHostSummary}`;
  $<HTMLElement>("diag-rtt").textContent = `${diag.rttMs} ms（峰值 ${diag.peakRttMs} ms）`;

  const dev = diag.remoteTelemetry?.device;
  if (dev) {
    const bandStr = formatWifiBandLabel(dev.wifiBand);
    const freqStr = dev.wifiFreqMhz ? ` ${dev.wifiFreqMhz}MHz` : "";
    const rssiStr =
      typeof dev.wifiRssiDbm === "number" ? ` · ${dev.wifiRssiDbm}dBm` : "";
    const linkStr =
      typeof dev.wifiLinkMbps === "number" ? ` · ${dev.wifiLinkMbps}Mbps` : "";
    const btWarn = dev.wifiBand === "2.4g" ? " · 2.4G 与蓝牙易干扰" : "";
    $<HTMLElement>("diag-wifi").textContent =
      `${bandStr}${freqStr}${rssiStr}${linkStr}${btWarn}`;
  } else if (phoneReadiness) {
    $<HTMLElement>("diag-wifi").textContent = phoneReadiness.wifiConnected
      ? `${formatWifiBandLabel(phoneReadiness.wifiBand)} ${phoneReadiness.wifiIp ?? ""}`.trim()
      : "未连接 Wi-Fi 热点";
  } else {
    $<HTMLElement>("diag-wifi").textContent = "--";
  }

  const modeLabel =
    diag.pacingMode === "interactive"
      ? "交互 0ms"
      : diag.pacingMode === "cinema"
        ? `影院 ${diag.videoBufferMs}ms`
        : `平滑 ${diag.videoBufferMs}ms`;
  $<HTMLElement>("diag-bitrate").textContent = `${(
    diag.actualRecvBps / 1_000_000
  ).toFixed(2)} / ${(diag.targetBitrateBps / 1_000_000).toFixed(2)} Mbps · ${
    diag.decodedFps
  }fps（上限 ${diag.maxFps}） · ${diag.isHardwareAccelerated ? "硬解" : "软解"} · ${modeLabel}`;

  if (diag.remoteTelemetry) {
    const t = diag.remoteTelemetry;
    const maxBufKb = Math.round(
      t.slots.reduce((m, s) => Math.max(m, s.dcBufferedBytes), 0) / 1024,
    );
    const dDrops = t.slots.reduce((a, s) => a + s.daemonDrops, 0);
    const sDrops = t.slots.reduce((a, s) => a + s.sendDrops, 0);
    const enc = t.slots.filter(s => slots[s.slot]?.isPlaying)
      .map(s => `窗口${s.slot + 1} 编码 ${s.encodeFps}fps`).join(" · ");
    $<HTMLElement>("diag-sender").textContent = `${enc ? enc + " · " : ""}${formatThermalLabel(
      t.device.thermalStatus,
    )} · 队列 ${maxBufKb}KB · 丢帧 ${dDrops}/${sDrops}`;
  } else {
    $<HTMLElement>("diag-sender").textContent = "等待手机遥测…";
  }

  const a = diag.audioStats;
  $<HTMLElement>("diag-audio").textContent = `包 ${a.packetsReceived} / 丢包 ${
    a.packetsLost
  } / 抖动 ${a.arrivalJitterMs}ms / 缓冲 ${a.bufferDepthMs ?? "-"}ms (目标 ${
    a.targetBufferMs
  }ms) / 欠载 ${a.underrunCount} [${a.engine}]`;

  refreshActiveCastIndicator();
}

function stopPairingPoll(): void {
  if (pairingPollTimer !== null) {
    clearInterval(pairingPollTimer);
    pairingPollTimer = null;
  }
}

function setPairingCodeDisplay(code?: string | null): void {
  const clean = code?.trim() ?? "";
  if (clean) {
    pairingCodeValue.textContent = clean;
    pairingCodePill.style.display = "inline-flex";
  } else {
    pairingCodeValue.textContent = "";
    pairingCodePill.style.display = "none";
  }
}

async function renderPairingQr(roomId: string, code?: string): Promise<void> {
  const payload: Record<string, unknown> = {
    v: 1,
    server: location.origin,
    roomId,
  };
  if (code) {
    payload.code = code;
  }
  qrBox.innerHTML = await QRCode.toString(JSON.stringify(payload), {
    type: "svg",
    margin: 1,
    width: 204,
    color: { dark: "#0f172a", light: "#ffffff" },
  });
  setPairingCodeDisplay(code);
}

function startPairingPoll(
  grant: CachedPairingGrant,
  seq: number,
  fromCache: boolean,
): void {
  stopPairingPoll();
  let firstPoll = true;

  pairingPollTimer = window.setInterval(async () => {
    if (seq !== pairingFlowSeq || roomPairingState?.paired) {
      stopPairingPoll();
      return;
    }
    const isInitialCachedPoll = fromCache && firstPoll;
    firstPoll = false;
    try {
      const st = await api.pollPairing(grant.code);
      if (seq !== pairingFlowSeq) return;
      if (st.status === "approved") {
        stopPairingPoll();
        saveCachedPairingGrant({ ...grant, status: "approved" });
        showToast(`已与 ${st.deviceName ?? "手机"} 配对成功`, "success");
      } else if (st.status === "expired") {
        stopPairingPoll();
        clearCachedPairingGrant();
        if (currentRoomId === grant.roomId && !roomPairingState?.paired) {
          void ensurePairingForRoom(grant.roomId, {
            forceNewCode: true,
            showErrorToast: !isInitialCachedPoll,
          });
        }
      }
    } catch {
      // ignore transient poll failure
    }
  }, 2500);
}

async function applyPairingGrant(
  grant: PairingStartResponse | CachedPairingGrant,
  seq: number,
  fromCache: boolean,
): Promise<void> {
  if (seq !== pairingFlowSeq) return;
  const cached: CachedPairingGrant = {
    code: grant.code,
    roomId: grant.roomId,
    status: grant.status,
    expiresAt: grant.expiresAt,
  };
  if (!fromCache) {
    saveCachedPairingGrant(cached);
  }
  pairingNeedsOnlineRetry = false;
  await renderPairingQr(cached.roomId, cached.code);
  if (seq !== pairingFlowSeq) return;
  startPairingPoll(cached, seq, fromCache);
}

async function ensurePairingForRoom(
  roomId: string,
  options: { forceNewCode: boolean; showErrorToast?: boolean },
): Promise<void> {
  const clean = roomId.trim();
  if (!isValidRoomId(clean)) {
    await handleUnrecoverableRoomError("当前房间号格式无效");
    return;
  }

  const seq = ++pairingFlowSeq;
  pairingRequestInFlight = false;
  stopPairingPoll();

  if (!options.forceNewCode) {
    const cached = readCachedPairingGrant();
    if (canReuseCachedPairingGrant(cached, clean, Date.now())) {
      await applyPairingGrant(cached, seq, true);
      return;
    }
  }

  pairingNeedsOnlineRetry = false;
  pairingRequestInFlight = true;
  setPairingCodeDisplay(null);
  qrBox.innerHTML = `<div class="qr-loading">正在生成配对二维码…</div>`;
  try {
    const grant = await api.startPairing({
      roomId: clean,
      browserId,
      browserLabel,
    });
    if (seq !== pairingFlowSeq) return;
    pairingRequestInFlight = false;
    await applyPairingGrant(grant, seq, false);
  } catch (err) {
    if (seq !== pairingFlowSeq) return;
    pairingRequestInFlight = false;
    const apiErr = err instanceof ApiError ? err : null;
    const decision = evaluatePairingStartError({
      status: apiErr?.status,
      code: apiErr?.code,
    });

    if (decision === "regenerate_room") {
      await handleUnrecoverableRoomError("服务端拒绝当前房间号");
      return;
    }

    if (decision === "require_passcode") {
      passcodeRow.style.display = "flex";
      setPairingCodeDisplay(null);
      qrBox.innerHTML = `<div class="qr-loading">请输入访问口令后确认</div>`;
      signaling.disconnect();
      setConnectionIndicator("error", "访问口令错误或缺失");
      showToast("访问口令错误或缺失，请输入口令后点击「确认」", "error");
      return;
    }

    pairingNeedsOnlineRetry = true;
    try {
      await renderPairingQr(clean);
    } catch {
      setPairingCodeDisplay(null);
      qrBox.innerHTML = `<div class="qr-loading">无法连接信令服务</div>`;
    }
    if (options.showErrorToast !== false) {
      showToast(`获取配对二维码失败，已保留原房间 ${clean}：${String(err)}`, "warn");
    }
  }
}

async function createAndConnectNewRoom(options: {
  reason: "initial" | "unrecoverable" | "manual";
  notifyMessage?: string;
}): Promise<boolean> {
  const seq = ++pairingFlowSeq;
  pairingRequestInFlight = false;
  stopPairingPoll();
  pairingNeedsOnlineRetry = false;
  pairingRequestInFlight = true;
  setPairingCodeDisplay(null);
  qrBox.innerHTML = `<div class="qr-loading">正在生成新房间与配对二维码…</div>`;

  try {
    const grant = await api.startPairing({
      browserId,
      browserLabel,
    });
    if (seq !== pairingFlowSeq) return false;
    pairingRequestInFlight = false;
    if (options.reason !== "initial") {
      syncUrlRoomParam(null);
    }
    connectToRoom(grant.roomId, false);
    await applyPairingGrant(grant, seq, false);
    if (options.notifyMessage) {
      showToast(
        options.notifyMessage,
        options.reason === "unrecoverable" ? "warn" : "info",
      );
    }
    return true;
  } catch (err) {
    if (seq !== pairingFlowSeq) return false;
    pairingRequestInFlight = false;
    const apiErr = err instanceof ApiError ? err : null;
    const decision = evaluatePairingStartError({
      status: apiErr?.status,
      code: apiErr?.code,
    });
    if (decision === "require_passcode") {
      passcodeRow.style.display = "flex";
      setPairingCodeDisplay(null);
      qrBox.innerHTML = `<div class="qr-loading">请输入访问口令后点击「确认」</div>`;
      setConnectionIndicator("error", "访问口令错误或缺失");
      showToast("访问口令错误或缺失，请输入口令后重试", "error");
    } else {
      pairingNeedsOnlineRetry = true;
      setPairingCodeDisplay(null);
      qrBox.innerHTML = `<div class="qr-loading">无法连接信令服务</div>`;
      showConnectionError({
        kind: "signaling",
        title: "无法连接信令服务",
        desc: `获取房间或配对信息失败（${String(err)}），已停止自动重试。请点击「手动重试」或「重置连接」。`,
        canRetry: true,
      });
      showToast(`生成新房间失败：${String(err)}`, "error");
    }
    return false;
  }
}

async function handleUnrecoverableRoomError(reason: string): Promise<void> {
  if (isInActiveCast() || regeneratingRoom) return;
  if (autoRegenerateCount >= MAX_AUTO_ROOM_REGENERATIONS) {
    signaling.disconnect();
    showConnectionError({
      kind: "signaling",
      title: "信令房间连接异常",
      desc: `${reason}，自动重建次数已达上限，已停止后台重试。请点击「重置连接」或等待恢复后重试。`,
      canRetry: false,
    });
    showToast(`${reason}，自动重建次数已达上限，请点击重置连接`, "error");
    return;
  }

  regeneratingRoom = true;
  autoRegenerateCount++;
  try {
    signaling.disconnect();
    clearStoredRoomState();
    currentRoomId = "";
    roomPairingState = null;
    occupiedMode = null;
    lastKnownPhoneVersion = null;
    updatePairingUiVisibility();
    updatePhoneStatusCard();
    await createAndConnectNewRoom({
      reason: "unrecoverable",
      notifyMessage: `${reason}，已自动重新生成新房间`,
    });
  } finally {
    regeneratingRoom = false;
  }
}

async function probeAndRecoverRoomIfUnrecoverable(
  targetRoomId: string,
): Promise<void> {
  if (
    !targetRoomId ||
    probingRoomHealth ||
    regeneratingRoom ||
    isInActiveCast()
  ) {
    return;
  }
  const now = Date.now();
  if (lastRoomProbedId === targetRoomId && now - lastRoomProbeAt < 30_000) {
    return;
  }
  lastRoomProbedId = targetRoomId;
  lastRoomProbeAt = now;
  probingRoomHealth = true;
  try {
    const roomProbeStatus = await api.checkRoomHealth(targetRoomId);
    if (
      targetRoomId !== currentRoomId ||
      signaling.isConnected() ||
      isInActiveCast()
    ) {
      return;
    }

    let serviceHealthy = false;
    if (roomProbeStatus === "room_unrecoverable") {
      try {
        const health = await api.health();
        serviceHealthy = health.ok === true && health.service === "castman-app";
      } catch {
        serviceHealthy = false;
      }
    }

    const decision = evaluateRoomHealthProbeResult({
      roomProbeStatus,
      serviceHealthy,
    });
    if (decision === "regenerate_room") {
      await handleUnrecoverableRoomError("当前房间服务发生不可恢复错误");
    } else if (decision === "require_passcode") {
      passcodeRow.style.display = "flex";
      signaling.disconnect();
      setConnectionIndicator("error", "访问口令错误或缺失");
      showToast("访问口令错误或缺失，请输入正确口令", "error");
    }
  } finally {
    probingRoomHealth = false;
  }
}

function connectToRoom(roomId: string, takeover: boolean): boolean {
  const clean = roomId.trim();
  if (!isValidRoomId(clean)) {
    showToast("房间号需为 4–64 位字母、数字、下划线或短横线", "warn");
    return false;
  }
  const switchedRoom = clean !== currentRoomId;
  currentRoomId = clean;
  saveStoredRoomId(clean);
  occupiedMode = null;
  if (switchedRoom) {
    if (webrtc.isWaitingForOffer()) webrtc.close();
    lastKnownPhoneVersion = null;
    roomPairingState = null;
    updatePhoneStatusCard();
  }
  updatePairingUiVisibility();
  signaling.connect(clean, browserLabel, api.getPasscode(), takeover, {
    browserId,
    browserLabel,
  });
  return true;
}

function createDockAppButton(
  app: AppEntry,
  isPinned: boolean,
  notifCount = 0,
): HTMLElement {
  const runningSlot = slots.find(
    (s) => s.isPlaying && s.packageName === app.packageName,
  );
  const isRunning = Boolean(runningSlot);
  const isFocused = Boolean(runningSlot?.isFocused);

  const wrap = document.createElement("div");
  wrap.className = `dock-item-wrap${isPinned ? " pinned-dock-item" : ""}${isFocused ? " focused" : ""}`;
  wrap.dataset.appPkg = app.packageName;

  const btn = document.createElement("button");
  btn.className = "sb-btn dock-app-btn";
  btn.type = "button";
  btn.title = isPinned
    ? `${app.name}（已固定 · 长按可移除）`
    : `${app.name}（最近使用 · 右键固定到 Dock）`;

  const initial = app.name.slice(0, 1).toUpperCase();
  const iconBox = document.createElement("span");
  iconBox.className = "dock-app-icon-box";
  const setIconContent = (imgSrc?: string) => {
    iconBox.innerHTML = imgSrc
      ? `<img src="${imgSrc}" alt="${app.name}" />`
      : `<span class="dock-app-fallback">${initial}</span>`;
  };

  setIconContent();
  btn.appendChild(iconBox);
  wrap.appendChild(btn);
  syncElementNotificationBadge(wrap, notifCount);

  if (isRunning) {
    const bar = document.createElement("span");
    bar.className = "sb-running-bar";
    bar.setAttribute("aria-hidden", "true");
    wrap.appendChild(bar);
  }

  if (isPinned) {
    const xEl = document.createElement("span");
    xEl.className = "sb-unpin-x";
    xEl.setAttribute("role", "button");
    xEl.title = "从 Dock 移除";
    xEl.setAttribute("aria-label", "从 Dock 移除");
    xEl.textContent = "×";
    xEl.addEventListener("pointerdown", (e) => e.stopPropagation());
    xEl.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      unpinApp(app.packageName, app.name);
    });
    wrap.appendChild(xEl);
  }

  void iconCache.get(app.packageName).then((icon) => {
    if (icon) {
      setIconContent(icon);
    } else if (app.icon) {
      void iconCache.set(app.packageName, app.icon);
      setIconContent(app.icon);
    } else if (
      castView.style.display !== "none" &&
      !requestedIcons.has(app.packageName)
    ) {
      requestedIcons.add(app.packageName);
      webrtc.sendControl({
        cmd: NC_CMD.APPS_ICON_REQ,
        packageName: app.packageName,
      });
    }
  });

  // 450ms long-press on Dock item enters Dock Unpin mode (shows × buttons)
  let pressTimer: number | null = null;
  let longPressTriggered = false;
  let startX = 0;
  let startY = 0;
  const clearPress = () => {
    if (pressTimer !== null) {
      clearTimeout(pressTimer);
      pressTimer = null;
    }
  };

  btn.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || !isPinned) return;
    longPressTriggered = false;
    startX = e.clientX;
    startY = e.clientY;
    clearPress();
    pressTimer = window.setTimeout(() => {
      pressTimer = null;
      longPressTriggered = true;
      setDockUnpinMode(true);
      showToast("点击图标右上角 × 可取消固定", "info");
    }, 450);
  });
  btn.addEventListener("pointermove", (e) => {
    if (
      pressTimer !== null &&
      (Math.abs(e.clientX - startX) > 8 || Math.abs(e.clientY - startY) > 8)
    ) {
      clearPress();
    }
  });
  btn.addEventListener("pointerup", clearPress);
  btn.addEventListener("pointercancel", clearPress);

  btn.addEventListener("click", (e) => {
    if (longPressTriggered || dockUnpinMode) {
      e.preventDefault();
      longPressTriggered = false;
      return;
    }
    openAppInBestSlot(app.packageName, app.name);
  });

  btn.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    togglePinApp(app.packageName, app.name);
  });

  return wrap;
}

function renderSidebarPinned(): void {
  sidebarPinned.innerHTML = "";
  const isCasting = castView.style.display !== "none";
  if (!isCasting) return;

  const appByPkg = new Map(allApps.map((a) => [a.packageName, a]));
  const pinnedSet = new Set(pinnedPackages);
  const notifCounts = countNotificationsByPackage(phoneNotifications);

  for (const pkg of pinnedPackages) {
    const app = appByPkg.get(pkg);
    if (!app) continue;
    sidebarPinned.appendChild(
      createDockAppButton(app, true, notifCounts.get(app.packageName) ?? 0),
    );
  }

  const recentApps: AppEntry[] = [];
  for (const pkg of recentPackages) {
    if (pinnedSet.has(pkg)) continue;
    const app = appByPkg.get(pkg);
    if (app) recentApps.push(app);
    if (recentApps.length >= MAX_RECENT_APPS) break;
  }

  if (recentApps.length > 0) {
    const divider = document.createElement("div");
    divider.className = "sidebar-divider";
    sidebarPinned.appendChild(divider);

    for (const app of recentApps) {
      sidebarPinned.appendChild(
        createDockAppButton(app, false, notifCounts.get(app.packageName) ?? 0),
      );
    }
  }
}

let alphaBubbleTimer: number | null = null;
let currentAvailableLetters: string[] = [];
let suppressAlphaScrollSyncUntil = 0;

function setActiveAlphaLetter(letter: string): void {
  const items = appsAlphaIndex.querySelectorAll<HTMLElement>(".alpha-item");
  items.forEach((el) => {
    el.classList.toggle("active", el.dataset.letter === letter);
  });
}

function scrollToAlphaLetter(
  letter: string,
  showBubble: boolean,
  clientY?: number,
  keepBubbleVisible = false,
): void {
  if (showBubble) {
    appsAlphaBubble.textContent = letter;
    const bodyEl = appsAlphaBubble.parentElement;
    if (bodyEl && typeof clientY === "number") {
      const rect = bodyEl.getBoundingClientRect();
      const clampedTop = Math.max(
        24,
        Math.min(rect.height - 24, clientY - rect.top),
      );
      appsAlphaBubble.style.top = `${clampedTop}px`;
      appsAlphaBubble.style.transform = "translateY(-50%)";
    } else {
      appsAlphaBubble.style.top = "50%";
      appsAlphaBubble.style.transform = "translateY(-50%)";
    }
    appsAlphaBubble.style.display = "flex";
    if (alphaBubbleTimer !== null) {
      clearTimeout(alphaBubbleTimer);
      alphaBubbleTimer = null;
    }
    if (!keepBubbleVisible) {
      alphaBubbleTimer = window.setTimeout(() => {
        appsAlphaBubble.style.display = "none";
        alphaBubbleTimer = null;
      }, 220);
    }
  }

  let targetLetter = letter;
  if (
    !currentAvailableLetters.includes(targetLetter) &&
    currentAvailableLetters.length > 0
  ) {
    const reqIdx = ALPHA_INDEX_LETTERS.indexOf(
      letter as (typeof ALPHA_INDEX_LETTERS)[number],
    );
    let best = currentAvailableLetters[0];
    let bestDist = Infinity;
    for (const avail of currentAvailableLetters) {
      const dist = Math.abs(
        ALPHA_INDEX_LETTERS.indexOf(avail as (typeof ALPHA_INDEX_LETTERS)[number]) -
          reqIdx,
      );
      if (dist < bestDist) {
        bestDist = dist;
        best = avail;
      }
    }
    targetLetter = best;
  }

  const section = appsGrid.querySelector<HTMLElement>(
    `.app-section[data-letter="${CSS.escape(targetLetter)}"]`,
  );
  if (section) {
    const gridRect = appsGrid.getBoundingClientRect();
    const secRect = section.getBoundingClientRect();
    const targetTop = appsGrid.scrollTop + (secRect.top - gridRect.top) - 8;
    suppressAlphaScrollSyncUntil = performance.now() + 260;
    appsGrid.scrollTop = Math.max(0, targetTop);
    setActiveAlphaLetter(targetLetter);
  }
}

function renderAlphaIndex(availableLetters: Set<string>): void {
  currentAvailableLetters = ALPHA_INDEX_LETTERS.filter((l) =>
    availableLetters.has(l),
  );
  appsAlphaIndex.innerHTML = "";
  for (const letter of ALPHA_INDEX_LETTERS) {
    const item = document.createElement("div");
    item.className = `alpha-item${availableLetters.has(letter) ? "" : " empty"}`;
    item.dataset.letter = letter;
    item.textContent = letter;
    appsAlphaIndex.appendChild(item);
  }
  if (currentAvailableLetters.length > 0) {
    setActiveAlphaLetter(currentAvailableLetters[0]);
  }
}

function syncAlphaIndexOnScroll(): void {
  if (performance.now() < suppressAlphaScrollSyncUntil) return;
  const sections = appsGrid.querySelectorAll<HTMLElement>(".app-section");
  if (sections.length === 0) return;
  const gridTop = appsGrid.getBoundingClientRect().top;
  let active = sections[0].dataset.letter ?? "A";
  for (const sec of sections) {
    if (sec.getBoundingClientRect().top - gridTop <= 24) {
      active = sec.dataset.letter ?? active;
    } else {
      break;
    }
  }
  setActiveAlphaLetter(active);
}

function initAlphaIndexInteraction(): void {
  let dragging = false;

  const pickLetterAtY = (clientY: number) => {
    const itemEls = appsAlphaIndex.querySelectorAll<HTMLElement>(".alpha-item");
    if (itemEls.length === 0) return;
    const itemRects = Array.from(itemEls).map((el) => {
      const r = el.getBoundingClientRect();
      return {
        letter: el.dataset.letter ?? "",
        top: r.top,
        bottom: r.bottom,
      };
    });
    const letter = pickAlphaIndexLetter(clientY, itemRects);
    if (letter) {
      scrollToAlphaLetter(letter, true, clientY, dragging);
    }
  };

  appsAlphaIndex.addEventListener("pointerdown", (e) => {
    e.preventDefault();
    dragging = true;
    try {
      appsAlphaIndex.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    pickLetterAtY(e.clientY);
  });

  appsAlphaIndex.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    e.preventDefault();
    pickLetterAtY(e.clientY);
  });

  const endDrag = (e: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    if (alphaBubbleTimer !== null) clearTimeout(alphaBubbleTimer);
    alphaBubbleTimer = window.setTimeout(() => {
      appsAlphaBubble.style.display = "none";
      alphaBubbleTimer = null;
    }, 220);
    try {
      appsAlphaIndex.releasePointerCapture(e.pointerId);
    } catch {
      // ignore
    }
  };

  appsAlphaIndex.addEventListener("pointerup", endDrag);
  appsAlphaIndex.addEventListener("pointercancel", endDrag);
  appsGrid.addEventListener("scroll", syncAlphaIndexOnScroll, { passive: true });
}

function renderAppsGrid(): void {
  const prevScrollTop = appsGrid.scrollTop;
  const kw = appsSearchInput.value.trim().toLowerCase();
  const pinnedSet = new Set(pinnedPackages);
  const runningSet = new Set(
    slots.filter((s) => s.isPlaying).map((s) => s.packageName),
  );
  const filtered = allApps.filter(
    (a) =>
      !kw ||
      a.name.toLowerCase().includes(kw) ||
      a.packageName.toLowerCase().includes(kw),
  );

  launcherAppCount.textContent =
    allApps.length > 0 ? `${filtered.length} 个应用` : "等待同步应用…";

  appsGrid.innerHTML = "";
  if (filtered.length === 0) {
    renderAlphaIndex(new Set());
    appsGrid.innerHTML = `<div style="text-align:center;color:var(--skin-text-muted);padding:48px 16px;">${
      allApps.length === 0 ? "正在同步手机应用列表，请稍候…" : "没有匹配的应用"
    }</div>`;
    return;
  }

  const groups = groupAppsAlphabetically(filtered);
  renderAlphaIndex(new Set(groups.map((g) => g.letter)));
  const notifCounts = countNotificationsByPackage(phoneNotifications);

  for (const group of groups) {
    const section = document.createElement("div");
    section.className = "app-section";
    section.dataset.letter = group.letter;

    const header = document.createElement("div");
    header.className = "app-section-header";
    header.innerHTML = `<span class="app-section-letter">${group.letter}</span><span class="app-section-rule"></span>`;
    section.appendChild(header);

    const grid = document.createElement("div");
    grid.className = "apps-section-grid";

    for (const app of group.apps) {
      const isPinned = pinnedSet.has(app.packageName);
      const isRunning = runningSet.has(app.packageName);
      const tile = document.createElement("div");
      tile.className = `app-tile${isPinned ? " pinned" : ""}${isRunning ? " running" : ""}`;
      tile.setAttribute("role", "button");
      tile.tabIndex = 0;
      tile.title = `${app.name}（点击打开，长按固定到左侧 Dock）`;

      const pinDotHtml = isPinned
        ? `<span class="app-tile-pin-dot" title="已固定在 Dock"></span>`
        : "";
      const runDotHtml = isRunning
        ? `<span class="app-tile-run-dot" aria-hidden="true"></span>`
        : "";
      tile.innerHTML = `
        <div class="app-tile-icon-wrap">
          <div class="app-tile-icon" data-app-icon="${app.packageName}">${app.name.slice(0, 1).toUpperCase()}</div>
          ${pinDotHtml}
        </div>
        <div class="app-tile-name-row">
          ${runDotHtml}
          <span class="app-tile-name"></span>
        </div>
      `;
      tile.querySelector(".app-tile-name")!.textContent = app.name;

      const iconWrapBox = tile.querySelector<HTMLElement>(".app-tile-icon-wrap")!;
      iconWrapBox.dataset.appPkg = app.packageName;
      syncElementNotificationBadge(
        iconWrapBox,
        notifCounts.get(app.packageName) ?? 0,
      );

      const iconWrap = tile.querySelector<HTMLElement>(".app-tile-icon")!;
      void iconCache.get(app.packageName).then((cached) => {
        if (cached) {
          iconWrap.innerHTML = `<img src="${cached}" alt="${app.name}" />`;
        } else if (app.icon) {
          void iconCache.set(app.packageName, app.icon);
          iconWrap.innerHTML = `<img src="${app.icon}" alt="${app.name}" />`;
        } else if (!requestedIcons.has(app.packageName)) {
          requestedIcons.add(app.packageName);
          webrtc.sendControl({
            cmd: NC_CMD.APPS_ICON_REQ,
            packageName: app.packageName,
          });
        }
      });

      // 450ms long-press pins to Dock without firing launch click on finger up
      let lpTimer: number | null = null;
      let lpFired = false;
      let startX = 0;
      let startY = 0;

      const cancelLp = () => {
        if (lpTimer !== null) {
          clearTimeout(lpTimer);
          lpTimer = null;
        }
      };

      tile.addEventListener("pointerdown", (e) => {
        if (e.button !== 0) return;
        lpFired = false;
        startX = e.clientX;
        startY = e.clientY;
        cancelLp();
        lpTimer = window.setTimeout(() => {
          lpTimer = null;
          lpFired = true;
          if (app.packageName === HOME_SCREEN_TARGET) {
            showToast("手机主屏镜像无需固定到 Dock", "info");
          } else if (!pinnedPackages.includes(app.packageName)) {
            pinnedPackages.push(app.packageName);
            saveDockPrefs();
            renderSidebarPinned();
            if (castView.style.display !== "none" && carView === "launcher") {
              renderAppsGrid();
            }
            showToast(`已将「${app.name}」固定到左侧 Dock`, "success");
          } else {
            showToast(`「${app.name}」已在左侧 Dock 固定栏`, "info");
          }
        }, 450);
      });
      tile.addEventListener("pointermove", (e) => {
        if (lpTimer !== null) {
          if (
            Math.abs(e.clientX - startX) > 8 ||
            Math.abs(e.clientY - startY) > 8
          ) {
            cancelLp();
          }
        }
      });
      tile.addEventListener("pointerup", cancelLp);
      tile.addEventListener("pointercancel", cancelLp);

      tile.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        togglePinApp(app.packageName, app.name);
      });

      tile.addEventListener("click", () => {
        if (lpFired) {
          lpFired = false;
          return;
        }
        openAppInBestSlot(app.packageName, app.name);
      });

      tile.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openAppInBestSlot(app.packageName, app.name);
        }
      });

      grid.appendChild(tile);
    }

    section.appendChild(grid);
    appsGrid.appendChild(section);
  }

  appsGrid.scrollTop = prevScrollTop;
  syncAlphaIndexOnScroll();
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "--";
  if (bytes >= 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${Math.round(bytes / 1024)} KB`;
}

function formatReleaseTime(iso?: string): string {
  if (!iso) return "--";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return dt.toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

let cachedApkInfo: LatestApkInfo | null = null;

async function refreshApkDownloadUI(): Promise<void> {
  const heroMeta = document.getElementById("hero-apk-meta");
  const versionBadge = $<HTMLElement>("apk-version-badge");
  const fileNameEl = $<HTMLElement>("apk-filename");
  const abiEl = $<HTMLElement>("apk-abi");
  const sizeEl = $<HTMLElement>("apk-size");
  const updatedEl = $<HTMLElement>("apk-updated");
  const shaEl = $<HTMLElement>("apk-sha256");
  const notesWrap = $<HTMLElement>("apk-notes-wrap");
  const notesEl = $<HTMLElement>("apk-notes");
  const directLink = $<HTMLAnchorElement>("btn-apk-download-direct");
  const apkQrBox = $<HTMLElement>("apk-qr-box");

  try {
    cachedApkInfo = await api.fetchLatestApk();
  } catch {
    cachedApkInfo = {
      available: false,
      downloadUrl: "/download/castman-latest.apk",
    };
  }

  const info = cachedApkInfo;
  const targetPath = info.downloadUrl || "/download/castman-latest.apk";
  const fullDownloadUrl = new URL(targetPath, location.origin).toString();
  directLink.href = targetPath;

  if (info.available) {
    const verLabel = info.versionName ? `v${info.versionName}` : "版本未知";
    const sizeLabel = info.size ? formatBytes(info.size) : "";
    if (heroMeta) {
      heroMeta.textContent = `${verLabel}${sizeLabel ? ` · ${sizeLabel}` : ""} · Cloudflare 高速直链`;
    }
    versionBadge.textContent = verLabel;
    fileNameEl.textContent = info.fileName ?? "castman-latest.apk";
    abiEl.textContent = info.abi ?? "arm64-v8a / armeabi-v7a";
    sizeEl.textContent = sizeLabel || "--";
    updatedEl.textContent = formatReleaseTime(info.updatedAt);
    shaEl.textContent = info.sha256
      ? `${info.sha256.slice(0, 16)}…${info.sha256.slice(-8)}`
      : "--";
    shaEl.title = info.sha256 ?? "";
    if (info.releaseNotes) {
      notesWrap.style.display = "block";
      notesEl.textContent = info.releaseNotes;
    } else {
      notesWrap.style.display = "none";
    }
    directLink.setAttribute("download", info.fileName ?? "castman-latest.apk");
    directLink.classList.remove("disabled");
    directLink.textContent = `立即下载 ${verLabel} (${sizeLabel || "APK"})`;
  } else {
    if (heroMeta) {
      heroMeta.textContent = "等待首次构建发布 · 点击查看详情";
    }
    versionBadge.textContent = "暂未发布";
    fileNameEl.textContent = "castman-latest.apk";
    abiEl.textContent = "arm64-v8a / armeabi-v7a";
    sizeEl.textContent = "--";
    updatedEl.textContent = "--";
    shaEl.textContent = "--";
    notesWrap.style.display = "none";
    directLink.classList.add("disabled");
    directLink.textContent = "等待首次 APK 发布";
  }

  try {
    apkQrBox.innerHTML = await QRCode.toString(fullDownloadUrl, {
      type: "svg",
      margin: 1,
      width: 164,
      color: { dark: "#0f172a", light: "#ffffff" },
    });
  } catch {
    apkQrBox.textContent = "二维码生成失败";
  }

  if (!isInActiveCast()) {
    if (roomPairingState?.paired) {
      updatePairingUiVisibility();
    }
    if (phoneOnline) {
      updatePhoneStatusCard();
    }
  }
}

function openDownloadModal(): void {
  $<HTMLElement>("download-modal").style.display = "flex";
  void refreshApkDownloadUI();
}

function switchManualTab(tabKey: string): void {
  document.querySelectorAll<HTMLElement>(".manual-tab").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.manualTab === tabKey);
  });
  document.querySelectorAll<HTMLElement>(".manual-panel").forEach((panel) => {
    panel.classList.toggle("active", panel.dataset.manualPanel === tabKey);
  });
  document
    .querySelector<HTMLElement>("#manual-modal .manual-body")
    ?.scrollTo({ top: 0 });
}

function openManualModal(tabKey = "quickstart"): void {
  switchManualTab(tabKey);
  $<HTMLElement>("manual-modal").style.display = "flex";
}

$<HTMLButtonElement>("app-ui-toggle").onclick = () => {
  showAllUiModes = !showAllUiModes;
  refreshAppUi();
};

function openControlCenter(): void {
  hideDockScreenPopover();
  controlCenterModal.style.display = "flex";
  showAllUiModes = false;
  refreshAppUi();
}

function openNotificationCenter(): void {
  hideDockScreenPopover();
  unreadNotifCount = 0;
  updateNotificationBadgesAndViews();
  notifCenterModal.style.display = "flex";
}

function bindUI(): void {
  refreshBrowserLabelUI();
  syncThemeUi();
  syncLargeScreenPolicyUI();

  const syncDrivingDndUI = () => {
    btnToggleDrivingDnd.classList.toggle("active", drivingDndEnabled);
    btnToggleDrivingDnd.textContent = drivingDndEnabled
      ? "驾驶免打扰: 开"
      : "驾驶免打扰: 关";
  };
  syncDrivingDndUI();
  btnNotifClear.disabled = phoneNotifications.length === 0;

  // Dock launcher toggle: Launcher Pad <-> Multi-Display Stage
  btnLauncherToggle.addEventListener("click", () => {
    if (dockUnpinMode) {
      setDockUnpinMode(false);
    }
    setCarView(carView === "launcher" ? "stage" : "launcher");
  });

  // Dock DLNA button & stage switcher controls (Candidate B)
  btnDockDlna.addEventListener("click", () => {
    if (dockUnpinMode) {
      setDockUnpinMode(false);
    }
    setCarView("dlna");
  });

  btnDlnaMirror.addEventListener("click", () => {
    void dlnaController?.pause();
    if (immersiveMode) {
      setImmersiveMode(false);
    }
    setCarView(getOrderedActiveSlots().length > 0 ? "stage" : "launcher");
  });

  btnDlnaFullscreen.addEventListener("click", () => {
    setImmersiveMode(!immersiveMode);
  });

  btnDockUnpinDone.addEventListener("click", () => {
    setDockUnpinMode(false);
  });

  document.addEventListener("pointerdown", (e) => {
    if (dockUnpinMode && !sidebar.contains(e.target as Node)) {
      setDockUnpinMode(false);
    }
  });

  btnExitSlotFull.addEventListener("click", () => {
    const fullSlot = getOrderedActiveSlots().find((s) => s.isFullscreen);
    slots.forEach((s) => {
      if (s.isPlaying) {
        s.setFullscreen(false, false);
        s.rootEl.style.display = "flex";
      }
    });
    if (fullSlot) {
      fullSlot.setLargeScreen(
        resolvePreferredLargeScreen(fullSlot.packageName, {
          landscape: fullSlot.landscape,
          space: fullSlot.space,
          isFullscreen: false,
        }),
        false,
      );
    }
    relayoutSlots();
    fullSlot?.notifyFullscreenSize();
  });

  btnAddSlot.addEventListener("click", () => {
    setCarView("launcher");
  });

  btnHomeView.addEventListener("click", () => {
    openAppInBestSlot(HOME_SCREEN_TARGET, "手机主屏");
  });

  // Topbar & Dock Control Center / Notification Center
  btnControlCenter.addEventListener("click", openControlCenter);
  btnDockControl.addEventListener("click", openControlCenter);
  btnDockNotif.addEventListener("click", openNotificationCenter);
  btnLauncherNotifAll.addEventListener("click", (e) => {
    e.stopPropagation();
    openNotificationCenter();
  });
  launcherNotifText.addEventListener("click", (e) => {
    e.stopPropagation();
    const latest = phoneNotifications[0];
    if (latest?.packageName) {
      openAppInBestSlot(latest.packageName, latest.appName);
    } else {
      openNotificationCenter();
    }
  });
  launcherNotifStrip.addEventListener("click", openNotificationCenter);

  // Immersive Fullscreen Mode
  btnImmersive.addEventListener("click", () => {
    setImmersiveMode(true);
  });
  btnCcImmersive.addEventListener("click", () => {
    controlCenterModal.style.display = "none";
    setImmersiveMode(true);
  });
  immersiveExitZone.addEventListener("click", () => {
    setImmersiveMode(false);
  });
  const handleNativeFullscreenChange = () => {
    const native = getNativeFullscreenElement(document);
    immersiveExitZone.style.display = native ? "flex" : "none";
    if (!native && immersiveMode) {
      setImmersiveMode(false, { syncBrowserFullscreen: false });
    }
  };
  document.addEventListener("fullscreenchange", handleNativeFullscreenChange);
  document.addEventListener("webkitfullscreenchange", handleNativeFullscreenChange);
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    const openOverlays = Array.from(
      document.querySelectorAll<HTMLElement>(".modal-overlay"),
    ).filter((el) => el.style.display !== "none" && getComputedStyle(el).display !== "none");
    if (openOverlays.length > 0) {
      closeOverlay(openOverlays[openOverlays.length - 1]);
      return;
    }
    if (immersiveMode) {
      setImmersiveMode(false);
    }
  });

  // Notifications & Driving DND
  btnToggleDrivingDnd.addEventListener("click", () => {
    drivingDndEnabled = !drivingDndEnabled;
    saveDrivingDndPref(drivingDndEnabled);
    syncDrivingDndUI();
    showToast(
      drivingDndEnabled
        ? "已开启驾驶免打扰：仅保留高德导航与微信消息弹窗"
        : "已关闭驾驶免打扰：显示全部手机通知",
      "info",
    );
  });

  btnNotifClear.addEventListener("click", () => {
    clearAllPhoneNotifications();
  });

  btnNotifBannerClose.addEventListener("click", (e) => {
    e.stopPropagation();
    hideNotificationBanner();
  });
  const openActiveBannerApp = () => {
    const item = activeBannerNotification;
    hideNotificationBanner();
    if (item?.packageName) {
      openAppInBestSlot(item.packageName, item.appName);
    }
  };
  btnNotifBannerOpen.addEventListener("click", (e) => {
    e.stopPropagation();
    openActiveBannerApp();
  });
  notifBannerCard.addEventListener("click", (e) => {
    if (btnNotifBannerClose.contains(e.target as Node)) return;
    openActiveBannerApp();
  });

  // Rename Car Browser Label
  const openRenameModal = () => {
    renameBrowserInput.value = browserLabel;
    renameBrowserModal.style.display = "flex";
    renameBrowserInput.focus();
  };
  btnBrowserLabel.addEventListener("click", openRenameModal);

  btnRenameSave.addEventListener("click", () => {
    const saved = saveBrowserLabel(getSafeStorage(), renameBrowserInput.value);
    const next =
      saved ||
      defaultBrowserLabel(
        typeof navigator !== "undefined" ? navigator.userAgent : "",
        browserId,
      );
    browserLabel = next;
    refreshBrowserLabelUI();
    signaling.setBrowserLabel(next);
    persistLabelClock(Math.max(Date.now(), labelAt + 1));
    if (signaling.isConnected()) sendBrowserLabel();
    renameBrowserModal.style.display = "none";
    showToast(`车机名称已更新为「${next}」`, "success");
  });

  // Unpair flow
  const openUnpairConfirm = () => {
    unpairConfirmModal.style.display = "flex";
  };
  btnStandbyUnpair.addEventListener("click", openUnpairConfirm);
  btnUnpairOpen.addEventListener("click", openUnpairConfirm);
  btnUnpairConfirm.addEventListener("click", () => {
    void executeWebUnpair();
  });

  // Paired Standby secondary shortcuts
  btnStandbyDiag.addEventListener("click", openDiagnostics);
  btnStandbyActivateGuide.addEventListener("click", () => {
    openManualModal("wireless");
  });
  btnStandbyDownload.addEventListener("click", () => {
    openDownloadModal();
  });
  btnPairedAppUpdate.addEventListener("click", () => {
    openDownloadModal();
  });

  // Screen power, Diagnostics, WebUSB, APK, Manual inside Control Center & Dock
  btnDockScreen.addEventListener("click", requestTogglePhoneScreenPower);
  dockScreenPopover.addEventListener("click", hideDockScreenPopover);
  btnScreenToggle.addEventListener("click", requestTogglePhoneScreenPower);

  $<HTMLButtonElement>("btn-diagnostics").addEventListener("click", () => {
    controlCenterModal.style.display = "none";
    openDiagnostics();
  });

  document.getElementById("btn-diag-tab-link")?.addEventListener("click", () => {
    switchDiagnosticsTab("link");
  });
  document.getElementById("btn-diag-tab-probe")?.addEventListener("click", () => {
    switchDiagnosticsTab("probe");
  });

  const openDiagFromVersion = () => openDiagnostics("link");
  signalingBadge.addEventListener("click", openDiagFromVersion);
  document.getElementById("topbar-version-badge")?.addEventListener(
    "click",
    openDiagFromVersion,
  );
  document.getElementById("pairing-version-badge")?.addEventListener(
    "click",
    openDiagFromVersion,
  );

  $<HTMLButtonElement>("btn-webusb").addEventListener("click", () => {
    controlCenterModal.style.display = "none";
    $<HTMLElement>("webusb-modal").style.display = "flex";
  });

  $<HTMLButtonElement>("btn-download-app").addEventListener("click", () => {
    controlCenterModal.style.display = "none";
    openDownloadModal();
  });

  $<HTMLButtonElement>("btn-hero-download").addEventListener("click", () => {
    openDownloadModal();
  });

  $<HTMLButtonElement>("btn-manual").addEventListener("click", () => {
    controlCenterModal.style.display = "none";
    openManualModal("quickstart");
  });

  $<HTMLButtonElement>("btn-hero-manual").addEventListener("click", () => {
    openManualModal("quickstart");
  });

  $<HTMLButtonElement>("btn-download-to-manual").addEventListener("click", () => {
    $<HTMLElement>("download-modal").style.display = "none";
    openManualModal("wireless");
  });

  $<HTMLButtonElement>("btn-webusb-to-manual").addEventListener("click", () => {
    $<HTMLElement>("webusb-modal").style.display = "none";
    openManualModal("wireless");
  });

  $<HTMLButtonElement>("btn-manual-open-download").addEventListener(
    "click",
    () => {
      $<HTMLElement>("manual-modal").style.display = "none";
      openDownloadModal();
    },
  );

  const openWebUsbFromManual = () => {
    $<HTMLElement>("manual-modal").style.display = "none";
    $<HTMLElement>("webusb-modal").style.display = "flex";
  };
  $<HTMLButtonElement>("btn-manual-open-webusb").addEventListener(
    "click",
    openWebUsbFromManual,
  );
  $<HTMLButtonElement>("btn-manual-open-webusb-2").addEventListener(
    "click",
    openWebUsbFromManual,
  );

  document.querySelectorAll<HTMLElement>(".manual-tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.manualTab;
      if (key) switchManualTab(key);
    });
  });

  document.querySelectorAll<HTMLElement>("[data-jump-manual]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.jumpManual;
      if (key) switchManualTab(key);
    });
  });

  btnTheme.addEventListener("click", themeCtrl.toggle);
  btnCcTheme.addEventListener("click", themeCtrl.toggle);

  const submitPasscode = () => {
    clearConnectionUiState();
    api.setPasscode(passcodeInput.value.trim());
    passcodeRow.style.display = "none";
    if (currentRoomId && isValidRoomId(currentRoomId)) {
      if (!signaling.isActive()) {
        connectToRoom(currentRoomId, false);
      }
      void ensurePairingForRoom(currentRoomId, { forceNewCode: true });
    } else {
      autoRegenerateCount = 0;
      void createAndConnectNewRoom({ reason: "initial" });
    }
  };
  if (passcodeForm) {
    passcodeForm.addEventListener("submit", (e) => {
      e.preventDefault();
      submitPasscode();
    });
  } else {
    btnPasscodeSubmit.addEventListener("click", submitPasscode);
    passcodeInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        submitPasscode();
      }
    });
  }

  const reinitRoomChannel = () => {
    $<HTMLElement>("diag-modal").style.display = "none";
    clearConnectionUiState();
    occupiedMode = null;
    updatePairingUiVisibility();
    if (passcodeRow.style.display !== "none") {
      api.setPasscode(passcodeInput.value.trim());
    }
    autoRegenerateCount = 0;
    clearCachedPairingGrant();
    void createAndConnectNewRoom({
      reason: "manual",
      notifyMessage: "已重新初始化连接通道，请用手机重新扫码配对",
    });
  };
  btnReinitRoom.addEventListener("click", reinitRoomChannel);
  btnDiagReinitRoom.addEventListener("click", reinitRoomChannel);

  async function startCastFlow(options?: { forceUnmask?: boolean }): Promise<void> {
    webDiagLog.info("APP", "start cast", { phoneOnline, phoneCheck, signaling: signaling.isConnected() });
    if (skipPendingPermission) {
      skipPendingPermission();
      return;
    }
    if (!signaling.isConnected()) {
      showConnectionError({
        kind: "signaling",
        title: "信令尚未连接",
        desc: "当前信令通道未连接，无法发起投屏协商。请点击「手动重试」重连信令或「重置连接」。",
        canRetry: true,
      });
      showToast("信令尚未连接", "warn");
      return;
    }
    if (!phoneOnline) {
      showToast("手机尚未上线，请先打开手机 castman 或扫码配对", "warn");
      return;
    }
    clearConnectionUiState();
    diagMismatchAlert.style.display = "none";

    if (phoneReadiness && !phoneReadiness.wifiConnected) {
      showToast("提示：检测到手机未连接 Wi-Fi 热点，请先将手机连入车机热点", "warn");
    }

    const room = currentRoomId;
    btnStartCast.style.display = "inline-block";
    btnStartCast.textContent = "跳过授权，尝试直连";
    const skip = new Promise<{ ok: false; error: string }>((resolve) => {
      skipPendingPermission = () => resolve({ ok: false, error: "已跳过" });
    });
    setConnectionIndicator(
      "connecting",
      "请在车机浏览器允许麦克风，以获取热点地址；拒绝后将尝试直接连接",
    );
    const unmask = await Promise.race([
      webrtc.unmaskLocalIpCandidates(options?.forceUnmask ?? false),
      skip,
    ]);
    skipPendingPermission = undefined;
    btnStartCast.textContent = "开始投屏";
    if (room !== currentRoomId || !signaling.isConnected() || !phoneOnline) {
      isNegotiatingConnection = false;
      updatePhoneStatusCard();
      return;
    }
    if (!unmask.ok) {
      showToast(
        `本地 IP 授权未完成（${unmask.error ?? "已跳过"}），正在尝试热点被动直连…`,
        "warn",
      );
    }
    showConnectionProgress(
      "正在请求手机建立热点 LAN 直连…",
      "若首次直连失败系统将自动重试；超过上限后会停止并提示原因",
    );
    webrtc.requestNegotiation(false);
  }

  btnStartCast.addEventListener("click", () => {
    void startCastFlow();
  });

  btnStandbyStartCast.addEventListener("click", () => {
    if (!phoneOnline && roomPairingState?.paired) {
      if (!signaling.isConnected()) {
        showToast("信令尚未连接，请稍后重试", "warn");
        return;
      }
      if (isPendingWakeActive()) {
        signaling.send({
          type: "command",
          cmdType: "session.wake_cancel",
          payload: { reason: "web_user_cancel" },
        });
        showToast("已取消远程唤醒投屏请求", "info");
      } else {
        signaling.send({
          type: "command",
          cmdType: "session.wake_request",
          payload: { browserLabel },
        });
        showToast("已请求自动投屏。若手机未响应，请打开 castman", "info");
      }
      return;
    }
    void startCastFlow();
  });

  btnRetryConnect.addEventListener("click", () => {
    webDiagLog.info("APP", "manual retry");
    diagMismatchAlert.style.display = "none";
    if (activeConnectionError?.kind === "signaling" || !signaling.isConnected()) {
      clearConnectionUiState();
      if (currentRoomId && isValidRoomId(currentRoomId)) {
        connectToRoom(currentRoomId, false);
        if (!roomPairingState?.paired) {
          void ensurePairingForRoom(currentRoomId, { forceNewCode: false });
        }
      } else {
        autoRegenerateCount = 0;
        void createAndConnectNewRoom({ reason: "initial" });
      }
      return;
    }
    if (phoneOnline) {
      void startCastFlow();
      return;
    }
    clearConnectionUiState();
    updatePhoneStatusCard();
  });

  btnResetConnection.addEventListener("click", () => {
    webDiagLog.info("APP", "manual reset");
    if (skipPendingPermission) {
      skipPendingPermission();
      skipPendingPermission = undefined;
    }
    diagMismatchAlert.style.display = "none";
    webrtc.close(true);
    webrtc.clearCachedLocalIp();
    exitCastView();
    clearConnectionUiState();
    if (signaling.isConnected() && phoneOnline) {
      signaling.send({
        type: "command",
        cmdType: "session.end",
        payload: { reason: "web_user_reset" },
      });
      signaling.send({
        type: "command",
        cmdType: "device.probe",
        payload: { action: "query" },
      });
      updatePhoneStatusCard();
      showToast("已重置连接与本地缓存，可点击「开始投屏」", "info");
    } else if (currentRoomId && isValidRoomId(currentRoomId)) {
      connectToRoom(currentRoomId, false);
      if (!roomPairingState?.paired) {
        void ensurePairingForRoom(currentRoomId, {
          forceNewCode: false,
          showErrorToast: false,
        });
      }
      updatePhoneStatusCard();
      showToast("已重置连接并重新连接信令", "info");
    } else {
      autoRegenerateCount = 0;
      void createAndConnectNewRoom({
        reason: "manual",
        notifyMessage: "已重置连接状态",
      });
    }
  });

  btnTakeover.addEventListener("click", () => {
    clearConnectionUiState();
    occupiedMode = null;
    updatePairingUiVisibility();
    connectToRoom(currentRoomId, true);
  });

  btnAudioRoute.addEventListener("click", () => {
    rememberAudioRoute(audioRouteTarget === "car" ? "device" : "car");
    if (audioRouteTarget === "car") {
      audioUnsupportedWarned = false;
    }
    sendAudioRoute();
    showToast(
      audioRouteTarget === "car"
        ? "已切换音频至车机/网页播放"
        : "已释放音频采集，声音切回手机扬声器 / 蓝牙",
      "info",
    );
  });

  btnMuteAudio.addEventListener("click", () => {
    const nextMuted = !webrtc.isAudioMuted();
    webrtc.setAudioMuted(nextMuted);
    btnMuteAudio.textContent = nextMuted ? "已静音" : "静音";
  });

  const stopCastFlow = () => {
    controlCenterModal.style.display = "none";
    clearConnectionUiState();
    const sentOverSignaling =
      phoneOnline &&
      signaling.send({
        type: "command",
        cmdType: "session.end",
        payload: { reason: "web_user_stop" },
      });
    const sentOverDc =
      !sentOverSignaling &&
      webrtc.sendControl({
        cmd: NC_CMD.SESSION_TERMINATE,
        reason: "web_user_stop",
      });
    if (sentOverDc) {
      window.addEventListener("popstate", () => {
    const modal = document.getElementById("diag-modal");
    if (isDiagnosticsRoute(location)) {
      openDiagnostics("probe", { standalone: true });
    } else if (modal && modal.style.display !== "none" && modal.getAttribute("data-standalone") === "true") {
      closeOverlay(modal);
    }
  });

  if (isDiagnosticsRoute(location)) {
    openDiagnostics("probe", { standalone: true });
  }

  window.setTimeout(() => {
        exitCastView();
        updatePhoneStatusCard();
      }, 80);
    } else {
      exitCastView();
      updatePhoneStatusCard();
    }
  };
  btnStopCast.addEventListener("click", stopCastFlow);
  btnLauncherStopCast.addEventListener("click", stopCastFlow);

  qualityPills
    .querySelectorAll<HTMLButtonElement>("[data-quality]")
    .forEach((pill) => {
      pill.addEventListener("click", () => {
        const preset = pill.dataset.quality as QualityPreset | undefined;
        if (!preset) return;
        webrtc.setQualityPreset(preset);
        qualityPills
          .querySelectorAll<HTMLButtonElement>("[data-quality]")
          .forEach((el) => el.classList.toggle("active", el === pill));
      });
    });

  largeScreenPills
    .querySelectorAll<HTMLButtonElement>("[data-large-screen]")
    .forEach((pill) => {
      pill.addEventListener("click", () => {
        const policy = pill.dataset.largeScreen as LargeScreenPolicy | undefined;
        if (!policy) return;
        largeScreenPolicy = policy;
        saveLargeScreenPolicy(policy);
        syncLargeScreenPolicyUI();
        for (const slot of getOrderedActiveSlots()) {
          if (slot.packageName === HOME_SCREEN_TARGET) continue;
          const nextLarge = resolvePreferredLargeScreen(slot.packageName, {
            landscape: slot.landscape,
            space: slot.space,
            isFullscreen: slot.isFullscreen,
          });
          slot.setLargeScreen(nextLarge, true);
        }
        showToast(
          policy === "off"
            ? "大屏平板布局已关闭：所有独立屏使用标准手机布局"
            : policy === "always"
              ? "大屏平板布局已全部开启 (sw600dp)"
              : "已切换为宽屏自动开启大屏布局 (横屏/2x/全屏触发 sw600dp)",
          "info",
        );
      });
    });

  appsSearchInput.addEventListener("input", () => renderAppsGrid());

  $<HTMLButtonElement>("btn-upload-diag-log").addEventListener("click", async () => {
    const btn = $<HTMLButtonElement>("btn-upload-diag-log");
    const box = $<HTMLElement>("diag-upload-result");
    btn.disabled = true;
    btn.textContent = "上传中…";
    try {
      await webrtc.captureIceStatsSnapshot("manual_upload");
      const summary = {
        ...webrtc.getDiagnosticSummary(),
        versions: diagnosticVersions(),
        webBuild: getWebBuildInfo(),
        signalingConnected: signaling.isConnected(),
        phoneOnline,
        phoneReadiness,
      };
      const buildInfo = getWebBuildInfo();
      const res = await webDiagLog.upload({
        roomId: currentRoomId,
        appVersion: `${buildInfo.version} (${buildInfo.commit})`,
        summary,
      });
      if (res.ok && res.id) {
        box.className = "diag-alert diag-upload-box";
        box.textContent = `网页诊断日志已上传，日志 ID：${res.id}（请把此 ID 发给开发者分析）`;
        box.style.display = "block";
        showToast(`网页诊断日志已上传：${res.id}`, "success");
      } else {
        box.className = "diag-alert error";
        box.textContent = `日志上传失败：${res.error ?? "未知错误"}`;
        box.style.display = "block";
        showToast(`日志上传失败：${res.error ?? "未知错误"}`, "error");
      }
    } finally {
      btn.disabled = false;
      btn.textContent = "上传诊断日志";
    }
  });

  $<HTMLButtonElement>("btn-unmask-lan").addEventListener("click", async () => {
    const res = await webrtc.unmaskLocalIpCandidates(true);
    if (res.ok) {
      clearConnectionUiState();
      diagMismatchAlert.style.display = "none";
      showToast("已解除 mDNS 隐藏，正在重建热点 LAN 直连…", "success");
      webrtc.requestNegotiation(false);
    } else {
      showToast(
        `无法获取本地 IP 权限：${res.error ?? "请检查浏览器地址栏麦克风权限设置"}`,
        "error",
      );
    }
  });

  $<HTMLButtonElement>("btn-force-idr").addEventListener("click", () => {
    const focused = slots.find((s) => s.isPlaying && s.isFocused);
    webrtc.requestKeyFrame(focused?.stageId);
    showToast(
      focused
        ? `已请求「${focused.appLabel || focused.stageId}」发送关键帧`
        : "已请求手机发送关键帧",
      "info",
    );
  });

  $<HTMLButtonElement>("btn-ice-restart").addEventListener("click", () => {
    clearConnectionUiState();
    diagMismatchAlert.style.display = "none";
    if (webrtc.requestNegotiation(true)) {
      showToast("已触发热点 LAN 重新协商", "info");
    }
  });

  $<HTMLButtonElement>("btn-webusb-run").addEventListener("click", async () => {
    const statusEl = $<HTMLElement>("webusb-status");
    const mod = await import("./core/webusbActivate.ts");
    const result = await mod.activateAdbTcpip5555((msg) => {
      statusEl.textContent = msg;
    });
    statusEl.textContent = result.message;
    showToast(result.message, result.ok ? "success" : "warn");
  });

  document.querySelectorAll<HTMLElement>("[data-close]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetId = btn.dataset.close;
      if (targetId) closeOverlay($<HTMLElement>(targetId));
    });
  });

  document.querySelectorAll<HTMLElement>(".modal-overlay").forEach((overlay) => {
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) closeOverlay(overlay);
    });
  });

  // Also cover changes to the dock or focus banner without a window resize.
  if (typeof ResizeObserver !== "undefined") {
    new ResizeObserver(() => relayoutSlots()).observe(slotsStage);
  }
  window.addEventListener("online", () => {
    if (
      !currentRoomId &&
      pairingNeedsOnlineRetry &&
      !pairingRequestInFlight &&
      !regeneratingRoom
    ) {
      void createAndConnectNewRoom({ reason: "initial" });
    }
  });
  window.addEventListener("pagehide", (event) => {
    if (!event.persisted && isInActiveCast()) {
      webrtc.sendControl({ cmd: NC_CMD.SESSION_TERMINATE, reason: "web_user_stop" });
    }
    stopPairingPoll();
    signaling.disconnect();
  });

  // Expose startCastFlow hook for phone-initiated session.start_request
  startCastFlowTrigger = () => {
    void startCastFlow();
  };
}

let startCastFlowTrigger: (() => void) | null = null;

// Override session.start_request handler via wrapper? Wait — let's wire startCastFlow cleanly!
// Let's keep handleSignalingMessage calling startCastFlowTrigger?.() instead of duplicate logic.
function registerAppShellServiceWorker(): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    return;
  }
  const isDev = Boolean(
    (import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV,
  );
  if (isDev) {
    void navigator.serviceWorker.getRegistrations().then((regs) => {
      for (const reg of regs) {
        void reg.unregister();
      }
    });
    return;
  }
  if (
    location.protocol !== "https:" &&
    location.hostname !== "localhost" &&
    location.hostname !== "127.0.0.1"
  ) {
    return;
  }
  const register = () => {
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {
      // Ignore registration failures in restricted car WebViews
    });
  };
  if (document.readyState === "complete") {
    register();
  } else {
    window.addEventListener("load", register, { once: true });
  }
}

async function checkServiceHealthInBackground(): Promise<void> {
  try {
    const health = await api.health();
    if (health.passcodeRequired) {
      passcodeRow.style.display = "flex";
    }
  } catch {
    // dev server offline or transient network timeout
  }
}

function renderWebBuildInfo(): void {
  const info = getWebBuildInfo();
  const compact = formatCompactBuildBadge(info);
  const detailed = formatDetailedBuildInfo(info);

  const topbarBadge = document.getElementById("topbar-version-badge");
  if (topbarBadge) {
    topbarBadge.textContent = compact;
    topbarBadge.title = `前端版本：${compact}（点击查看诊断详情）`;
  }

  const pairingBadge = document.getElementById("pairing-version-badge");
  if (pairingBadge) {
    pairingBadge.textContent = compact;
    pairingBadge.title = `前端版本：${compact}（点击查看诊断详情）`;
  }

  $<HTMLElement>("diag-web-version").textContent = `v${info.version}`;
  $<HTMLElement>("diag-wire-version").textContent = protocolLabel(webrtc.sessionProtocol);
  $<HTMLElement>("diag-web-build").textContent = `Web 构建 · ${formatBuildDetails(info)}`;
  refreshAndroidVersion();

  console.info("[castman Web]", detailed);
}

function initWebUpdateNotifier(): void {
  const banner = document.getElementById("web-update-banner");
  const versionEl = document.getElementById("web-update-version");
  const btnReload = document.getElementById(
    "btn-web-update-reload",
  ) as HTMLButtonElement | null;
  const btnDismiss = document.getElementById(
    "btn-web-update-dismiss",
  ) as HTMLButtonElement | null;
  const diagUpdateRow = document.getElementById("diag-web-update-row");
  const diagUpdateText = document.getElementById("diag-web-update-text");
  const btnDiagUpdate = document.getElementById(
    "btn-diag-web-update",
  ) as HTMLButtonElement | null;
  const topbarBadge = document.getElementById("topbar-version-badge");
  const pairingBadge = document.getElementById("pairing-version-badge");

  let reloading = false;
  const triggerUpdateReload = () => {
    if (reloading) return;
    reloading = true;
    if (btnReload) {
      btnReload.disabled = true;
      btnReload.textContent = "正在更新…";
    }
    if (btnDiagUpdate) {
      btnDiagUpdate.disabled = true;
      btnDiagUpdate.textContent = "正在更新…";
    }
    void prepareAndReloadForUpdate();
  };

  btnReload?.addEventListener("click", triggerUpdateReload);
  btnDiagUpdate?.addEventListener("click", triggerUpdateReload);

  const showUpdatePrompt = (remote: WebBuildInfo) => {
    const compact = formatCompactBuildBadge(remote);

    if (versionEl) {
      versionEl.textContent = compact;
      versionEl.title = compact;
    }
    if (banner) {
      banner.style.display = "flex";
    }
    if (diagUpdateRow) {
      diagUpdateRow.style.display = "flex";
    }
    if (diagUpdateText) {
      diagUpdateText.textContent = `发现新版本 ${compact}`;
    }
    if (topbarBadge) {
      topbarBadge.classList.add("has-update");
      topbarBadge.title = `发现网页端新版本：${compact}（点击查看并更新）`;
    }
    if (pairingBadge) {
      pairingBadge.classList.add("has-update");
      pairingBadge.title = `发现网页端新版本：${compact}（点击查看并更新）`;
    }
  };

  const checker = createWebUpdateChecker({
    currentBuild: getWebBuildInfo(),
    onUpdateAvailable: showUpdatePrompt,
  });

  btnDismiss?.addEventListener("click", () => {
    if (banner) banner.style.display = "none";
    checker.dismiss();
  });

  checker.start();
}

async function bootstrap(): Promise<void> {
  const cleanedUrl = stripForceReloadParam(location.href);
  if (cleanedUrl !== null) {
    history.replaceState(null, "", cleanedUrl);
  }
  renderWebBuildInfo();
  updateSignalingBadge();
  initDisplaySlots();
  bindUI();
  initAlphaIndexInteraction();
  initViewportLayout(() => relayoutSlots());
  setupCarFullscreenBanner();
  renderSidebarPinned();
  registerAppShellServiceWorker();
  initWebUpdateNotifier();

  passcodeInput.value = api.getPasscode();

  void checkServiceHealthInBackground();

  const initial = resolveInitialRoom({
    urlRoom: new URLSearchParams(location.search).get("room"),
    storedRoom: readStoredRoomId(),
  });

  if (initial.invalidUrlRoom) {
    syncUrlRoomParam(null);
    showToast("链接中的房间号格式无效，已忽略", "warn");
  }

  if (initial.roomId) {
    connectToRoom(initial.roomId, false);
    void ensurePairingForRoom(initial.roomId, {
      forceNewCode: false,
      showErrorToast: false,
    });
  } else {
    if (initial.corruptedStoredRoom) {
      clearStoredRoomState();
      showToast("本地保存的房间号无效，正在重新生成新房间…", "warn");
    }
    void createAndConnectNewRoom({ reason: "initial" });
  }

  window.addEventListener("popstate", () => {
    const modal = document.getElementById("diag-modal");
    if (isDiagnosticsRoute(location)) {
      openDiagnostics("probe", { standalone: true });
    } else if (modal && modal.style.display !== "none" && modal.getAttribute("data-standalone") === "true") {
      closeOverlay(modal);
    }
  });

  if (isDiagnosticsRoute(location)) {
    openDiagnostics("probe", { standalone: true });
  }

  window.setTimeout(() => {
    if (!cachedApkInfo) {
      void refreshApkDownloadUI();
    }
  }, 1_500);
}

void bootstrap();
