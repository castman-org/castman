/**
 * Low-latency WebCodecs AudioDecoder + WebAudio AudioContext player for
 * internal Android Opus audio packets streamed over `audioChannel`.
 */
export class OpusAudioPlayer {
  private ctx: AudioContext | null = null;
  private gainNode: GainNode | null = null;
  private decoder: AudioDecoder | null = null;
  private nextPlayTime = 0;
  private muted = false;
  private gestureHooked = false;
  private packetsReceived = 0;
  private framesDecoded = 0;
  private lastJitterMs: number | null = null;

  init(): void {
    this.release();
    if (!("AudioDecoder" in window)) {
      console.warn("[AudioPlayer] WebCodecs AudioDecoder not supported");
      return;
    }

    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;

    this.ctx = new AudioCtx({ sampleRate: 48_000, latencyHint: "interactive" });
    this.gainNode = this.ctx.createGain();
    this.gainNode.gain.value = this.muted ? 0 : 1;
    this.gainNode.connect(this.ctx.destination);
    this.nextPlayTime = 0;
    this.packetsReceived = 0;
    this.framesDecoded = 0;

    if (this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
      this.hookGestureUnlock();
    }

    this.decoder = new AudioDecoder({
      output: (audioData) => this.handleAudioData(audioData),
      error: (err) => {
        console.warn("[AudioPlayer] AudioDecoder error:", err);
        this.reconfigureDecoder();
      },
    });
    this.decoder.configure({
      codec: "opus",
      sampleRate: 48_000,
      numberOfChannels: 2,
    });
  }

  /**
   * Feeds `[8-byte BE ptsUs][raw RFC-6716 Opus bytes]` received from Android CastDaemon.
   */
  feedPacket(ptsAndOpus: Uint8Array): void {
    if (ptsAndOpus.length <= 8) return;
    if (!this.decoder || this.decoder.state !== "configured") {
      this.init();
      if (!this.decoder || this.decoder.state !== "configured") return;
    }

    if (this.ctx && this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }

    const view = new DataView(
      ptsAndOpus.buffer,
      ptsAndOpus.byteOffset,
      8,
    );
    const hi = view.getUint32(0, false);
    const lo = view.getUint32(4, false);
    const ptsUs = hi * 0x1_0000_0000 + lo;
    const opusData = ptsAndOpus.subarray(8);

    this.packetsReceived += 1;

    try {
      this.decoder.decode(
        new EncodedAudioChunk({
          type: "key",
          timestamp: ptsUs,
          data: opusData,
        }),
      );
    } catch {
      // Ignore malformed single Opus packet
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.gainNode && this.ctx) {
      this.gainNode.gain.setValueAtTime(muted ? 0 : 1, this.ctx.currentTime);
    }
    if (!muted && this.ctx && this.ctx.state === "suspended") {
      this.ctx.resume().catch(() => {});
    }
  }

  isMuted(): boolean {
    return this.muted;
  }

  getStats(): { packets: number; decoded: number; bufferMs: number | null } {
    return {
      packets: this.packetsReceived,
      decoded: this.framesDecoded,
      bufferMs: this.lastJitterMs,
    };
  }

  release(): void {
    if (this.decoder) {
      try {
        if (this.decoder.state !== "closed") this.decoder.close();
      } catch {
        // ignore
      }
      this.decoder = null;
    }
    if (this.ctx) {
      try {
        void this.ctx.close();
      } catch {
        // ignore
      }
      this.ctx = null;
      this.gainNode = null;
    }
    this.nextPlayTime = 0;
  }

  private handleAudioData(data: AudioData): void {
    try {
      if (!this.ctx || !this.gainNode) return;
      if (this.ctx.state === "suspended") {
        this.ctx.resume().catch(() => {});
        return;
      }

      const channels = Math.max(1, data.numberOfChannels);
      const frames = data.numberOfFrames;
      const sampleRate = data.sampleRate || 48_000;
      const audioBuf = this.ctx.createBuffer(channels, frames, sampleRate);
      const fmt = data.format || "f32-planar";

      if (fmt === "f32-planar") {
        for (let ch = 0; ch < channels; ch++) {
          const dst = audioBuf.getChannelData(ch);
          data.copyTo(dst, { planeIndex: ch, format: "f32-planar" });
        }
      } else if (fmt === "f32") {
        const interleaved = new Float32Array(frames * channels);
        data.copyTo(interleaved, { planeIndex: 0, format: "f32" });
        for (let ch = 0; ch < channels; ch++) {
          const dst = audioBuf.getChannelData(ch);
          for (let i = 0; i < frames; i++) {
            dst[i] = interleaved[i * channels + ch];
          }
        }
      } else if (fmt === "s16-planar") {
        const tmp = new Int16Array(frames);
        for (let ch = 0; ch < channels; ch++) {
          data.copyTo(tmp, { planeIndex: ch, format: "s16-planar" });
          const dst = audioBuf.getChannelData(ch);
          for (let i = 0; i < frames; i++) dst[i] = tmp[i] / 32768;
        }
      } else {
        // Fallback: s16 interleaved
        const tmp = new Int16Array(frames * channels);
        data.copyTo(tmp, { planeIndex: 0, format: "s16" });
        for (let ch = 0; ch < channels; ch++) {
          const dst = audioBuf.getChannelData(ch);
          for (let i = 0; i < frames; i++) {
            dst[i] = tmp[i * channels + ch] / 32768;
          }
        }
      }

      const now = this.ctx.currentTime;
      // Keep a tight 40ms jitter buffer; snap back if latency drifts beyond 220ms
      if (this.nextPlayTime < now + 0.005 || this.nextPlayTime > now + 0.22) {
        this.nextPlayTime = now + 0.04;
      }
      this.lastJitterMs = Math.round((this.nextPlayTime - now) * 1000);

      const src = this.ctx.createBufferSource();
      src.buffer = audioBuf;
      src.connect(this.gainNode);
      src.start(this.nextPlayTime);
      this.nextPlayTime += frames / sampleRate;
      this.framesDecoded += 1;
    } finally {
      data.close();
    }
  }

  private reconfigureDecoder(): void {
    try {
      if (this.decoder && this.decoder.state !== "closed") {
        this.decoder.close();
      }
      this.decoder = new AudioDecoder({
        output: (d) => this.handleAudioData(d),
        error: () => {},
      });
      this.decoder.configure({
        codec: "opus",
        sampleRate: 48_000,
        numberOfChannels: 2,
      });
    } catch {
      // ignore
    }
  }

  private hookGestureUnlock(): void {
    if (this.gestureHooked) return;
    this.gestureHooked = true;
    const events = ["pointerdown", "click", "touchstart", "keydown"];
    const unlock = () => {
      if (this.ctx && this.ctx.state === "suspended") {
        this.ctx.resume().then(() => {
          this.gestureHooked = false;
          events.forEach((e) => document.removeEventListener(e, unlock, true));
        }).catch(() => {});
      }
    };
    events.forEach((e) => document.addEventListener(e, unlock, true));
  }
}
