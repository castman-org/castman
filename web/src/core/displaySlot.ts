import {
  HOME_SCREEN_TARGET,
  NC_CMD,
  type ControlMessage,
  type StageId,
} from "@niocast/shared";
import { DisplayInputController } from "./inputController.ts";
import { isCinemaApp } from "./mediaKey.ts";
import {
  computeAlignedRequestSize,
  computeVirtualDisplayDpi,
  type SlotLayoutResult,
} from "./slotLayout.ts";
import {
  SlotVideoDecoder,
  type PacingMode,
  type VideoDecoderMetrics,
} from "./videoDecoder.ts";

export interface DisplaySlotCallbacks {
  sendControl: (msg: ControlMessage) => boolean;
  onFocusChanged: (slot: DisplaySlot) => void;
  onSlotStateChanged: () => void;
  onNeedKeyFrame: (slot: DisplaySlot) => void;
  onFrameRendered?: () => void;
  onFullscreenToggle: (slot: DisplaySlot, wantFullscreen: boolean) => void;
  onPinToggle?: (slot: DisplaySlot, pinned: boolean) => void;
  onSpaceToggle?: (slot: DisplaySlot, wantSpace: 1 | 2) => boolean | void;
  onLandscapeToggle?: (slot: DisplaySlot, wantLandscape: boolean) => boolean | void;
  onLargeScreenToggle?: (slot: DisplaySlot, wantLargeScreen: boolean) => boolean | void;
  resolveDefaultLargeScreen?: (
    slot: DisplaySlot,
    next: { landscape: boolean; space: 1 | 2; isFullscreen: boolean },
  ) => boolean;
  onDragReorderStart?: (slot: DisplaySlot, ev: PointerEvent) => void;
  onBufferTargetChange?: (slot: DisplaySlot, bufferMs: number, mode: PacingMode) => void;
  onDecoderError?: (slot: DisplaySlot, err: string) => void;
  getTargetStreamConfig?: (slot: DisplaySlot) => {
    targetBitrateBps: number;
    maxFps: number;
  };
  onToast?: (message: string, kind?: "info" | "success" | "warn" | "error") => void;
}

const ICON_BACK = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>`;
const ICON_ROTATE = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="7" width="16" height="10" rx="2"/><path d="M9 3h6M12 3v4"/></svg>`;
const ICON_LARGE_SCREEN = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M9 5v14"/></svg>`;
const ICON_FULL_EXPAND = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>`;
const ICON_FULL_COLLAPSE = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 14h6v6M20 10h-6V4M14 10l7-7M10 14l-7 7"/></svg>`;
const ICON_PIN = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>`;
const ICON_RESTART = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/><path d="M21 3v5h-5"/></svg>`;
const ICON_CLOSE = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12"/></svg>`;

/**
 * Represents one of the 3 parallel Android virtual display stages (`stage-0`..`stage-2`).
 */
export class DisplaySlot {
  readonly index: number;
  readonly stageId: StageId;
  readonly rootEl: HTMLElement;
  readonly dragHandleEl: HTMLElement;
  readonly screenWrap: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  readonly toolbarEl: HTMLElement;
  readonly labelEl: HTMLElement;

  packageName = "";
  appLabel = "";
  isPlaying = false;
  isFocused = false;
  isPinned = false;
  isFullscreen = false;
  landscape = false;
  largeScreen = false;
  space: 1 | 2 = 1;
  hasLandscapeSibling = false;
  videoWidth = 0;
  videoHeight = 0;
  preferFillContainer = false;

  private readonly pinBtn: HTMLButtonElement;
  private readonly doubleBtn: HTMLButtonElement;
  private readonly rotateBtn: HTMLButtonElement;
  private readonly largeScreenBtn: HTMLButtonElement;
  private readonly fullBtn: HTMLButtonElement;
  private readonly decoder: SlotVideoDecoder;
  private readonly input: DisplayInputController;
  private readonly callbacks: DisplaySlotCallbacks;

  constructor(
    index: number,
    stageId: StageId,
    callbacks: DisplaySlotCallbacks,
  ) {
    this.index = index;
    this.stageId = stageId;
    this.callbacks = callbacks;

    this.rootEl = document.createElement("div");
    this.rootEl.className = "display-slot empty";
    this.rootEl.dataset.stage = stageId;

    this.dragHandleEl = document.createElement("div");
    this.dragHandleEl.className = "slot-drag-bar";
    this.dragHandleEl.title = "按住拖动交换屏幕位置";
    this.dragHandleEl.innerHTML = `<span class="slot-drag-grip"></span>`;
    this.dragHandleEl.addEventListener("pointerdown", (e) => {
      if (!this.isPlaying || this.isFullscreen) return;
      this.callbacks.onDragReorderStart?.(this, e);
    });

    this.screenWrap = document.createElement("div");
    this.screenWrap.className = "display-screen-wrap";

    this.canvas = document.createElement("canvas");
    this.canvas.className = "display-canvas";
    this.canvas.width = 576;
    this.canvas.height = 1280;
    this.screenWrap.appendChild(this.canvas);

    const toolbar = document.createElement("div");
    toolbar.className = "slot-toolbar";
    toolbar.innerHTML = `
      <span class="slot-label">空闲槽位</span>
      <div class="slot-actions">
        <button type="button" class="slot-btn" data-act="back" title="返回" aria-label="返回">${ICON_BACK}</button>
        <button type="button" class="slot-btn" data-act="double" title="切换 1x / 2x 竖屏 (支持 2x+1x+1x 或双 2x)" aria-label="切换 1x / 2x 宽度">1x</button>
        <button type="button" class="slot-btn" data-act="rotate" title="切换横屏 (支持双横屏上下排列)" aria-label="切换横屏 / 竖屏">${ICON_ROTATE}</button>
        <button type="button" class="slot-btn slot-btn-tablet" data-act="large-screen" title="切换大屏平板布局 (sw600dp)" aria-label="切换大屏平板布局" aria-pressed="false">${ICON_LARGE_SCREEN}</button>
        <button type="button" class="slot-btn slot-btn-pin" data-act="pin" title="固定此槽位，防止被新开应用顶掉" aria-label="固定此槽位" aria-pressed="false">${ICON_PIN}</button>
        <button type="button" class="slot-btn" data-act="full" title="全屏" aria-label="全屏">${ICON_FULL_EXPAND}</button>
        <button type="button" class="slot-btn" data-act="restart" title="重启应用" aria-label="重启应用">${ICON_RESTART}</button>
        <button type="button" class="slot-btn slot-btn-danger" data-act="close" title="关闭此屏" aria-label="关闭此屏">${ICON_CLOSE}</button>
      </div>
    `;
    this.toolbarEl = toolbar;
    this.labelEl = toolbar.querySelector(".slot-label")!;
    this.pinBtn = toolbar.querySelector<HTMLButtonElement>('[data-act="pin"]')!;
    this.doubleBtn = toolbar.querySelector<HTMLButtonElement>('[data-act="double"]')!;
    this.rotateBtn = toolbar.querySelector<HTMLButtonElement>('[data-act="rotate"]')!;
    this.largeScreenBtn = toolbar.querySelector<HTMLButtonElement>('[data-act="large-screen"]')!;
    this.fullBtn = toolbar.querySelector<HTMLButtonElement>('[data-act="full"]')!;

    toolbar.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".slot-btn");
      if (!btn) return;
      this.handleToolbarAction(btn.dataset.act ?? "");
    });

    this.rootEl.appendChild(this.dragHandleEl);
    this.rootEl.appendChild(this.screenWrap);
    this.rootEl.appendChild(toolbar);

    this.rootEl.addEventListener("click", () => {
      if (!this.isPlaying || this.isFocused) return;
      this.callbacks.onFocusChanged(this);
      this.decoder.notifyUserActivity();
    });

    this.decoder = new SlotVideoDecoder(this.canvas, {
      onFirstFrame: (w, h) => this.handleDecodedResolution(w, h),
      onFrameRendered: callbacks.onFrameRendered,
      onResolutionChange: (w, h) => this.handleDecodedResolution(w, h),
      onNeedKeyFrame: () => this.callbacks.onNeedKeyFrame(this),
      onError: (err) => {
        console.warn(`[DisplaySlot:${this.stageId}] decoder error:`, err);
        this.callbacks.onDecoderError?.(this, err);
      },
      onBufferTargetChange: (bufferMs, mode) =>
        this.callbacks.onBufferTargetChange?.(this, bufferMs, mode),
    });

    this.input = new DisplayInputController({
      stageId: this.stageId,
      canvas: this.canvas,
      screenWrap: this.screenWrap,
      getAppLabel: () => this.appLabel || this.packageName,
      isPlaying: () => this.isPlaying,
      isFullscreen: () => this.isFullscreen,
      isFocused: () => this.isFocused,
      onFocus: () => this.callbacks.onFocusChanged(this),
      onUserActivity: () => this.decoder.notifyUserActivity(),
      sendControl: (m) => this.callbacks.sendControl(m),
      onToast: (msg, kind) => this.callbacks.onToast?.(msg, kind),
    });
  }

  startApp(
    packageName: string,
    appLabel?: string,
    options?: {
      landscape?: boolean;
      space?: 1 | 2;
      largeScreen?: boolean;
    },
  ): void {
    this.packageName = packageName;
    this.appLabel =
      appLabel ?? (packageName === HOME_SCREEN_TARGET ? "手机主屏" : packageName);
    this.labelEl.textContent = this.appLabel;
    this.isPlaying = true;
    this.isFullscreen = false;
    this.landscape = Boolean(options?.landscape);
    this.space = this.landscape ? 1 : (options?.space ?? 1);
    this.largeScreen =
      packageName === HOME_SCREEN_TARGET ? false : Boolean(options?.largeScreen);
    this.videoWidth = 0;
    this.videoHeight = 0;
    this.preferFillContainer = false;
    this.syncActionButtonStates();
    this.rootEl.classList.remove("empty", "fullscreen");
    this.rootEl.classList.toggle("landscape-slot", this.landscape);
    this.decoder.setCinemaEligible(isCinemaApp(packageName));
    this.decoder.init();

    // Relayout slots FIRST so `screenWrap.getBoundingClientRect()` has the exact target
    // dimensions before requesting the Android VirtualDisplay resolution.
    this.callbacks.onSlotStateChanged();
    const { width, height } = this.computeRequestSize();
    this.videoWidth = width;
    this.videoHeight = height;
    this.callbacks.onSlotStateChanged();

    const streamCfg = this.callbacks.getTargetStreamConfig?.(this);
    this.callbacks.sendControl({
      cmd: NC_CMD.SURFACE_OPEN,
      stageId: this.stageId,
      packageName: this.packageName,
      width,
      height,
      dpi: this.computeVirtualDpi(width, height),
      landscape: this.landscape || width > height,
      largeScreen: this.largeScreen,
      targetBitrateBps: streamCfg?.targetBitrateBps,
      maxFps: streamCfg?.maxFps,
    });
    this.callbacks.onFocusChanged(this);
  }

  closeSlot(notifyPhone = true): void {
    if (!this.isPlaying) return;
    this.input.closeTextInputOverlay();
    if (notifyPhone) {
      this.callbacks.sendControl({
        cmd: NC_CMD.SURFACE_CLOSE,
        stageId: this.stageId,
      });
    }
    this.isPlaying = false;
    this.isFocused = false;
    this.isPinned = false;
    this.isFullscreen = false;
    this.landscape = false;
    this.largeScreen = false;
    this.space = 1;
    this.hasLandscapeSibling = false;
    this.videoWidth = 0;
    this.videoHeight = 0;
    this.preferFillContainer = false;
    this.packageName = "";
    this.appLabel = "";
    this.labelEl.textContent = "空闲槽位";
    this.syncActionButtonStates();
    this.decoder.setCinemaEligible(false);
    this.decoder.release();
    this.clearCanvas();
    this.rootEl.classList.add("empty");
    this.rootEl.classList.remove(
      "focused",
      "pinned",
      "fullscreen",
      "landscape-slot",
      "compact-toolbar",
      "ultra-compact-toolbar",
      "immersive-slot",
      "immersive-flush",
    );
    this.rootEl.style.display = "none";
    this.rootEl.style.width = "";
    this.rootEl.style.height = "";
    this.input.invalidateLayoutCache();
    this.callbacks.onSlotStateChanged();
  }

  feedH264(
    data: Uint8Array,
    ptsUs?: number,
    gap?: boolean,
    flags?: number,
  ): void {
    if (!this.isPlaying) return;
    this.decoder.feed(data, ptsUs, gap, flags);
  }

  setFocused(focused: boolean): void {
    this.isFocused = focused;
    this.rootEl.classList.toggle("focused", focused);
    this.setFocusPriority(focused);
  }

  setPinned(pinned: boolean): void {
    this.isPinned = pinned;
    this.rootEl.classList.toggle("pinned", pinned);
    this.syncActionButtonStates();
  }

  setLargeScreen(enabled: boolean, sendLayoutCmd = false): void {
    const next =
      this.packageName === HOME_SCREEN_TARGET ? false : Boolean(enabled);
    if (this.largeScreen === next && !sendLayoutCmd) return;
    this.largeScreen = next;
    this.syncActionButtonStates();
    if (sendLayoutCmd && this.isPlaying) {
      const { width, height } = this.computeRequestSize();
      const streamCfg = this.callbacks.getTargetStreamConfig?.(this);
      this.callbacks.sendControl({
        cmd: NC_CMD.SURFACE_LAYOUT,
        stageId: this.stageId,
        width,
        height,
        dpi: this.computeVirtualDpi(width, height),
        landscape: this.landscape || width > height,
        span: this.space,
        largeScreen: this.largeScreen,
        targetBitrateBps: streamCfg?.targetBitrateBps,
        maxFps: streamCfg?.maxFps,
      });
      this.decoder.init();
    }
  }

  setFocusPriority(focused: boolean): void {
    this.decoder.setFocused(focused);
  }

  setRttMs(rttMs: number): void {
    this.decoder.setRttMs(rttMs);
  }

  getDecoderMetrics(): VideoDecoderMetrics {
    return this.decoder.getMetrics();
  }

  setFullscreen(full: boolean, notifyPhone = true): void {
    this.isFullscreen = full;
    this.rootEl.classList.toggle("fullscreen", full);
    if (this.packageName !== HOME_SCREEN_TARGET) {
      if (full) {
        this.preferFillContainer = true;
      } else {
        this.preferFillContainer = false;
        this.videoWidth = 0;
        this.videoHeight = 0;
      }
    } else {
      this.preferFillContainer = false;
    }
    this.syncActionButtonStates();
    if (notifyPhone && this.isPlaying) {
      this.notifyFullscreenSize();
    }
  }

  notifyFullscreenSize(): void {
    if (!this.isPlaying) return;
    const { width, height } = this.computeRequestSize();
    if (this.packageName !== HOME_SCREEN_TARGET) {
      this.videoWidth = width;
      this.videoHeight = height;
      this.preferFillContainer = false;
      this.callbacks.onSlotStateChanged();
    }
    this.callbacks.sendControl({
      cmd: NC_CMD.SURFACE_FULLSCREEN,
      stageId: this.stageId,
      enabled: this.isFullscreen,
      width,
      height,
      largeScreen: this.largeScreen,
    });
    this.decoder.init();
  }

  applyChromeState(options: {
    showDragBar: boolean;
    showToolbar: boolean;
    immersive: boolean;
    flushSingleLandscape?: boolean;
  }): void {
    this.dragHandleEl.style.display = options.showDragBar ? "flex" : "none";
    this.toolbarEl.style.display = options.showToolbar ? "flex" : "none";
    this.rootEl.classList.toggle("immersive-slot", options.immersive);
    this.rootEl.classList.toggle(
      "immersive-flush",
      Boolean(options.immersive && options.flushSingleLandscape),
    );
  }

  setHasLandscapeSibling(has: boolean): void {
    if (this.hasLandscapeSibling !== has) {
      this.hasLandscapeSibling = has;
      this.syncActionButtonStates();
    }
  }

  openTextInput(): void {
    if (!this.isPlaying) return;
    this.callbacks.onFocusChanged(this);
    this.decoder.notifyUserActivity();
    this.input.openTextInputOverlay();
  }

  applyLayout(layout: SlotLayoutResult): void {
    if (!layout.visible) {
      this.rootEl.style.display = "none";
      this.input.invalidateLayoutCache();
      return;
    }
    this.rootEl.style.display = "flex";
    this.rootEl.style.width = `${layout.slotWidth}px`;
    this.rootEl.style.height = `${layout.slotHeight}px`;
    this.rootEl.classList.toggle("compact-toolbar", layout.slotWidth < 365);
    this.rootEl.classList.toggle("ultra-compact-toolbar", layout.slotWidth < 285);
    this.input.invalidateLayoutCache();
  }

  applyOrientationAndSpace(options: {
    landscape?: boolean;
    space?: 1 | 2;
    largeScreen?: boolean;
    sendOrientationCmd?: boolean;
    sendLayoutCmd?: boolean;
  }): void {
    if (!this.isPlaying) return;
    const nextLandscape = options.landscape ?? this.landscape;
    const nextSpace = nextLandscape ? 1 : (options.space ?? this.space);
    this.landscape = nextLandscape;
    this.space = nextSpace;
    const resolvedLargeScreen =
      typeof options.largeScreen === "boolean"
        ? options.largeScreen
        : this.callbacks.resolveDefaultLargeScreen
          ? this.callbacks.resolveDefaultLargeScreen(this, {
              landscape: nextLandscape,
              space: nextSpace,
              isFullscreen: this.isFullscreen,
            })
          : this.largeScreen;
    this.largeScreen =
      this.packageName === HOME_SCREEN_TARGET ? false : resolvedLargeScreen;
    this.videoWidth = 0;
    this.videoHeight = 0;
    this.preferFillContainer = false;
    this.rootEl.classList.toggle("landscape-slot", this.landscape);
    this.syncActionButtonStates();
    this.callbacks.onSlotStateChanged();

    const { width, height } = this.computeRequestSize();
    this.videoWidth = width;
    this.videoHeight = height;
    this.callbacks.onSlotStateChanged();

    if (options.sendOrientationCmd) {
      this.callbacks.sendControl({
        cmd: NC_CMD.SURFACE_ORIENTATION,
        stageId: this.stageId,
        landscape: this.landscape,
      });
    }
    if (options.sendLayoutCmd !== false) {
      const streamCfg = this.callbacks.getTargetStreamConfig?.(this);
      this.callbacks.sendControl({
        cmd: NC_CMD.SURFACE_LAYOUT,
        stageId: this.stageId,
        width,
        height,
        dpi: this.computeVirtualDpi(width, height),
        landscape: this.landscape || width > height,
        span: this.space,
        largeScreen: this.largeScreen,
        targetBitrateBps: streamCfg?.targetBitrateBps,
        maxFps: streamCfg?.maxFps,
      });
    }
    this.decoder.init();
  }

  sendHardKey(keycode: number): void {
    this.input.sendHardKey(keycode);
  }

  sendSwipe(dir: "up" | "down"): void {
    this.input.sendSwipe(dir);
  }

  sendPageScroll(dir: "up" | "down"): void {
    this.input.sendPageScroll(dir);
  }

  consumeDroppedCount(): number {
    return this.decoder.consumeDroppedCount();
  }

  destroy(): void {
    this.decoder.release();
    this.input.destroy();
    this.rootEl.remove();
  }

  private handleDecodedResolution(w: number, h: number): void {
    if (w <= 0 || h <= 0) return;
    if (
      this.videoWidth !== w ||
      this.videoHeight !== h ||
      this.preferFillContainer
    ) {
      this.videoWidth = w;
      this.videoHeight = h;
      this.preferFillContainer = false;
      this.input.invalidateLayoutCache();
      this.callbacks.onSlotStateChanged();
    }
  }

  private syncActionButtonStates(): void {
    const isHome = this.packageName === HOME_SCREEN_TARGET;
    const hideDouble =
      this.isFullscreen || this.landscape || this.hasLandscapeSibling;
    this.doubleBtn.style.display = hideDouble ? "none" : "inline-flex";
    this.doubleBtn.textContent = `${this.space}x`;
    this.doubleBtn.classList.toggle("active", !hideDouble && this.space === 2);
    this.rotateBtn.classList.toggle("active", this.landscape);
    this.rotateBtn.innerHTML = ICON_ROTATE;
    this.rotateBtn.title = this.landscape
      ? "切回竖屏"
      : "切换横屏 (支持双横屏上下排列)";
    this.largeScreenBtn.style.display = isHome ? "none" : "inline-flex";
    this.largeScreenBtn.classList.toggle("active", !isHome && this.largeScreen);
    this.largeScreenBtn.setAttribute(
      "aria-pressed",
      !isHome && this.largeScreen ? "true" : "false",
    );
    this.largeScreenBtn.title = this.largeScreen
      ? "大屏平板布局已开启 (sw600dp · 点击切回手机布局)"
      : "切换大屏平板布局 (sw600dp)";
    this.fullBtn.classList.toggle("active", this.isFullscreen);
    this.fullBtn.innerHTML = this.isFullscreen
      ? ICON_FULL_COLLAPSE
      : ICON_FULL_EXPAND;
    this.fullBtn.title = this.isFullscreen ? "退出全屏" : "全屏";
    this.pinBtn.classList.toggle("active", this.isPinned);
    this.pinBtn.setAttribute("aria-pressed", this.isPinned ? "true" : "false");
    this.pinBtn.title = this.isPinned
      ? "取消固定此槽位（恢复可被新开应用替换）"
      : "固定此槽位，防止被新开应用顶掉";
  }

  private handleToolbarAction(act: string): void {
    if (!this.isPlaying) return;
    this.callbacks.onFocusChanged(this);
    this.decoder.notifyUserActivity();
    switch (act) {
      case "back":
        this.sendHardKey(4);
        break;
      case "home":
        this.sendHardKey(3);
        break;
      case "text":
        this.input.openTextInputOverlay();
        break;
      case "double": {
        if (this.landscape) break;
        const wantSpace: 1 | 2 = this.space === 1 ? 2 : 1;
        if (this.callbacks.onSpaceToggle) {
          const ok = this.callbacks.onSpaceToggle(this, wantSpace);
          if (ok === false) break;
        }
        this.applyOrientationAndSpace({
          landscape: false,
          space: wantSpace,
          sendLayoutCmd: true,
        });
        break;
      }
      case "rotate": {
        const wantLandscape = !this.landscape;
        if (this.callbacks.onLandscapeToggle) {
          const ok = this.callbacks.onLandscapeToggle(this, wantLandscape);
          if (ok === false) break;
        }
        this.applyOrientationAndSpace({
          landscape: wantLandscape,
          space: 1,
          sendOrientationCmd: true,
          sendLayoutCmd: true,
        });
        break;
      }
      case "pin": {
        const nextPinned = !this.isPinned;
        this.setPinned(nextPinned);
        this.callbacks.onPinToggle?.(this, nextPinned);
        break;
      }
      case "large-screen": {
        if (this.packageName === HOME_SCREEN_TARGET) break;
        const wantLarge = !this.largeScreen;
        if (this.callbacks.onLargeScreenToggle) {
          const ok = this.callbacks.onLargeScreenToggle(this, wantLarge);
          if (ok === false) break;
        }
        this.setLargeScreen(wantLarge, true);
        break;
      }
      case "full":
        this.callbacks.onFullscreenToggle(this, !this.isFullscreen);
        break;
      case "restart":
        this.callbacks.sendControl({
          cmd: NC_CMD.SURFACE_RELAUNCH,
          stageId: this.stageId,
          packageName: this.packageName,
        });
        this.decoder.init();
        break;
      case "close":
        this.closeSlot(true);
        break;
    }
  }

  private computeRequestSize(): { width: number; height: number } {
    const rect = this.screenWrap.getBoundingClientRect();
    return computeAlignedRequestSize(
      rect.width || 360,
      rect.height || 720,
      window.devicePixelRatio || 1,
      1280,
    );
  }

  private computeVirtualDpi(width: number, height: number): number {
    return computeVirtualDisplayDpi(width, height, this.largeScreen);
  }

  private clearCanvas(): void {
    const ctx = this.canvas.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = "#060709";
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
  }
}
