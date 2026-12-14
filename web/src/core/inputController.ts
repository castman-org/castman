import {
  NC_CMD,
  type ControlMessage,
  type PointerAxisDir,
  type StageId,
} from "@castman/shared";

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const ANDROID_KEYCODE: Record<string, number> = {
  "0": 7, "1": 8, "2": 9, "3": 10, "4": 11,
  "5": 12, "6": 13, "7": 14, "8": 15, "9": 16,
  A: 29, B: 30, C: 31, D: 32, E: 33, F: 34, G: 35,
  H: 36, I: 37, J: 38, K: 39, L: 40, M: 41, N: 42,
  O: 43, P: 44, Q: 45, R: 46, S: 47, T: 48, U: 49,
  V: 50, W: 51, X: 52, Y: 53, Z: 54,
  Backspace: 67,
  Enter: 66,
  Escape: 4,
  " ": 62,
  ArrowUp: 19,
  ArrowDown: 20,
  ArrowLeft: 21,
  ArrowRight: 22,
};

export interface InputHost {
  stageId: StageId;
  canvas: HTMLCanvasElement;
  screenWrap: HTMLElement;
  getAppLabel?: () => string;
  isPlaying: () => boolean;
  isFullscreen: () => boolean;
  isFocused: () => boolean;
  onFocus: () => void;
  onUserActivity?: () => void;
  sendControl: (msg: ControlMessage) => boolean;
  onToast?: (message: string, kind?: "info" | "success" | "warn" | "error") => void;
}

export interface ContentBoxRect {
  left: number;
  top: number;
  width: number;
  height: number;
  canvasW: number;
  canvasH: number;
}

/**
 * Determines whether a keydown event on the text-injection textarea should submit text,
 * guarding against Chinese/CJK IME composition commits across Chrome, Safari, and Car browsers.
 */
export function shouldSubmitOnEnterKey(params: {
  key: string;
  keyCode: number;
  shiftKey: boolean;
  isComposing: boolean;
  trackerComposing: boolean;
  msSinceCompositionEnd: number;
}): boolean {
  if (params.key !== "Enter" || params.shiftKey) return false;
  if (params.isComposing || params.trackerComposing) return false;
  if (params.keyCode === 229) return false;
  if (params.msSinceCompositionEnd >= 0 && params.msSinceCompositionEnd < 100) {
    return false;
  }
  return true;
}

/**
 * Pure helper computing the letterboxed/pillarboxed video content sub-rectangle
 * inside `<canvas>` in a single pass.
 */
export function computeContainedContentRect(params: {
  rectLeft: number;
  rectTop: number;
  rectWidth: number;
  rectHeight: number;
  canvasWidth: number;
  canvasHeight: number;
}): ContentBoxRect {
  const { rectLeft, rectTop, rectWidth, rectHeight, canvasWidth, canvasHeight } =
    params;
  if (!canvasWidth || !canvasHeight || !rectWidth || !rectHeight) {
    return {
      left: rectLeft,
      top: rectTop,
      width: rectWidth || 1,
      height: rectHeight || 1,
      canvasW: canvasWidth,
      canvasH: canvasHeight,
    };
  }
  const contentAspect = canvasWidth / canvasHeight;
  const boxAspect = rectWidth / rectHeight;
  let drawW: number;
  let drawH: number;
  if (contentAspect > boxAspect) {
    drawW = rectWidth;
    drawH = rectWidth / contentAspect;
  } else {
    drawH = rectHeight;
    drawW = rectHeight * contentAspect;
  }
  return {
    left: rectLeft + (rectWidth - drawW) / 2,
    top: rectTop + (rectHeight - drawH) / 2,
    width: drawW,
    height: drawH,
    canvasW: canvasWidth,
    canvasH: canvasHeight,
  };
}

/**
 * Handles mouse, single/multi-touch, EWMA inertia-suppressed trackpad scrolling,
 * hardware keyboard events, and floating IME text injection overlay for a display slot.
 *
 * Caches `contentRect` via `ResizeObserver` + resize/scroll invalidation and performs
 * single-pass coordinate calculation to avoid double `getBoundingClientRect()` reflows.
 */
export class DisplayInputController {
  private readonly host: InputHost;
  private pointerDown = false;
  private activePointerId: number | null = null;
  private lastValidX = -1;
  private lastValidY = -1;
  private lastViewportW = 1;
  private lastViewportH = 1;
  private lastMoveTs = 0;
  private readonly moveThrottleMs = 16;

  // Cached content rectangle (invalidated via ResizeObserver / resize / scroll / layout change)
  private cachedContentRect: ContentBoxRect | null = null;
  private resizeObserver: ResizeObserver | null = null;

  // Trackpad wheel EWMA inertia filter
  private wheelActive = false;
  private wheelX = 0;
  private wheelY = 0;
  private wheelViewportW = 1;
  private wheelViewportH = 1;
  private wheelTimer: number | null = null;
  private ewma = 0;
  private peakDelta = 0;
  private decayCount = 0;
  private suppressUntil = 0;

  // Text injection overlay
  private textOverlay: HTMLElement | null = null;
  private cleanupFns: Array<() => void> = [];

  constructor(host: InputHost) {
    this.host = host;
    this.bindEvents();
  }

  invalidateLayoutCache(): void {
    this.cachedContentRect = null;
  }

  openTextInputOverlay(): void {
    if (this.textOverlay) {
      const existingInput = this.textOverlay.querySelector("textarea");
      existingInput?.focus();
      return;
    }
    const targetLabel = this.host.getAppLabel?.() || this.host.stageId;
    const overlay = document.createElement("div");
    overlay.className = "text-input-overlay";
    overlay.innerHTML = `
      <div class="text-input-box" role="dialog" aria-modal="true" aria-label="输入文字并注入手机">
        <div class="text-input-header">
          <span>输入文字 → ${escapeHtml(targetLabel)}</span>
          <button type="button" class="text-input-close" data-act="cancel" aria-label="关闭">✕</button>
        </div>
        <textarea rows="3" placeholder="输入中文、英文或符号，Enter 发送，Shift+Enter 换行"></textarea>
        <div class="text-input-actions">
          <button type="button" class="ghost-btn" data-act="cancel">取消</button>
          <button type="button" class="primary-btn" data-act="send">发送文字</button>
        </div>
      </div>
    `;
    const textarea = overlay.querySelector("textarea")!;
    let isImeComposing = false;
    let lastCompositionEndTs = -1;

    const close = () => {
      this.closeTextInputOverlay();
    };
    const send = () => {
      const value = textarea.value;
      if (!value) {
        this.host.onToast?.("请先输入要发送的文字", "warn");
        textarea.focus();
        return;
      }
      this.host.onUserActivity?.();
      const sent = this.host.sendControl({
        cmd: NC_CMD.INPUT_TEXT,
        stageId: this.host.stageId,
        text: value,
      });
      if (!sent) {
        this.host.onToast?.("控制通道未就绪，请检查连接后重试", "error");
        return;
      }
      this.host.onToast?.(`已发送文字到「${targetLabel}」`, "success");
      close();
    };

    overlay.querySelectorAll('[data-act="cancel"]').forEach((btn) => {
      btn.addEventListener("click", close);
    });
    overlay.querySelector('[data-act="send"]')?.addEventListener("click", send);
    overlay.addEventListener("pointerdown", (e) => {
      if (e.target === overlay) close();
      e.stopPropagation();
    });
    textarea.addEventListener("compositionstart", () => {
      isImeComposing = true;
    });
    textarea.addEventListener("compositionend", () => {
      isImeComposing = false;
      lastCompositionEndTs = performance.now();
    });
    textarea.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        close();
        return;
      }
      const msSinceCompEnd =
        lastCompositionEndTs >= 0 ? performance.now() - lastCompositionEndTs : -1;
      if (
        shouldSubmitOnEnterKey({
          key: e.key,
          keyCode: e.keyCode,
          shiftKey: e.shiftKey,
          isComposing: e.isComposing,
          trackerComposing: isImeComposing,
          msSinceCompositionEnd: msSinceCompEnd,
        })
      ) {
        e.preventDefault();
        send();
      }
    });
    textarea.addEventListener("keyup", (e) => e.stopPropagation());

    document.body.appendChild(overlay);
    this.textOverlay = overlay;
    window.setTimeout(() => textarea.focus(), 0);
  }

  closeTextInputOverlay(): void {
    if (!this.textOverlay) return;
    this.textOverlay.remove();
    this.textOverlay = null;
  }

  sendSwipe(direction: PointerAxisDir): void {
    this.host.onUserActivity?.();
    const box = this.getContentRect();
    const w = box.width > 1 ? Math.round(box.width) : (this.host.canvas.clientWidth || 360);
    const h = box.height > 1 ? Math.round(box.height) : (this.host.canvas.clientHeight || 720);
    const cx = w / 2;
    const cy = h / 2;
    let x1 = cx;
    let y1 = cy;
    let x2 = cx;
    let y2 = cy;
    if (direction === "down") {
      // Next short video: swipe upward from bottom to top
      y1 = h * 0.78;
      y2 = h * 0.22;
    } else if (direction === "up") {
      y1 = h * 0.22;
      y2 = h * 0.78;
    } else if (direction === "left") {
      x1 = w * 0.8;
      x2 = w * 0.2;
    } else {
      x1 = w * 0.2;
      x2 = w * 0.8;
    }
    this.host.sendControl({
      cmd: NC_CMD.INPUT_POINTER,
      action: "swipe",
      stageId: this.host.stageId,
      viewportW: w,
      viewportH: h,
      fullscreen: this.host.isFullscreen(),
      x: Math.round(x1),
      y: Math.round(y1),
      endX: Math.round(x2),
      endY: Math.round(y2),
      axisDir: direction,
    });
  }

  sendPageScroll(direction: "up" | "down"): void {
    this.host.onUserActivity?.();
    const box = this.getContentRect();
    const w = box.width > 1 ? Math.round(box.width) : (this.host.canvas.clientWidth || 360);
    const h = box.height > 1 ? Math.round(box.height) : (this.host.canvas.clientHeight || 720);
    const y1 = direction === "down" ? h * 0.65 : h * 0.35;
    const y2 = direction === "down" ? h * 0.35 : h * 0.65;
    this.host.sendControl({
      cmd: NC_CMD.INPUT_POINTER,
      action: "scroll",
      stageId: this.host.stageId,
      viewportW: w,
      viewportH: h,
      fullscreen: this.host.isFullscreen(),
      x: Math.round(w / 2),
      y: Math.round(y1),
      endX: Math.round(w / 2),
      endY: Math.round(y2),
      axisDir: direction,
    });
  }

  sendHardKey(keyCode: number): void {
    this.host.onUserActivity?.();
    this.host.sendControl({
      cmd: NC_CMD.INPUT_KEY,
      stageId: this.host.stageId,
      keyCode,
    });
  }

  destroy(): void {
    if (this.wheelTimer !== null) clearTimeout(this.wheelTimer);
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    this.closeTextInputOverlay();
    this.cleanupFns.forEach((fn) => fn());
    this.cleanupFns = [];
    this.cachedContentRect = null;
  }

  private bindEvents(): void {
    const c = this.host.canvas;
    const on = <K extends keyof HTMLElementEventMap>(
      el: EventTarget,
      ev: K | string,
      fn: EventListener,
      opts?: AddEventListenerOptions,
    ) => {
      el.addEventListener(ev, fn, opts);
      this.cleanupFns.push(() => el.removeEventListener(ev, fn, opts));
    };

    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => {
        this.cachedContentRect = null;
      });
      this.resizeObserver.observe(c);
      this.resizeObserver.observe(this.host.screenWrap);
    }

    on(window, "resize", () => this.invalidateLayoutCache(), { passive: true });
    on(window, "scroll", () => this.invalidateLayoutCache(), {
      passive: true,
      capture: true,
    });

    on(
      c,
      "pointerdown",
      (raw) => {
        const e = raw as PointerEvent;
        if (!this.host.isPlaying()) return;
        e.preventDefault();
        this.host.onFocus();
        this.host.onUserActivity?.();
        const pt = this.toCanvasCoords(e.clientX, e.clientY);
        if (!pt) return;
        this.pointerDown = true;
        this.activePointerId = e.pointerId;
        this.lastValidX = pt.x;
        this.lastValidY = pt.y;
        this.lastViewportW = pt.viewportW;
        this.lastViewportH = pt.viewportH;
        this.lastMoveTs = performance.now();
        try {
          c.setPointerCapture(e.pointerId);
        } catch {
          // ignore
        }
        this.emitTouch(
          "down",
          pt.x,
          pt.y,
          pt.viewportW,
          pt.viewportH,
          e.pointerId,
        );
      },
      { passive: false },
    );

    on(
      c,
      "pointermove",
      (raw) => {
        const e = raw as PointerEvent;
        if (!this.host.isPlaying() || !this.pointerDown) return;
        if (this.activePointerId !== null && e.pointerId !== this.activePointerId) {
          return;
        }
        e.preventDefault();
        this.host.onUserActivity?.();
        const pt = this.toCanvasCoords(e.clientX, e.clientY);
        if (!pt) {
          this.finishPointer(e.pointerId);
          return;
        }
        const now = performance.now();
        if (now - this.lastMoveTs >= this.moveThrottleMs) {
          this.lastMoveTs = now;
          this.lastValidX = pt.x;
          this.lastValidY = pt.y;
          this.lastViewportW = pt.viewportW;
          this.lastViewportH = pt.viewportH;
          this.emitTouch(
            "move",
            pt.x,
            pt.y,
            pt.viewportW,
            pt.viewportH,
            e.pointerId,
          );
        }
      },
      { passive: false },
    );

    on(
      c,
      "pointerup",
      (raw) => {
        const e = raw as PointerEvent;
        if (!this.pointerDown) return;
        e.preventDefault();
        this.finishPointer(e.pointerId);
      },
      { passive: false },
    );

    on(
      c,
      "pointercancel",
      (raw) => {
        const e = raw as PointerEvent;
        if (this.pointerDown) this.finishPointer(e.pointerId);
      },
      { passive: false },
    );

    on(
      c,
      "wheel",
      (raw) => this.handleWheel(raw as WheelEvent),
      { passive: false },
    );

    on(document, "keydown", (raw) => this.handleKeyDown(raw as KeyboardEvent));
  }

  private finishPointer(pointerId: number): void {
    this.pointerDown = false;
    this.activePointerId = null;
    if (this.lastValidX >= 0 && this.lastValidY >= 0) {
      this.emitTouch(
        "up",
        this.lastValidX,
        this.lastValidY,
        this.lastViewportW,
        this.lastViewportH,
        pointerId,
      );
    }
    this.lastValidX = -1;
    this.lastValidY = -1;
  }

  private handleWheel(e: WheelEvent): void {
    if (!this.host.isPlaying()) return;
    e.preventDefault();
    this.host.onUserActivity?.();
    const now = performance.now();
    if (now < this.suppressUntil) return;

    const absDelta = Math.hypot(e.deltaX, e.deltaY);
    const prevEwma = this.ewma;
    this.ewma = 0.3 * absDelta + 0.7 * prevEwma;
    this.peakDelta = Math.max(this.peakDelta, this.ewma);
    const deriv = this.ewma - prevEwma;

    // Detect macOS trackpad inertia tail and suppress jittery micro-scrolls
    if (
      this.wheelActive &&
      deriv < -0.05 &&
      (this.ewma < 1 || this.ewma < this.peakDelta * 0.15)
    ) {
      this.decayCount += 1;
      if (this.decayCount >= 2) {
        this.endWheelGesture();
        this.suppressUntil = now + 220;
        return;
      }
    } else {
      this.decayCount = 0;
    }

    const pt = this.toCanvasCoords(e.clientX, e.clientY);
    if (!pt) return;

    if (!this.wheelActive) {
      this.wheelActive = true;
      this.wheelX = pt.x;
      this.wheelY = pt.y;
      this.wheelViewportW = pt.viewportW;
      this.wheelViewportH = pt.viewportH;
      this.peakDelta = absDelta;
      this.emitTouch(
        "down",
        this.wheelX,
        this.wheelY,
        this.wheelViewportW,
        this.wheelViewportH,
        99,
      );
    }

    this.wheelViewportW = pt.viewportW;
    this.wheelViewportH = pt.viewportH;
    this.wheelX = Math.max(
      2,
      Math.min(pt.viewportW - 2, this.wheelX - e.deltaX * 0.8),
    );
    this.wheelY = Math.max(
      2,
      Math.min(pt.viewportH - 2, this.wheelY - e.deltaY * 0.8),
    );
    this.emitTouch(
      "move",
      Math.round(this.wheelX),
      Math.round(this.wheelY),
      this.wheelViewportW,
      this.wheelViewportH,
      99,
    );

    if (this.wheelTimer !== null) clearTimeout(this.wheelTimer);
    this.wheelTimer = window.setTimeout(() => this.endWheelGesture(), 80);
  }

  private endWheelGesture(): void {
    if (!this.wheelActive) return;
    this.wheelActive = false;
    this.ewma = 0;
    this.peakDelta = 0;
    this.decayCount = 0;
    if (this.wheelTimer !== null) {
      clearTimeout(this.wheelTimer);
      this.wheelTimer = null;
    }
    this.emitTouch(
      "up",
      Math.round(this.wheelX),
      Math.round(this.wheelY),
      this.wheelViewportW,
      this.wheelViewportH,
      99,
    );
  }

  private handleKeyDown(e: KeyboardEvent): void {
    if (!this.host.isPlaying() || !this.host.isFocused()) return;
    if (e.key === "Escape") {
      if (document.documentElement.getAttribute("data-immersive") === "true") {
        return;
      }
      const hasOpenOverlay = Array.from(
        document.querySelectorAll<HTMLElement>(".modal-overlay"),
      ).some(
        (el) =>
          el.style.display !== "none" && getComputedStyle(el).display !== "none",
      );
      if (hasOpenOverlay) {
        return;
      }
    }
    const active = document.activeElement;
    if (
      active &&
      (active.tagName === "INPUT" ||
        active.tagName === "TEXTAREA" ||
        (active as HTMLElement).isContentEditable)
    ) {
      return;
    }
    const key = e.key.length === 1 ? e.key.toUpperCase() : e.key;
    const code = ANDROID_KEYCODE[key] ?? ANDROID_KEYCODE[e.key];
    if (code !== undefined) {
      e.preventDefault();
      this.sendHardKey(code);
    }
  }

  private getContentRect(): ContentBoxRect {
    const cw = this.host.canvas.width;
    const ch = this.host.canvas.height;
    if (
      this.cachedContentRect &&
      this.cachedContentRect.canvasW === cw &&
      this.cachedContentRect.canvasH === ch &&
      this.cachedContentRect.width > 1 &&
      this.cachedContentRect.height > 1
    ) {
      return this.cachedContentRect;
    }

    const rect = this.host.canvas.getBoundingClientRect();
    const computed = computeContainedContentRect({
      rectLeft: rect.left,
      rectTop: rect.top,
      rectWidth: rect.width,
      rectHeight: rect.height,
      canvasWidth: cw,
      canvasHeight: ch,
    });
    if (rect.width > 0 && rect.height > 0) {
      this.cachedContentRect = computed;
    }
    return computed;
  }

  /**
   * Single-pass coordinate calculation returning both touch point and content viewport bounds.
   */
  private toCanvasCoords(
    clientX: number,
    clientY: number,
  ): { x: number; y: number; viewportW: number; viewportH: number } | null {
    const box = this.getContentRect();
    const x = clientX - box.left;
    const y = clientY - box.top;
    if (x < 0 || y < 0 || x > box.width || y > box.height) return null;
    return {
      x: Math.round(x),
      y: Math.round(y),
      viewportW: Math.max(1, Math.round(box.width)),
      viewportH: Math.max(1, Math.round(box.height)),
    };
  }

  private emitTouch(
    action: "down" | "move" | "up",
    x: number,
    y: number,
    viewportW: number,
    viewportH: number,
    pointerId: number,
  ): void {
    this.host.sendControl({
      cmd: NC_CMD.INPUT_POINTER,
      action,
      stageId: this.host.stageId,
      viewportW,
      viewportH,
      fullscreen: this.host.isFullscreen(),
      x,
      y,
      pointerId,
    });
  }
}
