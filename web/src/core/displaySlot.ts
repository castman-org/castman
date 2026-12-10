import {
  CTRL_CMD,
  LAUNCHER_PKG,
  type ControlMessage,
  type DisplayName,
} from "@niocast/shared";
import { DisplayInputController } from "./inputController.ts";
import {
  computeAlignedRequestSize,
  type SlotLayoutResult,
} from "./slotLayout.ts";
import { SlotVideoDecoder } from "./videoDecoder.ts";

export interface DisplaySlotCallbacks {
  sendControl: (msg: ControlMessage) => boolean;
  onFocusChanged: (slot: DisplaySlot) => void;
  onSlotStateChanged: () => void;
  onNeedKeyFrame: (slot: DisplaySlot) => void;
  onFullscreenToggle: (slot: DisplaySlot, wantFullscreen: boolean) => void;
  onToast?: (message: string, kind?: "info" | "success" | "warn" | "error") => void;
}

const ICON_BACK = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 18l-6-6 6-6"/></svg>`;
const ICON_HOME = `<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7"/></svg>`;
const ICON_TEXT = `<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2.5" y="5.5" width="19" height="13" rx="2.5"/><path d="M6.5 9.5h.01M10 9.5h.01M13.5 9.5h.01M17 9.5h.01M6.5 13h.01M10 13h.01M13.5 13h.01M17 13h.01M8 16h8"/></svg>`;
const ICON_DOUBLE = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 7l-5 5 5 5M16 7l5 5-5 5M3 12h18"/></svg>`;
const ICON_FULL_EXPAND = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 3H5a2 2 0 0 0-2 2v3m18 0V5a2 2 0 0 0-2-2h-3m0 18h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/></svg>`;
const ICON_FULL_COLLAPSE = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 14h6v6M20 10h-6V4M14 10l7-7M10 14l-7 7"/></svg>`;
const ICON_RESTART = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/><path d="M21 3v5h-5"/></svg>`;
const ICON_CLOSE = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12"/></svg>`;

/**
 * Represents one of the 3 parallel Android virtual display slots (display_0..2).
 */
export class DisplaySlot {
  readonly index: number;
  readonly displayName: DisplayName;
  readonly rootEl: HTMLElement;
  readonly screenWrap: HTMLElement;
  readonly canvas: HTMLCanvasElement;
  readonly labelEl: HTMLElement;

  packageName = "";
  appLabel = "";
  isPlaying = false;
  isFocused = false;
  isFullscreen = false;
  space: 1 | 2 = 1;
  videoWidth = 0;
  videoHeight = 0;
  preferFillContainer = false;

  private readonly doubleBtn: HTMLButtonElement;
  private readonly fullBtn: HTMLButtonElement;
  private readonly decoder: SlotVideoDecoder;
  private readonly input: DisplayInputController;
  private readonly callbacks: DisplaySlotCallbacks;

  constructor(
    index: number,
    displayName: DisplayName,
    callbacks: DisplaySlotCallbacks,
  ) {
    this.index = index;
    this.displayName = displayName;
    this.callbacks = callbacks;

    this.rootEl = document.createElement("div");
    this.rootEl.className = "display-slot empty";
    this.rootEl.dataset.display = displayName;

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
        <button type="button" class="slot-btn" data-act="home" title="主页" aria-label="主页">${ICON_HOME}</button>
        <button type="button" class="slot-btn" data-act="text" title="文字输入" aria-label="文字输入">${ICON_TEXT}</button>
        <button type="button" class="slot-btn" data-act="double" title="切换 1x / 2x 宽屏" aria-label="切换宽屏">${ICON_DOUBLE}</button>
        <button type="button" class="slot-btn" data-act="full" title="全屏/退出全屏" aria-label="全屏">${ICON_FULL_EXPAND}</button>
        <button type="button" class="slot-btn" data-act="restart" title="重启应用" aria-label="重启应用">${ICON_RESTART}</button>
        <button type="button" class="slot-btn slot-btn-danger" data-act="close" title="关闭此屏" aria-label="关闭此屏">${ICON_CLOSE}</button>
      </div>
    `;
    this.labelEl = toolbar.querySelector(".slot-label")!;
    this.doubleBtn = toolbar.querySelector<HTMLButtonElement>('[data-act="double"]')!;
    this.fullBtn = toolbar.querySelector<HTMLButtonElement>('[data-act="full"]')!;

    toolbar.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".slot-btn");
      if (!btn) return;
      this.handleToolbarAction(btn.dataset.act ?? "");
    });

    this.rootEl.appendChild(this.screenWrap);
    this.rootEl.appendChild(toolbar);

    this.decoder = new SlotVideoDecoder(this.canvas, {
      onFirstFrame: (w, h) => this.handleDecodedResolution(w, h),
      onResolutionChange: (w, h) => this.handleDecodedResolution(w, h),
      onNeedKeyFrame: () => this.callbacks.onNeedKeyFrame(this),
    });

    this.input = new DisplayInputController({
      displayName: this.displayName,
      canvas: this.canvas,
      screenWrap: this.screenWrap,
      getAppLabel: () => this.appLabel || this.packageName,
      isPlaying: () => this.isPlaying,
      isFullscreen: () => this.isFullscreen,
      isFocused: () => this.isFocused,
      onFocus: () => this.callbacks.onFocusChanged(this),
      sendControl: (m) => this.callbacks.sendControl(m),
      onToast: (msg, kind) => this.callbacks.onToast?.(msg, kind),
    });
  }

  startApp(packageName: string, appLabel?: string): void {
    this.packageName = packageName;
    this.appLabel =
      appLabel ?? (packageName === LAUNCHER_PKG ? "手机主屏" : packageName);
    this.labelEl.textContent = this.appLabel;
    this.isPlaying = true;
    this.isFullscreen = false;
    this.space = 1;
    this.videoWidth = 0;
    this.videoHeight = 0;
    this.preferFillContainer = false;
    this.syncActionButtonStates();
    this.rootEl.classList.remove("empty", "fullscreen");
    this.decoder.init();

    // Relayout slots FIRST so `screenWrap.getBoundingClientRect()` has the exact target
    // portrait dimensions before requesting the Android VirtualDisplay resolution.
    this.callbacks.onSlotStateChanged();
    const { width, height } = this.computeRequestSize();
    this.videoWidth = width;
    this.videoHeight = height;
    this.callbacks.onSlotStateChanged();

    this.callbacks.sendControl({
      type: CTRL_CMD.OPEN_APP,
      displayName: this.displayName,
      packageName: this.packageName,
      width,
      height,
    });
    this.callbacks.onFocusChanged(this);
  }

  closeSlot(notifyPhone = true): void {
    if (!this.isPlaying) return;
    const pkg = this.packageName;
    this.input.closeTextInputOverlay();
    if (notifyPhone && pkg) {
      this.callbacks.sendControl({
        type: CTRL_CMD.CLOSE_APP,
        displayName: this.displayName,
        packageName: pkg,
      });
    }
    this.isPlaying = false;
    this.isFullscreen = false;
    this.space = 1;
    this.videoWidth = 0;
    this.videoHeight = 0;
    this.preferFillContainer = false;
    this.packageName = "";
    this.appLabel = "";
    this.labelEl.textContent = "空闲槽位";
    this.syncActionButtonStates();
    this.decoder.release();
    this.clearCanvas();
    this.rootEl.classList.add("empty");
    this.rootEl.classList.remove("focused", "fullscreen", "compact-toolbar", "ultra-compact-toolbar");
    this.rootEl.style.display = "none";
    this.rootEl.style.width = "";
    this.rootEl.style.height = "";
    this.callbacks.onSlotStateChanged();
  }

  feedH264(data: Uint8Array, ptsUs?: number, gap?: boolean): void {
    if (!this.isPlaying) return;
    this.decoder.feed(data, ptsUs, gap);
  }

  setFocused(focused: boolean): void {
    this.isFocused = focused;
    this.rootEl.classList.toggle("focused", focused);
  }

  setFullscreen(full: boolean, notifyPhone = true): void {
    this.isFullscreen = full;
    this.rootEl.classList.toggle("fullscreen", full);
    if (this.packageName !== LAUNCHER_PKG) {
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
    if (this.packageName !== LAUNCHER_PKG) {
      this.videoWidth = width;
      this.videoHeight = height;
      this.preferFillContainer = false;
      this.callbacks.onSlotStateChanged();
    }
    this.callbacks.sendControl({
      type: CTRL_CMD.DISPLAY_FULL,
      displayName: this.displayName,
      isfull: this.isFullscreen,
      width,
      height,
    });
    this.decoder.init();
  }

  applyLayout(layout: SlotLayoutResult): void {
    if (!layout.visible) {
      this.rootEl.style.display = "none";
      return;
    }
    this.rootEl.style.display = "flex";
    this.rootEl.style.width = `${layout.slotWidth}px`;
    this.rootEl.style.height = `${layout.slotHeight}px`;
    this.rootEl.classList.toggle("compact-toolbar", layout.slotWidth < 440);
    this.rootEl.classList.toggle("ultra-compact-toolbar", layout.slotWidth < 280);
  }

  sendHardKey(keycode: number): void {
    this.input.sendHardKey(keycode, this.packageName);
  }

  sendSwipe(dir: "ArrowUp" | "ArrowDown"): void {
    this.input.sendSwipe(dir);
  }

  sendPageScroll(dir: "ArrowUp" | "ArrowDown"): void {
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
    if (this.videoWidth !== w || this.videoHeight !== h || this.preferFillContainer) {
      this.videoWidth = w;
      this.videoHeight = h;
      this.preferFillContainer = false;
      this.callbacks.onSlotStateChanged();
    }
  }

  private syncActionButtonStates(): void {
    this.doubleBtn.classList.toggle("active", this.space === 2);
    this.fullBtn.classList.toggle("active", this.isFullscreen);
    this.fullBtn.innerHTML = this.isFullscreen ? ICON_FULL_COLLAPSE : ICON_FULL_EXPAND;
    this.fullBtn.title = this.isFullscreen ? "退出全屏" : "全屏显示";
  }

  private handleToolbarAction(act: string): void {
    if (!this.isPlaying) return;
    this.callbacks.onFocusChanged(this);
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
        this.space = this.space === 1 ? 2 : 1;
        this.videoWidth = 0;
        this.videoHeight = 0;
        this.preferFillContainer = false;
        this.syncActionButtonStates();
        this.callbacks.onSlotStateChanged();
        const { width, height } = this.computeRequestSize();
        this.videoWidth = width;
        this.videoHeight = height;
        this.callbacks.onSlotStateChanged();
        this.callbacks.sendControl({
          type: CTRL_CMD.DOUBLE_APP,
          displayName: this.displayName,
          packageName: this.packageName,
          space: this.space,
          width,
          height,
        });
        this.decoder.init();
        break;
      }
      case "full":
        this.callbacks.onFullscreenToggle(this, !this.isFullscreen);
        break;
      case "restart":
        this.callbacks.sendControl({
          type: CTRL_CMD.RESTART_APP,
          displayName: this.displayName,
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

  private clearCanvas(): void {
    const ctx = this.canvas.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = "#05070c";
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
  }
}
