import {
  CTRL_CMD,
  LAUNCHER_PKG,
  type ControlMessage,
  type DisplayName,
} from "@niocast/shared";
import { DisplayInputController } from "./inputController.ts";
import { SlotVideoDecoder } from "./videoDecoder.ts";

export interface DisplaySlotCallbacks {
  sendControl: (msg: ControlMessage) => void;
  onFocusChanged: (slot: DisplaySlot) => void;
  onSlotStateChanged: () => void;
  onNeedKeyFrame: (slot: DisplaySlot) => void;
  onFullscreenToggle: (slot: DisplaySlot, wantFullscreen: boolean) => void;
}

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
    this.canvas.width = 540;
    this.canvas.height = 1170;
    this.screenWrap.appendChild(this.canvas);

    const toolbar = document.createElement("div");
    toolbar.className = "slot-toolbar";
    toolbar.innerHTML = `
      <span class="slot-label">空闲槽位</span>
      <div class="slot-actions">
        <button class="slot-btn" data-act="back" title="返回">◁</button>
        <button class="slot-btn" data-act="home" title="主页">○</button>
        <button class="slot-btn" data-act="text" title="文字输入">⌨</button>
        <button class="slot-btn" data-act="double" title="切换 1x / 2x 宽屏">⇔</button>
        <button class="slot-btn" data-act="full" title="全屏/退出全屏">⛶</button>
        <button class="slot-btn" data-act="restart" title="重启应用">↻</button>
        <button class="slot-btn" data-act="close" title="关闭此屏">✕</button>
      </div>
    `;
    this.labelEl = toolbar.querySelector(".slot-label")!;

    toolbar.addEventListener("click", (e) => {
      const btn = (e.target as HTMLElement).closest<HTMLButtonElement>(".slot-btn");
      if (!btn) return;
      this.handleToolbarAction(btn.dataset.act ?? "");
    });

    this.rootEl.appendChild(this.screenWrap);
    this.rootEl.appendChild(toolbar);

    this.decoder = new SlotVideoDecoder(this.canvas, {
      onNeedKeyFrame: () => this.callbacks.onNeedKeyFrame(this),
    });

    this.input = new DisplayInputController({
      displayName: this.displayName,
      canvas: this.canvas,
      screenWrap: this.screenWrap,
      isPlaying: () => this.isPlaying,
      isFullscreen: () => this.isFullscreen,
      isFocused: () => this.isFocused,
      onFocus: () => this.callbacks.onFocusChanged(this),
      sendControl: (m) => this.callbacks.sendControl(m),
    });
  }

  startApp(packageName: string, appLabel?: string): void {
    this.packageName = packageName;
    this.appLabel =
      appLabel ?? (packageName === LAUNCHER_PKG ? "手机主屏" : packageName);
    this.labelEl.textContent = this.appLabel;
    this.isPlaying = true;
    this.rootEl.classList.remove("empty");
    this.decoder.init();

    // Relayout slots FIRST so `screenWrap.getBoundingClientRect()` has the exact final
    // portrait/wide dimensions before requesting the Android VirtualDisplay resolution.
    this.callbacks.onSlotStateChanged();
    const { width, height } = this.computeRequestSize();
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
    this.packageName = "";
    this.appLabel = "";
    this.labelEl.textContent = "空闲槽位";
    this.decoder.release();
    this.clearCanvas();
    this.rootEl.classList.add("empty");
    this.rootEl.classList.remove("focused", "fullscreen");
    this.rootEl.style.display = "none";
    this.rootEl.style.width = "";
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
    if (notifyPhone && this.isPlaying) {
      this.notifyFullscreenSize();
    }
  }

  notifyFullscreenSize(): void {
    if (!this.isPlaying) return;
    const { width, height } = this.computeRequestSize();
    this.callbacks.sendControl({
      type: CTRL_CMD.DISPLAY_FULL,
      displayName: this.displayName,
      isfull: this.isFullscreen,
      width,
      height,
    });
    this.decoder.init();
  }

  updateSlotWidth(baseSlotPx: number): void {
    if (this.isFullscreen) {
      this.rootEl.style.width = "100%";
      return;
    }
    const w = Math.round(baseSlotPx * this.space);
    this.rootEl.style.width = `${w}px`;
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
        this.callbacks.onSlotStateChanged();
        const { width, height } = this.computeRequestSize();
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
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = this.screenWrap.getBoundingClientRect();
    let w = Math.round((rect.width || 360) * dpr);
    let h = Math.round((rect.height || 720) * dpr);
    // Keep dimensions even and within 1080p budget for smooth public-network encoding
    const maxEdge = 1280;
    const scale = Math.min(1, maxEdge / Math.max(w, h, 1));
    w = Math.max(320, Math.floor((w * scale) / 16) * 16);
    h = Math.max(320, Math.floor((h * scale) / 16) * 16);
    return { width: w, height: h };
  }

  private clearCanvas(): void {
    const ctx = this.canvas.getContext("2d");
    if (!ctx) return;
    ctx.fillStyle = "#05070c";
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
  }
}
