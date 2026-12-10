import "./styles/main.css";
import QRCode from "qrcode";
import {
  CTRL_CMD,
  DISPLAY_NAMES,
  isValidRoomId,
  LAUNCHER_PKG,
  type ActivationStatusPayload,
  type AppInfo,
  type ControlMessage,
  type QualityPreset,
  type SignalingMessage,
} from "@niocast/shared";
import {
  ALPHA_INDEX_LETTERS,
  groupAppsAlphabetically,
  pickAlphaIndexLetter,
} from "./core/appSort.ts";
import { DisplaySlot } from "./core/displaySlot.ts";
import { AppIconCache } from "./core/iconCache.ts";
import { SteeringWheelMediaController } from "./core/mediaKey.ts";
import {
  canReuseCachedPairingGrant,
  evaluatePairingStartError,
  evaluateRoomHealthProbeResult,
  evaluateSignalingCloseRecovery,
  isFatalRoomErrorCode,
  MAX_AUTO_ROOM_REGENERATIONS,
  PAIRING_GRANT_STORAGE_KEY,
  resolveInitialRoom,
  ROOM_STORAGE_KEY,
  type CachedPairingGrant,
} from "./core/roomPolicy.ts";
import {
  ApiError,
  EdgeApiClient,
  SignalingClient,
  type LatestApkInfo,
  type PairingStartResponse,
} from "./core/signaling.ts";
import { computeSlotLayouts } from "./core/slotLayout.ts";
import {
  getDeviceLabel,
  initAutoTheme,
  initViewportLayout,
  setupCarFullscreenBanner,
} from "./core/themeAndEnv.ts";
import {
  formatCastStatusText,
  shouldIgnoreSignalingPeerLeft,
} from "./core/connectionPolicy.ts";
import { WebRtcManager, type TransportDiagnostics } from "./core/webrtc.ts";

const $ = <T extends HTMLElement>(id: string): T =>
  document.getElementById(id) as T;

const api = new EdgeApiClient();
const iconCache = new AppIconCache();
const themeCtrl = initAutoTheme();

// UI elements
const connDot = $<HTMLElement>("conn-dot");
const connStatus = $<HTMLElement>("conn-status");
const transportBadge = $<HTMLElement>("transport-badge");
const metricsBadge = $<HTMLElement>("metrics-badge");
const qualitySelect = $<HTMLSelectElement>("quality-select");
const btnAudioRoute = $<HTMLButtonElement>("btn-audio-route");
const btnMuteAudio = $<HTMLButtonElement>("btn-mute-audio");
const btnStopCast = $<HTMLButtonElement>("btn-stop-cast");
const pairingView = $<HTMLElement>("pairing-view");
const castView = $<HTMLElement>("cast-view");
const slotsWrapper = $<HTMLElement>("slots-wrapper");
const qrBox = $<HTMLElement>("qr-box");
const pairCodeEl = $<HTMLElement>("pair-code");
const manualRoomInput = $<HTMLInputElement>("manual-room-input");
const passcodeRow = $<HTMLElement>("passcode-row");
const passcodeInput = $<HTMLInputElement>("passcode-input");
const phoneStatusBox = $<HTMLElement>("phone-status-box");
const phoneStatusTitle = $<HTMLElement>("phone-status-title");
const phoneStatusDesc = $<HTMLElement>("phone-status-desc");
const btnStartCast = $<HTMLButtonElement>("btn-start-cast");
const btnTakeover = $<HTMLButtonElement>("btn-takeover");
const appsGrid = $<HTMLElement>("apps-grid");
const appsAlphaIndex = $<HTMLElement>("apps-alpha-index");
const appsAlphaBubble = $<HTMLElement>("apps-alpha-bubble");
const appsSearchInput = $<HTMLInputElement>("apps-search-input");
const btnHomeView = $<HTMLButtonElement>("btn-home-view");
const sidebarPinned = $<HTMLElement>("sidebar-pinned");
const toastContainer = $<HTMLElement>("toast-container");

// Application state
let currentRoomId = "";
let pairingPollTimer: number | null = null;
let pairingFlowSeq = 0;
let pairingRequestInFlight = false;
let pairingNeedsOnlineRetry = false;
let probingRoomHealth = false;
let lastRoomProbeAt = 0;
let lastRoomProbedId = "";
let regeneratingRoom = false;
let autoRegenerateCount = 0;
let phoneOnline = false;
let phoneScreenOn = true;
let audioRouteTarget: "web" | "phone" = "web";
let phoneActivation: ActivationStatusPayload | null = null;
let allApps: AppInfo[] = [];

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
const PINNED_STORAGE_KEY = "niocast_pinned_apps";
const RECENT_STORAGE_KEY = "niocast_recent_apps";
const MAX_RECENT_APPS = 5;
const DEFAULT_PINNED_APPS = [
  "com.autonavi.minimap",
  "com.netease.cloudmusic",
  "com.ss.android.ugc.aweme",
  "com.tencent.mm",
];

function loadStringArray(key: string, fallback: string[]): string[] {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return [...fallback];
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((x): x is string => typeof x === "string" && x.length > 0);
    }
  } catch {
    // ignore malformed storage
  }
  return [...fallback];
}

let pinnedPackages: string[] = loadStringArray(PINNED_STORAGE_KEY, DEFAULT_PINNED_APPS);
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
  if (!pkg || pkg === LAUNCHER_PKG) return;
  recentPackages = [pkg, ...recentPackages.filter((p) => p !== pkg)].slice(0, 12);
  saveDockPrefs();
  renderSidebarPinned();
}

function togglePinApp(pkg: string, label?: string): void {
  if (!pkg || pkg === LAUNCHER_PKG) return;
  const idx = pinnedPackages.indexOf(pkg);
  if (idx >= 0) {
    pinnedPackages.splice(idx, 1);
    showToast(`已取消固定「${label ?? pkg}」`, "info");
  } else {
    pinnedPackages.push(pkg);
    showToast(`已固定「${label ?? pkg}」到左侧 Dock`, "success");
  }
  saveDockPrefs();
  renderSidebarPinned();
  if ($<HTMLElement>("apps-modal").style.display !== "none") {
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
  connStatus.textContent = text;
}

function isInActiveCast(): boolean {
  return castView.style.display !== "none" && webrtc.isSessionActive();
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

const signaling = new SignalingClient({
  onOpen: () => {
    $<HTMLElement>("diag-room").textContent = currentRoomId;
    if (currentRoomId) {
      webrtc.prefetchIceServers(currentRoomId);
    }
    if (isInActiveCast()) {
      refreshActiveCastIndicator();
    } else {
      setConnectionIndicator("connecting", `信令已连接 · 房间 ${currentRoomId}`);
      if (pairingNeedsOnlineRetry && !pairingRequestInFlight && currentRoomId) {
        void ensurePairingForRoom(currentRoomId, {
          forceNewCode: false,
          showErrorToast: false,
        });
      }
    }
  },
  onClose: (code, reason, meta) => {
    const action = evaluateSignalingCloseRecovery({
      code,
      openedBeforeClose: meta.openedBeforeClose,
      consecutiveFailedOpens: meta.consecutiveFailedOpens,
      inActiveCast: isInActiveCast(),
    });

    if (action === "ignore") {
      return;
    }

    if (action === "occupied") {
      if (isInActiveCast()) {
        refreshActiveCastIndicator();
        return;
      }
      setConnectionIndicator("error", "房间已被另一个网页占用");
      phoneStatusBox.style.display = "block";
      phoneStatusTitle.textContent = "已有其他车机/电脑在投屏";
      phoneStatusDesc.textContent =
        "点击「接管当前投屏」可强制切换到当前屏幕，或点击左侧「更换房间」创建新房间。";
      btnStartCast.style.display = "none";
      btnTakeover.style.display = "inline-block";
      return;
    }

    if (action === "superseded") {
      exitCastView();
      setConnectionIndicator("idle", "投屏已被另一台设备接管");
      phoneStatusBox.style.display = "block";
      phoneStatusTitle.textContent = "投屏已被另一台设备接管";
      phoneStatusDesc.textContent =
        "点击「接管当前投屏」可切回当前屏幕，或点击左侧「更换房间」创建新房间。";
      btnStartCast.style.display = "none";
      btnTakeover.style.display = "inline-block";
      showToast("当前投屏已被另一台设备接管", "warn");
      return;
    }

    if (action === "regenerate_room") {
      const detail = reason ? `${code}: ${reason}` : String(code);
      void handleUnrecoverableRoomError(`信令房间发生不可恢复错误 (${detail})`);
      return;
    }

    if (action === "probe_room_health") {
      setConnectionIndicator("connecting", "信令重连中…");
      void probeAndRecoverRoomIfUnrecoverable(currentRoomId);
      return;
    }

    if (isInActiveCast()) {
      // Public signaling dropped while WebRTC data plane is still alive (e.g. LAN direct):
      // keep casting uninterrupted while SignalingClient reconnects in background.
      refreshActiveCastIndicator();
    } else {
      setConnectionIndicator("connecting", "信令重连中…");
    }
  },
  onMessage: (msg) => void handleSignalingMessage(msg),
});

const webrtc = new WebRtcManager(api, signaling, {
  onVideoPacket: (slotIdx, data, ptsUs, gap) => {
    slots[slotIdx]?.feedH264(data, ptsUs, gap);
  },
  onControlMessage: (msg) => handleControlMessage(msg),
  onConnectionStateChange: (state) => {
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
    updatePhoneStatusCard();
    showToast(reason, "error");
  },
  canRenegotiateViaSignaling: () => signaling.isConnected() && phoneOnline,
  onChannelsReady: () => {
    enterCastView();
    refreshActiveCastIndicator();
    webrtc.sendControl({ type: CTRL_CMD.REQUEST_ALL_APPS });
    // Auto-open phone launcher on slot 0
    if (!slots.some((s) => s.isPlaying)) {
      slots[0].startApp(LAUNCHER_PKG, "手机主屏");
    }
    showToast("音视频与反控通道已就绪", "success");
  },
  onDiagnostics: (diag) => updateDiagnosticsUI(diag),
  getActiveSlotCount: () =>
    Math.max(1, slots.filter((s) => s.isPlaying).length),
  consumeRecentDrops: () =>
    slots.reduce((acc, s) => acc + s.consumeDroppedCount(), 0),
});

const mediaKeyCtrl = new SteeringWheelMediaController(() =>
  slots.map((s) => ({
    displayName: s.displayName,
    packageName: s.packageName,
    isPlaying: s.isPlaying,
    isFocused: s.isFocused,
    sendHardKey: (kc) => s.sendHardKey(kc),
    sendSwipe: (dir) => s.sendSwipe(dir),
    sendPageScroll: (dir) => s.sendPageScroll(dir),
  })),
);

function initDisplaySlots(): void {
  slotsWrapper.innerHTML = "";
  slots = DISPLAY_NAMES.map(
    (name, idx) =>
      new DisplaySlot(idx, name, {
        sendControl: (m) => webrtc.sendControl(m),
        onFocusChanged: (target) => {
          slots.forEach((s) => s.setFocused(s === target));
        },
        onSlotStateChanged: () => {
          relayoutSlots();
          renderSidebarPinned();
          const activeNames = slots
            .filter((s) => s.isPlaying)
            .map((s) => s.appLabel || s.packageName);
          if (activeNames.length > 0) {
            mediaKeyCtrl.activate(activeNames);
          } else {
            mediaKeyCtrl.release();
          }
        },
        onNeedKeyFrame: () => webrtc.requestKeyFrame(),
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
          // Relayout FIRST so target slot has its exact final CSS width/height before requesting Android resize
          relayoutSlots();
          target.notifyFullscreenSize();
        },
        onToast: (msg, kind) => showToast(msg, kind),
      }),
  );
  slots.forEach((s) => slotsWrapper.appendChild(s.rootEl));
}

function relayoutSlots(): void {
  for (const s of slots) {
    if (!s.isPlaying) {
      s.rootEl.style.display = "none";
    }
  }

  const active = slots.filter((s) => s.isPlaying);
  if (active.length === 0) return;

  if (!active.some((s) => s.isFocused)) {
    slots.forEach((s) => s.setFocused(s === active[0]));
  }

  const wrapperW = slotsWrapper.clientWidth;
  const wrapperH = slotsWrapper.clientHeight;
  if (wrapperW <= 0 || wrapperH <= 0) return;

  const layouts = computeSlotLayouts({
    wrapperWidth: wrapperW,
    wrapperHeight: wrapperH,
    slots: active.map((s) => ({
      id: s.displayName,
      space: s.space,
      isFullscreen: s.isFullscreen,
      videoWidth: s.videoWidth,
      videoHeight: s.videoHeight,
      preferFillContainer: s.preferFillContainer,
    })),
  });

  for (let i = 0; i < active.length; i++) {
    active[i].applyLayout(layouts[i]);
  }
}

function openAppInBestSlot(pkg: string, label?: string): void {
  if (castView.style.display === "none") {
    showToast("请先连接手机并开始投屏", "warn");
    return;
  }
  recordRecentApp(pkg);

  // If another slot is fullscreen, exit fullscreen so the requested app/main screen is visible
  const otherFull = slots.find(
    (s) => s.isPlaying && s.isFullscreen && s.packageName !== pkg,
  );
  if (otherFull) {
    otherFull.setFullscreen(false, false);
    relayoutSlots();
    otherFull.notifyFullscreenSize();
  }

  const existing = slots.find((s) => s.isPlaying && s.packageName === pkg);
  if (existing) {
    slots.forEach((s) => s.setFocused(s === existing));
    showToast(`${label ?? pkg} 已在槽位 ${existing.index + 1} 运行`, "info");
    return;
  }
  const free = slots.find((s) => !s.isPlaying) ?? slots[slots.length - 1];
  free.startApp(pkg, label);
}

function updateAudioRouteUI(): void {
  btnAudioRoute.textContent =
    audioRouteTarget === "web" ? "🔊 输出: 车机网页" : "📱 输出: 手机/蓝牙";
  btnMuteAudio.style.display =
    castView.style.display !== "none" && audioRouteTarget === "web"
      ? "inline-block"
      : "none";
}

function enterCastView(): void {
  pairingView.style.display = "none";
  castView.style.display = "flex";
  audioRouteTarget = "web";
  btnAudioRoute.style.display = "inline-block";
  updateAudioRouteUI();
  btnStopCast.style.display = "inline-block";
  relayoutSlots();
  renderSidebarPinned();
}

function exitCastView(): void {
  slots.forEach((s) => s.closeSlot(false));
  allApps = [];
  requestedIcons.clear();
  $<HTMLElement>("apps-modal").style.display = "none";
  mediaKeyCtrl.release();
  webrtc.close();
  castView.style.display = "none";
  pairingView.style.display = "flex";
  btnAudioRoute.style.display = "none";
  btnMuteAudio.style.display = "none";
  btnMuteAudio.textContent = "静音";
  btnStopCast.style.display = "none";
  transportBadge.style.display = "none";
  metricsBadge.style.display = "none";
  renderSidebarPinned();
}

async function handleSignalingMessage(msg: SignalingMessage): Promise<void> {
  switch (msg.type) {
    case "roomJoined": {
      autoRegenerateCount = 0;
      const hasPhone = msg.peers.some((p) => p.role === "phone");
      phoneOnline = hasPhone;
      btnTakeover.style.display = "none";
      btnStartCast.style.display = "inline-block";
      if (isInActiveCast()) {
        refreshActiveCastIndicator();
        if (hasPhone) {
          webrtc.onSignalingAvailable();
        }
      } else {
        updatePhoneStatusCard();
        if (hasPhone) {
          signaling.send({
            type: "cmd",
            cmdType: "activationProbe",
            payload: { action: "query" },
          });
        }
      }
      break;
    }
    case "peerJoined": {
      if (msg.role === "phone") {
        phoneOnline = true;
        if (isInActiveCast()) {
          refreshActiveCastIndicator();
          webrtc.onSignalingAvailable();
        } else {
          showToast(`手机 ${msg.name} 已进入房间`, "success");
          updatePhoneStatusCard();
          signaling.send({
            type: "cmd",
            cmdType: "activationProbe",
            payload: { action: "query" },
          });
        }
      }
      break;
    }
    case "peerLeft": {
      if (msg.role === "phone") {
        phoneOnline = false;
        if (
          shouldIgnoreSignalingPeerLeft({
            inCastView: castView.style.display !== "none",
            dataPlaneSessionActive: webrtc.isSessionActive(),
          })
        ) {
          // Do NOT tear down active LAN/P2P WebRTC casting on public signaling churn
          refreshActiveCastIndicator();
          break;
        }
        showToast("手机端已离线", "warn");
        exitCastView();
        updatePhoneStatusCard();
      }
      break;
    }
    case "signal": {
      await webrtc.handleSignal(msg);
      break;
    }
    case "cmd": {
      if (msg.cmdType === "activationStatus" && msg.payload) {
        phoneActivation = msg.payload as unknown as ActivationStatusPayload;
        if (!isInActiveCast()) {
          updatePhoneStatusCard();
        }
      } else if (msg.cmdType === "stopCasting") {
        exitCastView();
        updatePhoneStatusCard();
        showToast("手机端已停止投屏", "info");
      }
      break;
    }
    case "error": {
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

function handleControlMessage(msg: ControlMessage): void {
  switch (msg.type) {
    case CTRL_CMD.RESPONSE_ALL_APPS: {
      allApps = msg.listapp ?? [];
      renderAppsGrid();
      renderSidebarPinned();
      break;
    }
    case CTRL_CMD.RESPONSE_APP_ICON: {
      if (msg.packageName && msg.icon) {
        const pkg = msg.packageName;
        const iconData = msg.icon;
        void iconCache.set(pkg, iconData).then(() => {
          // Patch matching icon slots in-place so scrolling never jumps while icons stream in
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
    case CTRL_CMD.AUDIO_ROUTE: {
      audioRouteTarget = msg.target === "phone" ? "phone" : "web";
      updateAudioRouteUI();
      showToast(
        audioRouteTarget === "web"
          ? "音频输出已切换至：车机/网页"
          : "音频输出已切换至：手机扬声器 / 蓝牙",
        "info",
      );
      break;
    }
    case CTRL_CMD.DISPLAY_CHANGE: {
      const slot = slots.find((s) => s.displayName === msg.displayName);
      if (slot) {
        slots.forEach((s) => {
          if (s === slot) {
            s.setFullscreen(msg.needLandscape, false);
            s.rootEl.style.display = "flex";
          } else if (s.isPlaying) {
            s.setFullscreen(false, false);
            s.rootEl.style.display = msg.needLandscape ? "none" : "flex";
          }
        });
        relayoutSlots();
        slot.notifyFullscreenSize();
      }
      break;
    }
    case CTRL_CMD.STOP_CASTING: {
      exitCastView();
      updatePhoneStatusCard();
      showToast("手机端已停止投屏", "info");
      break;
    }
  }
}

function updatePhoneStatusCard(): void {
  if (!phoneOnline) {
    phoneStatusBox.style.display = "none";
    setConnectionIndicator(
      signaling.isConnected() ? "connecting" : "idle",
      signaling.isConnected()
        ? `等待手机扫码或加入房间 (${currentRoomId})`
        : "等待手机配对",
    );
    return;
  }

  phoneStatusBox.style.display = "block";
  btnStartCast.style.display = "inline-block";
  const act = phoneActivation;
  const model = act?.model ? `${act.brand ?? ""} ${act.model}`.trim() : "Android 手机";
  phoneStatusTitle.textContent = `${model} 已就绪`;

  const updateHint =
    act?.appVersionCode &&
    cachedApkInfo?.available &&
    cachedApkInfo.versionCode &&
    cachedApkInfo.versionCode > act.appVersionCode
      ? ` · 手机端 v${act.appVersionName ?? "?"} 可升级至 v${cachedApkInfo.versionName ?? "最新版"}`
      : "";

  if (!act || act.activeStatus === 3) {
    const modeLabel =
      act?.method === "wireless_adb"
        ? "内置无线调试已激活"
        : act?.method === "adb_tcpip"
          ? "ADB 5555 已激活"
          : "已连接";
    phoneStatusDesc.textContent = `${modeLabel} · 支持公网穿透与最多 3 路独立虚拟屏${updateHint}`;
    btnStartCast.disabled = false;
  } else {
    phoneStatusDesc.textContent =
      `手机尚未激活权限（请在手机 App 内点击「无线调试配对」纯本地激活，或使用 WebUSB / ADB 5555，详见左侧「手册」）。${updateHint}`;
    btnStartCast.disabled = false; // Allow click so phone can prompt/fallback
  }
  setConnectionIndicator("online", `${model} 在线`);
}

function updateDiagnosticsUI(diag: TransportDiagnostics): void {
  transportBadge.style.display = "inline-block";
  metricsBadge.style.display = "inline-block";

  const pathLabel =
    diag.transportPath === "host"
      ? "LAN 直连"
      : diag.transportPath === "relay"
        ? "公网 TURN 中继"
        : diag.transportPath === "srflx" || diag.transportPath === "prflx"
          ? "公网 STUN P2P"
          : "协商中";

  transportBadge.textContent = pathLabel;
  transportBadge.className = `badge badge-transport ${diag.transportPath}`;
  metricsBadge.textContent = `${diag.rttMs}ms · ${(
    diag.targetBitrateBps / 1_000_000
  ).toFixed(1)}Mbps · ${diag.maxFps}fps`;

  $<HTMLElement>("diag-turn-provider").textContent = diag.turnProvider;
  $<HTMLElement>("diag-ice-path").textContent = `${pathLabel} (${diag.transportPath})`;
  $<HTMLElement>("diag-ice-addrs").textContent = `${diag.localAddr} ⇄ ${diag.remoteAddr}`;
  $<HTMLElement>("diag-local-hosts").textContent = diag.localHostSummary;
  $<HTMLElement>("diag-rtt").textContent = `${diag.rttMs} ms`;
  $<HTMLElement>("diag-bitrate").textContent = `${(
    diag.targetBitrateBps / 1_000_000
  ).toFixed(2)} Mbps @ ${diag.maxFps} fps`;
  $<HTMLElement>("diag-audio").textContent = `包 ${diag.audioPackets} / 丢包 ${
    diag.audioLost
  } / 抖动 ${diag.audioJitterMs ?? "-"} ms`;
  refreshActiveCastIndicator();
}

function stopPairingPoll(): void {
  if (pairingPollTimer !== null) {
    clearInterval(pairingPollTimer);
    pairingPollTimer = null;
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
}

function startPairingPoll(
  grant: CachedPairingGrant,
  seq: number,
  fromCache: boolean,
): void {
  stopPairingPoll();
  let firstPoll = true;

  pairingPollTimer = window.setInterval(async () => {
    if (seq !== pairingFlowSeq) {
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
        if (isInitialCachedPoll && currentRoomId === grant.roomId) {
          void ensurePairingForRoom(grant.roomId, { forceNewCode: true });
        } else {
          pairCodeEl.textContent = "已过期";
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
  pairCodeEl.textContent = cached.code;
  pairingNeedsOnlineRetry = false;
  await renderPairingQr(cached.roomId, cached.code);
  if (seq !== pairingFlowSeq) return;
  startPairingPoll(cached, seq, fromCache);
}

/**
 * Generates or reuses a 6-digit pairing code & QR code bound to an EXISTING roomId
 * without changing or regenerating the room itself.
 */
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
  qrBox.innerHTML = `<div class="qr-loading">正在生成公网配对码…</div>`;
  try {
    const grant = await api.startPairing(clean);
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
      passcodeRow.style.display = "block";
      pairCodeEl.textContent = "需口令";
      qrBox.innerHTML = `<div class="qr-loading">请输入访问口令后重试</div>`;
      signaling.disconnect();
      setConnectionIndicator("error", "访问口令错误或缺失");
      showToast("访问口令错误或缺失，请输入口令后点击「刷新配对码」或「进入房间」", "error");
      return;
    }

    // Transient network / server failure: preserve the existing roomId and render a room-only QR fallback
    pairingNeedsOnlineRetry = true;
    pairCodeEl.textContent = "------";
    try {
      await renderPairingQr(clean);
    } catch {
      qrBox.innerHTML = `<div class="qr-loading">无法连接信令服务</div>`;
    }
    if (options.showErrorToast !== false) {
      showToast(`获取配对码失败，已保留原房间 ${clean}：${String(err)}`, "warn");
    }
  }
}

/**
 * Creates a brand new random roomId on the server and connects to it.
 * Only called on first open (no valid persisted room), unrecoverable room error,
 * or explicit user click on "更换房间".
 */
async function createAndConnectNewRoom(options: {
  reason: "initial" | "unrecoverable" | "manual";
  notifyMessage?: string;
}): Promise<boolean> {
  const seq = ++pairingFlowSeq;
  pairingRequestInFlight = false;
  stopPairingPoll();
  pairingNeedsOnlineRetry = false;
  pairingRequestInFlight = true;
  qrBox.innerHTML = `<div class="qr-loading">正在生成新房间与配对码…</div>`;
  pairCodeEl.textContent = "------";

  try {
    const grant = await api.startPairing();
    if (seq !== pairingFlowSeq) return false;
    pairingRequestInFlight = false;
    if (options.reason !== "initial") {
      syncUrlRoomParam(null);
    }
    connectToRoom(grant.roomId, false);
    await applyPairingGrant(grant, seq, false);
    if (options.notifyMessage) {
      showToast(options.notifyMessage, options.reason === "unrecoverable" ? "warn" : "info");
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
      passcodeRow.style.display = "block";
      pairCodeEl.textContent = "需口令";
      qrBox.innerHTML = `<div class="qr-loading">请输入访问口令后点击「刷新配对码」</div>`;
      setConnectionIndicator("error", "访问口令错误或缺失");
      showToast("访问口令错误或缺失，请输入口令后重试", "error");
    } else {
      pairingNeedsOnlineRetry = true;
      qrBox.innerHTML = `<div class="qr-loading">无法连接信令服务</div>`;
      showToast(`生成新房间失败：${String(err)}`, "error");
    }
    return false;
  }
}

async function handleUnrecoverableRoomError(reason: string): Promise<void> {
  if (isInActiveCast() || regeneratingRoom) return;
  if (autoRegenerateCount >= MAX_AUTO_ROOM_REGENERATIONS) {
    setConnectionIndicator("error", "信令房间连接异常，请点击「更换房间」重试");
    showToast(`${reason}，自动重建次数已达上限，请手动点击「更换房间」`, "error");
    return;
  }

  regeneratingRoom = true;
  autoRegenerateCount++;
  try {
    signaling.disconnect();
    clearStoredRoomState();
    currentRoomId = "";
    phoneOnline = false;
    phoneActivation = null;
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
        serviceHealthy = health.ok === true && health.service === "niocast-edge";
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
      passcodeRow.style.display = "block";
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
  manualRoomInput.value = clean;
  if (switchedRoom) {
    phoneOnline = false;
    phoneActivation = null;
    btnTakeover.style.display = "none";
    updatePhoneStatusCard();
  }
  signaling.connect(clean, getDeviceLabel(), api.getPasscode(), takeover);
  webrtc.prefetchIceServers(clean);
  return true;
}

function createDockAppButton(app: AppInfo, isPinned: boolean): HTMLButtonElement {
  const isRunning = slots.some((s) => s.isPlaying && s.packageName === app.packageName);
  const btn = document.createElement("button");
  btn.className = `sb-btn${isRunning ? " active" : ""}`;
  btn.title = isPinned
    ? `${app.name}（已固定 · 右键取消固定）`
    : `${app.name}（最近使用 · 右键固定到 Dock）`;

  const shortName = app.name.slice(0, 3);
  const pinDotHtml = isPinned ? `<span class="sb-pin-dot" aria-hidden="true"></span>` : "";
  btn.innerHTML = `${pinDotHtml}<span>${shortName}</span>`;

  void iconCache.get(app.packageName).then((icon) => {
    if (icon) {
      btn.innerHTML = `${pinDotHtml}<img src="${icon}" alt="${app.name}" /><span>${shortName}</span>`;
    } else if (app.icon) {
      void iconCache.set(app.packageName, app.icon);
      btn.innerHTML = `${pinDotHtml}<img src="${app.icon}" alt="${app.name}" /><span>${shortName}</span>`;
    } else if (castView.style.display !== "none" && !requestedIcons.has(app.packageName)) {
      requestedIcons.add(app.packageName);
      webrtc.sendControl({
        type: CTRL_CMD.GET_APP_ICON,
        packageName: app.packageName,
      });
    }
  });

  btn.addEventListener("click", () => openAppInBestSlot(app.packageName, app.name));
  btn.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    togglePinApp(app.packageName, app.name);
  });
  return btn;
}

function renderSidebarPinned(): void {
  sidebarPinned.innerHTML = "";

  const isCasting = castView.style.display !== "none";
  const launcherRunning =
    isCasting && slots.some((s) => s.isPlaying && s.packageName === LAUNCHER_PKG);
  btnHomeView.classList.toggle("active", launcherRunning);

  // Clear all app icons from the left dock when screen cast is disconnected / inactive
  if (!isCasting) {
    return;
  }

  const appByPkg = new Map(allApps.map((a) => [a.packageName, a]));
  const pinnedSet = new Set(pinnedPackages);

  // 1. Pinned apps (preserving user's pin order)
  for (const pkg of pinnedPackages) {
    const app = appByPkg.get(pkg);
    if (!app) continue;
    sidebarPinned.appendChild(createDockAppButton(app, true));
  }

  // 2. Dynamic recently used apps (excluding already-pinned apps)
  const recentApps: AppInfo[] = [];
  for (const pkg of recentPackages) {
    if (pinnedSet.has(pkg)) continue;
    const app = appByPkg.get(pkg);
    if (app) recentApps.push(app);
    if (recentApps.length >= MAX_RECENT_APPS) break;
  }

  if (recentApps.length > 0) {
    const divider = document.createElement("div");
    divider.className = "sidebar-divider";
    divider.textContent = "最近";
    sidebarPinned.appendChild(divider);

    for (const app of recentApps) {
      sidebarPinned.appendChild(createDockAppButton(app, false));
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

function scrollToAlphaLetter(letter: string, showBubble: boolean): void {
  if (showBubble) {
    appsAlphaBubble.textContent = letter;
    appsAlphaBubble.style.display = "flex";
    if (alphaBubbleTimer !== null) clearTimeout(alphaBubbleTimer);
    alphaBubbleTimer = window.setTimeout(() => {
      appsAlphaBubble.style.display = "none";
      alphaBubbleTimer = null;
    }, 500);
  }

  // Jump directly to requested section, or nearest available letter if empty
  let targetLetter = letter;
  if (!currentAvailableLetters.includes(targetLetter) && currentAvailableLetters.length > 0) {
    const reqIdx = ALPHA_INDEX_LETTERS.indexOf(
      letter as (typeof ALPHA_INDEX_LETTERS)[number],
    );
    let best = currentAvailableLetters[0];
    let bestDist = Infinity;
    for (const avail of currentAvailableLetters) {
      const dist = Math.abs(
        ALPHA_INDEX_LETTERS.indexOf(avail as (typeof ALPHA_INDEX_LETTERS)[number]) - reqIdx,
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
  currentAvailableLetters = ALPHA_INDEX_LETTERS.filter((l) => availableLetters.has(l));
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
      scrollToAlphaLetter(letter, true);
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
  const filtered = allApps.filter(
    (a) =>
      !kw ||
      a.name.toLowerCase().includes(kw) ||
      a.packageName.toLowerCase().includes(kw),
  );

  appsGrid.innerHTML = "";
  if (filtered.length === 0) {
    renderAlphaIndex(new Set());
    appsGrid.innerHTML = `<div style="text-align:center;color:var(--text-muted);padding:32px;">${
      allApps.length === 0 ? "连接手机后将自动同步应用列表" : "没有匹配的应用"
    }</div>`;
    return;
  }

  const groups = groupAppsAlphabetically(filtered);
  renderAlphaIndex(new Set(groups.map((g) => g.letter)));

  for (const group of groups) {
    const section = document.createElement("div");
    section.className = "app-section";
    section.dataset.letter = group.letter;

    const header = document.createElement("div");
    header.className = "app-section-header";
    header.textContent = group.letter;
    section.appendChild(header);

    const grid = document.createElement("div");
    grid.className = "apps-section-grid";

    for (const app of group.apps) {
      const isPinned = pinnedSet.has(app.packageName);
      const tile = document.createElement("div");
      tile.className = `app-tile${isPinned ? " pinned" : ""}`;
      tile.setAttribute("role", "button");
      tile.tabIndex = 0;
      tile.innerHTML = `
        <button class="app-pin-btn${isPinned ? " pinned" : ""}" type="button" title="${
          isPinned ? "取消固定到 Dock" : "固定到左侧 Dock"
        }">📌</button>
        <div class="app-tile-icon" data-app-icon="${app.packageName}">${app.name.slice(0, 1).toUpperCase()}</div>
        <div class="app-tile-name">${app.name}</div>
      `;

      const pinBtn = tile.querySelector<HTMLButtonElement>(".app-pin-btn")!;
      pinBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        togglePinApp(app.packageName, app.name);
      });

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
            type: CTRL_CMD.GET_APP_ICON,
            packageName: app.packageName,
          });
        }
      });
      tile.addEventListener("click", () => {
        $<HTMLElement>("apps-modal").style.display = "none";
        openAppInBestSlot(app.packageName, app.name);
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
  const heroMeta = $<HTMLElement>("hero-apk-meta");
  const versionBadge = $<HTMLElement>("apk-version-badge");
  const statusDesc = $<HTMLElement>("apk-status-desc");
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
      downloadUrl: "/download/niocast-latest.apk",
    };
  }

  const info = cachedApkInfo;
  const targetPath = info.downloadUrl || "/download/niocast-latest.apk";
  const fullDownloadUrl = new URL(targetPath, location.origin).toString();
  directLink.href = targetPath;

  if (info.available) {
    const verLabel = `v${info.versionName ?? "1.0.0"}`;
    const sizeLabel = info.size ? formatBytes(info.size) : "";
    heroMeta.textContent = `${verLabel}${sizeLabel ? ` · ${sizeLabel}` : ""} · Cloudflare 高速直链`;
    versionBadge.textContent = `${verLabel} (Build ${info.versionCode ?? 1})`;
    statusDesc.textContent =
      "由 Cloudflare 边缘网络直链托管，手机浏览器或电脑均可直接下载安装（支持 Android 8.0+）。";
    fileNameEl.textContent = info.fileName ?? "niocast-latest.apk";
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
    directLink.setAttribute("download", info.fileName ?? "niocast-latest.apk");
    directLink.classList.remove("disabled");
    directLink.textContent = `立即下载 ${verLabel} (${sizeLabel || "APK"})`;
  } else {
    heroMeta.textContent = "等待首次构建发布 · 点击查看详情";
    versionBadge.textContent = "暂未发布";
    statusDesc.textContent =
      "当前 Cloudflare KV 尚未上传 APK，请触发 GitHub Actions 的 Android Release 工作流完成首次构建发布。";
    fileNameEl.textContent = "niocast-latest.apk";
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

  if (phoneOnline && !isInActiveCast()) {
    updatePhoneStatusCard();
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
}

function openManualModal(tabKey = "quickstart"): void {
  switchManualTab(tabKey);
  $<HTMLElement>("manual-modal").style.display = "flex";
}

function bindUI(): void {
  btnHomeView.addEventListener("click", () => {
    openAppInBestSlot(LAUNCHER_PKG, "手机主屏");
  });

  $<HTMLButtonElement>("btn-all-apps").addEventListener("click", () => {
    renderAppsGrid();
    $<HTMLElement>("apps-modal").style.display = "flex";
    appsSearchInput.focus();
  });

  $<HTMLButtonElement>("btn-screen-toggle").addEventListener("click", () => {
    phoneScreenOn = !phoneScreenOn;
    const sent = webrtc.sendControl({
      type: CTRL_CMD.SCREEN_SWITCH,
      screenOn: phoneScreenOn,
    });
    if (sent) {
      showToast(phoneScreenOn ? "已请求恢复手机亮屏" : "已请求手机熄屏投屏", "info");
    } else {
      showToast("请先开始投屏", "warn");
    }
  });

  $<HTMLButtonElement>("btn-diagnostics").addEventListener("click", () => {
    $<HTMLElement>("diag-modal").style.display = "flex";
  });

  $<HTMLButtonElement>("btn-webusb").addEventListener("click", () => {
    $<HTMLElement>("webusb-modal").style.display = "flex";
  });

  $<HTMLButtonElement>("btn-download-app").addEventListener("click", () => {
    openDownloadModal();
  });

  $<HTMLButtonElement>("btn-hero-download").addEventListener("click", () => {
    openDownloadModal();
  });

  $<HTMLButtonElement>("btn-manual").addEventListener("click", () => {
    openManualModal("quickstart");
  });

  $<HTMLButtonElement>("btn-hero-manual").addEventListener("click", () => {
    openManualModal("wireless");
  });

  $<HTMLButtonElement>("btn-download-to-manual").addEventListener("click", () => {
    $<HTMLElement>("download-modal").style.display = "none";
    openManualModal("wireless");
  });

  $<HTMLButtonElement>("btn-webusb-to-manual").addEventListener("click", () => {
    $<HTMLElement>("webusb-modal").style.display = "none";
    openManualModal("wireless");
  });

  $<HTMLButtonElement>("btn-manual-open-download").addEventListener("click", () => {
    $<HTMLElement>("manual-modal").style.display = "none";
    openDownloadModal();
  });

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

  $<HTMLButtonElement>("btn-theme").addEventListener("click", () =>
    themeCtrl.toggle(),
  );

  $<HTMLButtonElement>("btn-refresh-pair").addEventListener("click", () => {
    if (passcodeRow.style.display !== "none") {
      api.setPasscode(passcodeInput.value);
      webrtc.invalidateIceCache();
    }
    if (currentRoomId && isValidRoomId(currentRoomId)) {
      if (!signaling.isActive()) {
        connectToRoom(currentRoomId, false);
      }
      void ensurePairingForRoom(currentRoomId, { forceNewCode: true });
    } else {
      autoRegenerateCount = 0;
      void createAndConnectNewRoom({ reason: "initial" });
    }
  });

  $<HTMLButtonElement>("btn-new-room").addEventListener("click", () => {
    if (passcodeRow.style.display !== "none") {
      api.setPasscode(passcodeInput.value);
      webrtc.invalidateIceCache();
    }
    autoRegenerateCount = 0;
    clearCachedPairingGrant();
    void createAndConnectNewRoom({
      reason: "manual",
      notifyMessage: "已更换为新房间，请用手机重新扫码或输入新配对码",
    });
  });

  $<HTMLButtonElement>("btn-join-room").addEventListener("click", () => {
    api.setPasscode(passcodeInput.value);
    webrtc.invalidateIceCache();
    const clean = manualRoomInput.value.trim();
    if (!connectToRoom(clean, false)) return;
    autoRegenerateCount = 0;
    syncUrlRoomParam(clean);
    void ensurePairingForRoom(clean, { forceNewCode: false });
  });

  btnStartCast.addEventListener("click", async () => {
    if (!signaling.isConnected()) {
      showToast("信令尚未连接", "warn");
      return;
    }
    if (currentRoomId) {
      webrtc.prefetchIceServers(currentRoomId);
    }
    // Must request getUserMedia inside direct click gesture so Chrome/Safari prompts
    // and exposes real LAN host IP candidates instead of *.local mDNS masks.
    // Bounded timeout ensures car browsers that ignore mic prompts never block casting.
    const unmask = await webrtc.unmaskLocalIpCandidates({
      force: false,
      timeoutMs: 2_500,
    });
    if (!unmask.ok) {
      showToast(
        `未获取局域网 IP 权限（${unmask.error ?? "已拒绝"}），将尝试公网 STUN/TURN 连接`,
        "warn",
      );
    }
    setConnectionIndicator("connecting", "正在请求手机发起 WebRTC Offer…");
    signaling.send({
      type: "cmd",
      cmdType: "startOffer",
      payload: {
        webWidth: Math.round(window.innerWidth),
        webHeight: Math.round(window.innerHeight),
      },
    });
  });

  btnTakeover.addEventListener("click", () => {
    connectToRoom(currentRoomId, true);
  });

  btnAudioRoute.addEventListener("click", () => {
    audioRouteTarget = audioRouteTarget === "web" ? "phone" : "web";
    updateAudioRouteUI();
    webrtc.sendControl({
      type: CTRL_CMD.AUDIO_ROUTE,
      target: audioRouteTarget,
    });
    showToast(
      audioRouteTarget === "web"
        ? "已切换音频至车机/网页播放"
        : "已释放音频采集，声音切回手机扬声器 / 蓝牙",
      "info",
    );
  });

  btnMuteAudio.addEventListener("click", () => {
    const nextMuted = !webrtc.isAudioMuted();
    webrtc.setAudioMuted(nextMuted);
    btnMuteAudio.textContent = nextMuted ? "🔇 已静音" : "静音";
  });

  btnStopCast.addEventListener("click", () => {
    // Notify phone over LAN/P2P DataChannel FIRST so stopping works even when public signaling is offline
    const sentOverDc = webrtc.sendControl({
      type: CTRL_CMD.STOP_CASTING,
      reason: "web_user_stop",
    });
    signaling.send({
      type: "cmd",
      cmdType: "stopCasting",
      payload: { reason: "web_user_stop" },
    });
    if (sentOverDc) {
      window.setTimeout(() => {
        exitCastView();
        updatePhoneStatusCard();
      }, 80);
    } else {
      exitCastView();
      updatePhoneStatusCard();
    }
  });

  qualitySelect.addEventListener("change", () => {
    webrtc.setQualityPreset(qualitySelect.value as QualityPreset);
  });

  appsSearchInput.addEventListener("input", () => renderAppsGrid());

  $<HTMLButtonElement>("btn-unmask-lan").addEventListener("click", async () => {
    const res = await webrtc.unmaskLocalIpCandidates({
      force: true,
      timeoutMs: 8_000,
    });
    if (res.ok) {
      showToast("已解除 mDNS 隐藏，正在重建连接以切换 LAN 直连…", "success");
      webrtc.close();
      signaling.send({
        type: "cmd",
        cmdType: "startOffer",
        payload: { iceRestart: false },
      });
    } else {
      showToast(`无法获取麦克风权限：${res.error ?? "请检查浏览器地址栏权限设置"}`, "error");
    }
  });

  $<HTMLButtonElement>("btn-force-idr").addEventListener("click", () => {
    webrtc.requestKeyFrame();
    showToast("已请求手机发送关键帧", "info");
  });

  $<HTMLButtonElement>("btn-ice-restart").addEventListener("click", () => {
    signaling.send({
      type: "cmd",
      cmdType: "startOffer",
      payload: { iceRestart: true },
    });
    showToast("已触发公网 ICE Restart 重新协商", "info");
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
      if (targetId) $<HTMLElement>(targetId).style.display = "none";
    });
  });

  document.querySelectorAll<HTMLElement>(".modal-overlay").forEach((overlay) => {
    overlay.addEventListener("click", (e) => {
      if (e.target === overlay) overlay.style.display = "none";
    });
  });

  window.addEventListener("resize", () => relayoutSlots());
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
  window.addEventListener("pagehide", () => {
    stopPairingPoll();
    signaling.disconnect();
  });
}

function registerAppShellServiceWorker(): void {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    return;
  }
  if (location.protocol !== "https:" && location.hostname !== "localhost" && location.hostname !== "127.0.0.1") {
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
      passcodeRow.style.display = "block";
    }
    if (!health.turnConfigured) {
      showToast(
        "提示：当前尚未配置 Cloudflare TURN 密钥，仅支持局域网/STUN，公网车机热点隔离场景请配置 TURN_KEY_ID",
        "warn",
      );
    }
  } catch {
    // dev server offline or transient cross-border timeout
  }
}

async function bootstrap(): Promise<void> {
  initDisplaySlots();
  bindUI();
  initAlphaIndexInteraction();
  initViewportLayout(() => relayoutSlots());
  setupCarFullscreenBanner();
  renderSidebarPinned();
  registerAppShellServiceWorker();

  passcodeInput.value = api.getPasscode();

  // Parallel startup: NEVER block signaling WebSocket or pairing on /api/health
  // or /api/app/latest, saving 1–2 cross-border RTTs on every page load.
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

  // Defer non-critical APK release metadata fetch so critical-path signaling &
  // ICE prefetch get full connection priority on slow car networks.
  window.setTimeout(() => {
    if (!cachedApkInfo) {
      void refreshApkDownloadUI();
    }
  }, 1_500);
}

void bootstrap();
