// Local, per-window comparison. Never send, log or persist pixel data.
export class StaticContentProbe {
  private sample?: CanvasRenderingContext2D;
  private reference?: Uint8ClampedArray;
  private since = 0;
  private lastAt = -Infinity;
  private disabled = false;
  idle = false;

  reset(): void {
    this.reference = undefined;
    this.idle = false;
    this.lastAt = -Infinity;
  }

  observe(now: number, source: CanvasImageSource): void {
    if (this.disabled || now - this.lastAt < 450) return;
    try {
      if (!this.sample) {
        const tile = document.createElement("canvas");
        tile.width = 32;
        tile.height = 32;
        this.sample = tile.getContext("2d", { willReadFrequently: true }) ?? undefined;
      }
      if (!this.sample) throw new Error("No 2D context");
      this.sample.drawImage(source, 0, 0, 32, 32);
      this.compare(now, this.sample.getImageData(0, 0, 32, 32).data);
    } catch {
      this.disabled = true;
      this.reset();
    }
  }

  compare(now: number, pixels: Uint8ClampedArray): void {
    const previous = this.reference;
    let changed = !previous || now - this.lastAt > 1200;
    if (!changed && previous) {
      let count = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        const delta = Math.abs(pixels[i] - previous[i]) +
          Math.abs(pixels[i + 1] - previous[i + 1]) +
          Math.abs(pixels[i + 2] - previous[i + 2]);
        if (delta > 18 && ++count >= 5) { changed = true; break; }
      }
    }
    this.lastAt = now;
    if (changed) {
      this.reference = pixels;
      this.since = now;
    }
    this.idle = now - this.since >= 5000;
  }
}
