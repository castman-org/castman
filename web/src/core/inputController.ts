import { CTRL_CMD, type ControlMessage, type DisplayName } from "@niocast/shared";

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
  displayName: DisplayName;
  canvas: HTMLCanvasElement;
  screenWrap: HTMLElement;
  getAppLabel?: () => string;
  isPlaying: () => boolean;
  isFullscreen: () => boolean;
  isFocused: () => boolean;
  onFocus: () => void;
  sendControl: (msg: ControlMessage) => boolean;
  onToast?: (message: string, kind?: "info" | "success" | "warn" | "error") => void;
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
 * Handles mouse, single/multi-touch, EWMA inertia-suppressed trackpad scrolling,
 * hardware keyboard events, and floating IME text injection overlay for a display slot.
 */
export class DisplayInputController {
  private readonly host: InputHost;
  private pointerDown = false;
  private activePointerId: number | null = null;
  private lastValidX = -1;
  private lastValidY = -1;
  private lastMoveTs = 0;
  private readonly moveThrottleMs = 16;

  // Trackpad wheel EWMA inertia filter
  private wheelActive = false;
  private wheelX = 0;
  private wheelY = 0;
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

  openTextInputOverlay(): void {
    if (this.textOverlay) {
      const existingInput = this.textOverlay.querySelector("textarea");
      existingInput?.focus();
      return;
    }
    const targetLabel = this.host.getAppLabel?.() || this.host.displayName;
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
      const sent = this.host.sendControl({
        type: CTRL_CMD.INJECT_TEXT,
        displayName: this.host.displayName,
        textString: value,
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

  sendSwipe(direction: "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight"): void {
    const w = this.host.canvas.clientWidth || 360;
    const h = this.host.canvas.clientHeight || 720;
    const cx = w / 2;
    const cy = h / 2;
    let x1 = cx, y1 = cy, x2 = cx, y2 = cy;
    if (direction === "ArrowDown") {
      // Next short video: swipe upward from bottom to top
      y1 = h * 0.78;
      y2 = h * 0.22;
    } else if (direction === "ArrowUp") {
      y1 = h * 0.22;
      y2 = h * 0.78;
    } else if (direction === "ArrowLeft") {
      x1 = w * 0.8;
      x2 = w * 0.2;
    } else {
      x1 = w * 0.2;
      x2 = w * 0.8;
    }
    this.host.sendControl({
      type: CTRL_CMD.EVENT_DATA,
      event_type: "swipe",
      displayName: this.host.displayName,
      webWidth: w,
      webHeight: h,
      isfullScreen: this.host.isFullscreen(),
      x: Math.round(x1),
      y: Math.round(y1),
      x2: Math.round(x2),
      y2: Math.round(y2),
      direction,
    });
  }

  sendPageScroll(direction: "ArrowUp" | "ArrowDown"): void {
    const w = this.host.canvas.clientWidth || 360;
    const h = this.host.canvas.clientHeight || 720;
    const y1 = direction === "ArrowDown" ? h * 0.65 : h * 0.35;
    const y2 = direction === "ArrowDown" ? h * 0.35 : h * 0.65;
    this.host.sendControl({
      type: CTRL_CMD.EVENT_DATA,
      event_type: "pagescroll",
      displayName: this.host.displayName,
      webWidth: w,
      webHeight: h,
      isfullScreen: this.host.isFullscreen(),
      x: Math.round(w / 2),
      y: Math.round(y1),
      x2: Math.round(w / 2),
      y2: Math.round(y2),
      direction,
    });
  }

  sendHardKey(keycode: number, packageName?: string): void {
    this.host.sendControl({
      type: CTRL_CMD.KEY_CODE,
      displayName: this.host.displayName,
      packageName,
      keycode,
    });
  }

  destroy(): void {
    if (this.wheelTimer !== null) clearTimeout(this.wheelTimer);
    this.closeTextInputOverlay();
    this.cleanupFns.forEach((fn) => fn());
    this.cleanupFns = [];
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

    on(
      c,
      "pointerdown",
      (raw) => {
        const e = raw as PointerEvent;
        if (!this.host.isPlaying()) return;
        e.preventDefault();
        this.host.onFocus();
        const pt = this.toCanvasCoords(e.clientX, e.clientY);
        if (!pt) return;
        this.pointerDown = true;
        this.activePointerId = e.pointerId;
        this.lastValidX = pt.x;
        this.lastValidY = pt.y;
        this.lastMoveTs = performance.now();
        try {
          c.setPointerCapture(e.pointerId);
        } catch {
          // ignore
        }
        this.emitTouch("touchstart", pt.x, pt.y, e.pointerId);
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
          this.emitTouch("touchmove", pt.x, pt.y, e.pointerId);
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
      this.emitTouch("touchend", this.lastValidX, this.lastValidY, pointerId);
    }
    this.lastValidX = -1;
    this.lastValidY = -1;
  }

  private handleWheel(e: WheelEvent): void {
    if (!this.host.isPlaying()) return;
    e.preventDefault();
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
      this.peakDelta = absDelta;
      this.emitTouch("touchstart", this.wheelX, this.wheelY, 99);
    }

    const box = this.getContentRect();
    this.wheelX = Math.max(2, Math.min(box.width - 2, this.wheelX - e.deltaX * 0.8));
    this.wheelY = Math.max(2, Math.min(box.height - 2, this.wheelY - e.deltaY * 0.8));
    this.emitTouch("touchmove", this.wheelX, this.wheelY, 99);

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
    this.emitTouch("touchend", this.wheelX, this.wheelY, 99);
  }

  private handleKeyDown(e: KeyboardEvent): void {
    if (!this.host.isPlaying() || !this.host.isFocused()) return;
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

  /**
   * Computes the exact rendered video content sub-rectangle inside `<canvas>`
   * accounting for `object-fit: contain` letterboxing/pillarboxing.
   */
  private getContentRect(): {
    left: number;
    top: number;
    width: number;
    height: number;
  } {
    const rect = this.host.canvas.getBoundingClientRect();
    const cw = this.host.canvas.width;
    const ch = this.host.canvas.height;
    if (!cw || !ch || !rect.width || !rect.height) {
      return {
        left: rect.left,
        top: rect.top,
        width: rect.width || 1,
        height: rect.height || 1,
      };
    }
    const contentAspect = cw / ch;
    const boxAspect = rect.width / rect.height;
    let drawW: number;
    let drawH: number;
    if (contentAspect > boxAspect) {
      drawW = rect.width;
      drawH = rect.width / contentAspect;
    } else {
      drawH = rect.height;
      drawW = rect.height * contentAspect;
    }
    return {
      left: rect.left + (rect.width - drawW) / 2,
      top: rect.top + (rect.height - drawH) / 2,
      width: drawW,
      height: drawH,
    };
  }

  private toCanvasCoords(
    clientX: number,
    clientY: number,
  ): { x: number; y: number } | null {
    const box = this.getContentRect();
    const x = clientX - box.left;
    const y = clientY - box.top;
    if (x < 0 || y < 0 || x > box.width || y > box.height) return null;
    return { x: Math.round(x), y: Math.round(y) };
  }

  private emitTouch(
    eventType: "touchstart" | "touchmove" | "touchend",
    x: number,
    y: number,
    pointerId: number,
  ): void {
    const box = this.getContentRect();
    this.host.sendControl({
      type: CTRL_CMD.EVENT_DATA,
      event_type: eventType,
      displayName: this.host.displayName,
      webWidth: Math.max(1, Math.round(box.width)),
      webHeight: Math.max(1, Math.round(box.height)),
      isfullScreen: this.host.isFullscreen(),
      x,
      y,
      pointerId,
    });
  }
}
