// Quiet periods can be intentional. Record evidence without triggering recovery.
export class VideoHealth {
  private since = 0;
  private lastDraw = 0;
  private lastRx = 0;
  private received = 0;
  private rendered = 0;
  private gaps = 0;
  private quiet = false;
  private first = true;
  private recovery?: { method: string; startedAt: number };

  recovering(method: string, now: number): void {
    this.recovery ??= { method, startedAt: now };
  }

  constructor(now: number) {
    this.since = this.lastDraw = now;
  }

  receive(now: number, gap = false): void {
    this.lastRx = now;
    this.received++;
    if (gap) this.gaps++;
  }

  draw(now: number) {
    const age = now - this.lastDraw;
    this.lastDraw = now;
    this.rendered++;
    const event = this.first ? "first draw" : this.quiet || age >= 4000 ? "draw resumed" : null;
    this.first = this.quiet = false;
    const recovery = this.recovery;
    this.recovery = undefined;
    if (event || recovery) return {
      ...this.report(now, event ?? "first draw after recovery"),
      waitMs: Math.round(age),
      method: recovery?.method,
      recoveryMs: recovery && Math.round(now - recovery.startedAt),
    };
  }

  sample(now: number) {
    if (!this.quiet && now - this.lastDraw >= 4000) {
      this.quiet = true;
      return this.report(now, "draw quiet");
    }
    if (now - this.since >= 60000) return this.report(now, "periodic");
  }

  private report(now: number, event: string) {
    const ms = now - this.since;
    const result = {
      event, sampleMs: Math.round(ms), received: this.received, rendered: this.rendered,
      gaps: this.gaps, receiveAgeMs: this.lastRx ? Math.round(now - this.lastRx) : null,
      drawAgeMs: Math.round(now - this.lastDraw),
    };
    this.since = now;
    this.received = this.rendered = this.gaps = 0;
    return result;
  }
}
