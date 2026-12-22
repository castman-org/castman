import { createFile, DataStream, MP4BoxBuffer, type Movie, type Sample, type Track } from "mp4box";
import {
  demuxFmp4Segment,
  demuxTsSegment,
  findMp4MoovBox,
  normalizeSegmentTimestamps,
  parseHlsManifest,
  type DemuxedSegment,
  type HlsManifest,
} from "../hlsTs.ts";
import {
  clampSeekSeconds,
  clampVolume,
  formatDlnaBadge,
  formatDlnaStatePayload,
  formatDlnaTime,
  type DlnaBadgeKind,
} from "./dlnaUiHelpers.ts";

const BLOCK = 512 * 1024;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

class Blocks {
  size = 0;
  requests = 0;
  offset = 0;
  kind = "";
  private pages = new Map<number, Promise<Uint8Array<ArrayBuffer>>>();
  private tail = Promise.resolve();
  private pending?: {
    offset: number;
    data: Uint8Array<ArrayBuffer>;
    used: number;
    resolve: (data: Uint8Array<ArrayBuffer>) => void;
    reject: (err: Error) => void;
  };

  constructor(private dc: RTCDataChannel) {}

  setKnownSize(size: number) {
    if (Number.isFinite(size) && size > 0) this.size = size;
  }

  receive(message: string | ArrayBuffer) {
    const p = this.pending;
    if (!p) throw Error("意外的数据块");
    if (message instanceof ArrayBuffer) {
      p.data.set(new Uint8Array(message), p.used);
      p.used += message.byteLength;
      return;
    }
    const [tag, offset, count, size, kind] = message.split(" ");
    if (
      tag !== "block" ||
      +offset !== p.offset ||
      +count !== p.used ||
      +count !== Math.min(BLOCK, +size - p.offset) ||
      (this.size && this.size !== +size) ||
      !["206", "local"].includes(kind)
    ) {
      throw Error("分段校验失败");
    }
    this.size = +size;
    this.offset = +offset;
    this.kind = kind;
    this.requests++;
    this.pending = undefined;
    p.resolve(p.data.subarray(0, p.used));
  }

  cancel() {
    this.pending?.reject(Error("读取中止"));
    this.pending = undefined;
  }

  page(offset: number) {
    let data = this.pages.get(offset);
    this.pages.delete(offset);
    if (!data) {
      data = this.tail.then(
        () =>
          new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
            if (this.dc.readyState !== "open") {
              reject(Error("通道已关闭"));
              return;
            }
            this.pending = { offset, data: new Uint8Array(BLOCK), used: 0, resolve, reject };
            this.dc.send("read " + offset);
          }),
      );
      this.tail = data.then(
        () => {},
        () => {},
      );
    }
    this.pages.set(offset, data);
    if (this.pages.size > 12) this.pages.delete(this.pages.keys().next().value!);
    return data;
  }

  async readSlice(offset: number, length: number): Promise<Uint8Array> {
    const out = new Uint8Array(length);
    for (let n = 0; n < length; ) {
      const pos = offset + n;
      const data = await this.page(pos - (pos % BLOCK));
      const part = data.subarray(pos % BLOCK, (pos % BLOCK) + length - n);
      if (!part.length) break;
      out.set(part, n);
      n += part.length;
    }
    return out;
  }

  async sample(s: Sample) {
    if (s.offset < 0 || s.offset + s.size > this.size || s.size > 4 * BLOCK) {
      throw Error("样本越界");
    }
    return this.readSlice(s.offset, s.size);
  }
}

class Segments {
  requests = 0;
  offset = 0;
  kind = "";
  private cache = new Map<string, Promise<Uint8Array>>();
  private tail = Promise.resolve();
  private pending?: {
    key: string;
    chunks: Uint8Array[];
    used: number;
    resolve: (data: Uint8Array) => void;
    reject: (err: Error) => void;
  };

  constructor(private dc: RTCDataChannel) {}

  receive(message: string | ArrayBuffer) {
    const p = this.pending;
    if (!p) throw Error("意外的分片数据");
    if (message instanceof ArrayBuffer) {
      const chunk = new Uint8Array(message);
      p.chunks.push(chunk);
      p.used += chunk.byteLength;
      return;
    }
    const [tag, key, count, kind] = message.split(" ");
    if (
      tag !== "seg-end" ||
      key !== p.key ||
      +count !== p.used ||
      !["206", "http", "local"].includes(kind)
    ) {
      throw Error("分片校验失败");
    }
    const out = new Uint8Array(p.used);
    let pos = 0;
    for (const c of p.chunks) {
      out.set(c, pos);
      pos += c.byteLength;
    }
    this.kind = kind;
    this.requests++;
    if (key !== "init") this.offset = Number(key) + 1;
    this.pending = undefined;
    p.resolve(out);
  }

  cancel() {
    this.pending?.reject(Error("分片读取中止"));
    this.pending = undefined;
  }

  get(key: string): Promise<Uint8Array> {
    let hit = this.cache.get(key);
    this.cache.delete(key);
    if (!hit) {
      hit = this.tail.then(
        () =>
          new Promise<Uint8Array>((resolve, reject) => {
            if (this.dc.readyState !== "open") {
              reject(Error("通道已关闭"));
              return;
            }
            this.pending = { key, chunks: [], used: 0, resolve, reject };
            this.dc.send("seg " + key);
          }),
      );
      this.tail = hit.then(
        () => {},
        () => {},
      );
    }
    this.cache.set(key, hit);
    if (key !== "init" && this.cache.size > 5) {
      for (const k of this.cache.keys()) {
        if (k !== "init") {
          this.cache.delete(k);
          break;
        }
      }
    }
    return hit;
  }
}

async function inspectMp4(blocks: Blocks) {
  const file = createFile();
  let info: Movie | undefined;
  file.onReady = (movie) => {
    info = movie;
  };
  const block0 = await blocks.page(0);
  file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(block0.slice().buffer, 0));

  if (!info && blocks.size > BLOCK) {
    const moov = await findMp4MoovBox((off, len) => blocks.readSlice(off, len), blocks.size);
    if (moov && moov.size <= 32 * 1024 * 1024) {
      const startPage = Math.floor(moov.offset / BLOCK) * BLOCK;
      const endPage = Math.floor((moov.offset + moov.size - 1) / BLOCK) * BLOCK;
      for (let page = startPage; !info && page <= endPage; page += BLOCK) {
        if (page === 0) continue;
        const data = await blocks.page(page);
        file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(data.slice().buffer, page));
      }
      if (!info) file.flush();
    }
  }

  for (let offset = BLOCK; !info && offset < 8 * BLOCK; offset += BLOCK) {
    if (offset >= blocks.size) break;
    const data = await blocks.page(offset);
    file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(data.slice().buffer, offset));
  }

  const movie = info as Movie | undefined;
  const v = movie?.videoTracks[0];
  const a = movie?.audioTracks[0];
  if (!v || !a?.audio || !v.codec.startsWith("avc") || !a.codec.startsWith("mp4a.40.")) {
    throw Error("需要 H.264 + AAC MP4");
  }
  const entry = (t: Track) => file.getTrackById(t.id).mdia.minf.stbl.stsd.entries[0];
  const stream = new DataStream();
  (entry(v) as unknown as { avcC: { write(out: DataStream): void } }).avcC.write(stream);
  type Descriptor = { findDescriptor(tag: number): Descriptor; data: Uint8Array };
  const esds = (entry(a) as unknown as { esds: { esd: Descriptor } }).esds;
  const asc = esds.esd.findDescriptor(4).findDescriptor(5).data.slice();
  const samples = (track: Track) => {
    const edit = track.edits?.find((e) => e.media_time >= 0);
    const delay = (track.edits ?? [])
      .filter((e) => e.media_time < 0)
      .reduce((t, e) => t + e.segment_duration / track.movie_timescale, 0);
    return file.getTrackSamplesInfo(track.id).map((s) => ({
      s,
      time: delay + (s.cts - (edit?.media_time ?? 0)) / s.timescale,
    }));
  };
  return {
    kind: "mp4" as const,
    video: samples(v),
    audio: samples(a),
    duration: v.movie_duration / v.movie_timescale,
    vc: { codec: v.codec, description: stream.buffer.slice(8), optimizeForLatency: true },
    ac: {
      codec: a.codec,
      sampleRate: a.audio.sample_rate,
      numberOfChannels: a.audio.channel_count,
      description: asc,
    },
    label: `${v.video!.width}×${v.video!.height} · ${a.codec}`,
  };
}

type Mp4Media = Awaited<ReturnType<typeof inspectMp4>>;
type ActiveMedia =
  | Mp4Media
  | { kind: "hls"; manifest: HlsManifest; label: string; duration: number };

const PLAY_ICON_SVG =
  '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>';
const PAUSE_ICON_SVG =
  '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>';
const VOL_ON_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>';
const VOL_MUTE_SVG =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>';

export interface DlnaStageController {
  attachChannel: (channel: RTCDataChannel, onStop?: () => void) => void;
  pause: () => Promise<void>;
  stop: () => void;
  destroy: () => void;
  isActive: () => boolean;
}

export function createDlnaStageController(stageEl: HTMLElement): DlnaStageController {
  const q = <T extends HTMLElement>(id: string): T =>
    stageEl.querySelector<T>(`#${id}`)!;

  const canvas = q<HTMLCanvasElement>("dlna-canvas");
  const ctx = canvas.getContext("2d")!;
  const overlayEl = q<HTMLElement>("dlna-overlay");
  const overlayTextEl = q<HTMLElement>("dlna-overlay-text");
  const btnAudioUnlock = q<HTMLButtonElement>("btn-dlna-audio-unlock");
  const badgeEl = q<HTMLElement>("dlna-badge");
  const badgeTextEl = q<HTMLElement>("dlna-badge-text");
  const titleEl = q<HTMLElement>("dlna-title");
  const metaEl = q<HTMLElement>("dlna-meta");
  const timeEl = q<HTMLElement>("dlna-time");
  const seekEl = q<HTMLInputElement>("dlna-seek");
  const btnPlay = q<HTMLButtonElement>("btn-dlna-play");
  const btnPlayIcon = q<HTMLElement>("dlna-play-icon");
  const btnPlayText = q<HTMLElement>("dlna-play-text");
  const btnBack15 = q<HTMLButtonElement>("btn-dlna-back15");
  const btnFwd15 = q<HTMLButtonElement>("btn-dlna-fwd15");
  const btnMute = q<HTMLButtonElement>("btn-dlna-mute");
  const volSlider = q<HTMLInputElement>("dlna-volume");

  let activeDc: RTCDataChannel | null = null;
  let blocks: Blocks | null = null;
  let segments: Segments | null = null;
  let media: ActiveMedia | undefined;
  let generation = 0;
  let paused = true;
  let stopped = true;
  let playMode: "play" | "pause" | "resume" | "replay" = "play";
  let badgeKind: DlnaBadgeKind = "idle";
  let currentTransportState: "PLAYING" | "PAUSED_PLAYBACK" | "STOPPED" | "TRANSITIONING" = "STOPPED";
  let requested: boolean | undefined;
  let context: AudioContext | undefined;
  let gainNode: GainNode | undefined;
  let mediaTitle = "";
  let position = 0;
  let lastSentState = "";
  let volume = 100;
  let muted = false;
  let hlsParts: string[] = [];
  let lastDrawnCount = 0;
  let lastPeak = 0;

  function setPlayButtonMode(mode: "play" | "pause" | "resume" | "replay"): void {
    playMode = mode;
    if (mode === "pause") {
      btnPlayIcon.innerHTML = PAUSE_ICON_SVG;
      btnPlayText.textContent = "暂停";
    } else {
      btnPlayIcon.innerHTML = PLAY_ICON_SVG;
      btnPlayText.textContent =
        mode === "resume" ? "继续" : mode === "replay" ? "重播" : "播放";
    }
  }

  function updateRangeFill(input: HTMLInputElement, cssVar: string, pct: number): void {
    const clamped = Math.max(0, Math.min(100, pct));
    input.style.setProperty(cssVar, `${clamped.toFixed(2)}%`);
  }

  function syncSeekUi(pos: number, dur: number): void {
    if (!seekEl.matches(":active")) {
      seekEl.value = String(pos);
    }
    const pct = dur > 0 ? (pos / dur) * 100 : 0;
    updateRangeFill(seekEl, "--seek-pct", pct);
    timeEl.textContent = `${formatDlnaTime(pos)} / ${formatDlnaTime(dur)}`;
  }

  function syncBadge(): void {
    badgeTextEl.textContent = formatDlnaBadge(badgeKind, currentTransportState);
    badgeEl.classList.toggle("is-playing", currentTransportState === "PLAYING");
    badgeEl.classList.toggle("is-paused", currentTransportState === "PAUSED_PLAYBACK");
    badgeEl.classList.toggle("is-stopped", badgeKind === "stopped" || badgeKind === "idle");
    badgeEl.classList.toggle("is-error", badgeKind === "error");
  }

  function showOverlay(text: string | null, showUnlock = false): void {
    if (!text && !showUnlock) {
      overlayEl.style.display = "none";
      btnAudioUnlock.style.display = "none";
      return;
    }
    overlayTextEl.textContent = text ?? "";
    overlayTextEl.style.display = text ? "block" : "none";
    btnAudioUnlock.style.display = showUnlock ? "inline-flex" : "none";
    overlayEl.style.display = "flex";
  }

  function setControlsDisabled(disabled: boolean): void {
    btnPlay.disabled = disabled;
    btnBack15.disabled = disabled;
    btnFwd15.disabled = disabled;
    seekEl.disabled = disabled;
    btnMute.disabled = disabled;
    volSlider.disabled = disabled;
  }

  function applyGain(): void {
    if (gainNode) {
      gainNode.gain.value = muted ? 0 : volume / 100;
    }
  }

  function updateMetricsDataset(extra?: Partial<{
    id: number;
    pos: number;
    duration: number;
    drawn: number;
    dropped: number;
    fps: number;
    peak: number;
    gaps: number;
    audioCount: number;
    p95: number;
    maxError: number;
    last: number;
    kind: string;
    requests: number;
    offset: number;
  }>): void {
    const duration = extra?.duration ?? media?.duration ?? 0;
    const pos = extra?.pos ?? position;
    const reader = media?.kind === "hls" ? segments : blocks;
    const metrics = {
      id: extra?.id ?? generation,
      pos,
      duration,
      drawn: extra?.drawn ?? lastDrawnCount,
      dropped: extra?.dropped ?? 0,
      fps: extra?.fps ?? 0,
      peak: extra?.peak ?? lastPeak,
      gaps: extra?.gaps ?? 0,
      audioCount: extra?.audioCount ?? 0,
      p95: extra?.p95 ?? 0,
      maxError: extra?.maxError ?? 0,
      last: extra?.last ?? -1,
      kind: extra?.kind ?? (reader?.kind || (media?.kind ?? "")),
      requests: extra?.requests ?? (reader?.requests ?? 0),
      offset: extra?.offset ?? (reader?.offset ?? 0),
      volume,
      muted,
      state: currentTransportState,
    };
    stageEl.dataset.metrics = JSON.stringify(metrics);
  }

  function publishVolume(): void {
    if (!activeDc || activeDc.readyState !== "open") return;
    activeDc.send(`vol ${volume} ${muted ? 1 : 0}`);
  }

  function setAudioState(nextVol: number, nextMuted: boolean, notify = false): void {
    volume = clampVolume(nextVol);
    muted = nextMuted;
    volSlider.value = String(volume);
    updateRangeFill(volSlider, "--vol-pct", muted ? 0 : volume);
    btnMute.innerHTML = muted ? VOL_MUTE_SVG : VOL_ON_SVG;
    btnMute.setAttribute("aria-label", muted ? "取消静音" : "静音");
    btnMute.setAttribute("aria-pressed", muted ? "true" : "false");
    btnMute.classList.toggle("muted", muted);
    applyGain();
    updateMetricsDataset();
    if (notify) publishVolume();
  }

  function publishState(
    state: "PLAYING" | "PAUSED_PLAYBACK" | "STOPPED" | "TRANSITIONING",
    pos = position,
  ): void {
    position = pos;
    currentTransportState = state;
    syncBadge();
    if (!activeDc || activeDc.readyState !== "open") return;
    const payload = formatDlnaStatePayload(state, pos, media?.duration ?? 0);
    if (lastSentState !== payload) {
      activeDc.send(payload);
      lastSentState = payload;
    }
  }

  function teardownPlayback(): void {
    generation++;
    blocks?.cancel();
    segments?.cancel();
    blocks = null;
    segments = null;
    media = undefined;
    requested = undefined;
    hlsParts = [];
    lastSentState = "";
    paused = true;
    stopped = true;
    void context?.close();
    context = undefined;
    gainNode = undefined;
  }

  function detachCurrentChannel(): void {
    const dc = activeDc;
    activeDc = null;
    if (dc) {
      try {
        dc.onopen = null;
        dc.onmessage = null;
        dc.onclose = null;
        if (dc.readyState !== "closed") {
          dc.close();
        }
      } catch {
        // ignore channel cleanup errors
      }
    }
  }

  let onStopped: (() => void) | undefined;

  function finishSession(reason?: string, isError = false): void {
    try {
      publishState("STOPPED", 0);
    } catch {
      // The channel can close while sending the final state.
    }
    teardownPlayback();
    detachCurrentChannel();
    setControlsDisabled(true);
    setPlayButtonMode("play");
    badgeKind = isError ? "error" : "stopped";
    currentTransportState = "STOPPED";
    syncBadge();
    syncSeekUi(0, 0);
    seekEl.max = "0";
    if (isError && reason) {
      metaEl.textContent = reason;
      showOverlay(reason, false);
    } else {
      metaEl.textContent = reason || "已停止 · 可在手机端重新投播或切回镜像";
      showOverlay("已停止 · 可在手机端重新投播或切回镜像", false);
    }
    updateMetricsDataset({ pos: 0, duration: 0, drawn: lastDrawnCount, peak: lastPeak });
    if (!isError) onStopped?.();
  }

  async function start(target: number): Promise<void> {
    const activeMedia = media;
    if (!activeMedia) return;
    const id = ++generation;
    const live = () => id === generation && !stopped;
    let ad: AudioDecoder | undefined;
    let vd: VideoDecoder | undefined;
    try {
      publishState(paused ? "PAUSED_PLAYBACK" : "TRANSITIONING", target);
      void context?.close();
      const clock = (context = new AudioContext());
      const gain = (gainNode = clock.createGain());
      applyGain();
      const analyser = clock.createAnalyser();
      gain.connect(analyser);
      analyser.connect(clock.destination);
      const signal = new Float32Array(analyser.fftSize);
      let fatal = "";
      const errors: number[] = [];
      let submittedAt = -Infinity;
      let peak = lastPeak;
      let drawn = 0;
      let dropped = 0;
      let audioCount = 0;
      let maxError = 0;
      let first = -1;
      let last = -1;
      let origin = 0;
      let audioEnd = 0;
      let gaps = 0;

      const onCodecError = (e: DOMException) => {
        if (live()) fatal = e.name || "CodecError";
      };

      ad = new AudioDecoder({
        error: onCodecError,
        output(data) {
          try {
            if (!live()) return;
            const buf = clock.createBuffer(
              data.numberOfChannels,
              data.numberOfFrames,
              data.sampleRate,
            );
            for (let i = 0; i < data.numberOfChannels; i++) {
              data.copyTo(buf.getChannelData(i), { format: "f32-planar", planeIndex: i });
            }
            const when = origin + data.timestamp / 1e6;
            const trim = Math.max(0, clock.currentTime - when, origin + target - when);
            if (trim >= buf.duration) return;
            const node = clock.createBufferSource();
            node.buffer = buf;
            node.connect(gain);
            node.start(when + trim, trim);
            audioCount++;
            audioEnd = when + buf.duration;
          } finally {
            data.close();
          }
        },
      });

      vd = new VideoDecoder({
        error: onCodecError,
        output(frame) {
          try {
            if (!live()) return;
            const pts = frame.timestamp / 1e6;
            last = pts;
            submittedAt = -Infinity;
            if (pts < target - 0.001) return;
            if (first < 0) origin = clock.currentTime + 0.025 - pts;
            const delta = clock.currentTime - origin - pts;
            if (delta > 0.1) {
              dropped++;
              return;
            }
            if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
              canvas.width = frame.displayWidth;
              canvas.height = frame.displayHeight;
            }
            ctx.drawImage(frame, 0, 0);
            if (first < 0) first = clock.currentTime;
            drawn++;
            lastDrawnCount = drawn;
            maxError = Math.max(maxError, Math.abs(delta));
            errors[(drawn - 1) % 600] = Math.abs(delta);
          } finally {
            frame.close();
          }
        },
      });

      if (paused) {
        await clock.suspend();
        showOverlay("已暂停", false);
      } else {
        await clock.resume().catch(() => {});
        if ((clock.state as string) === "suspended") {
          showOverlay("浏览器需要轻触屏幕后才允许播放声音", true);
        } else {
          showOverlay("正在缓冲…", false);
        }
      }

      if (activeMedia.kind === "mp4") {
        const reader = blocks;
        if (!reader) return;
        const { video, audio, vc, ac, duration } = activeMedia;
        let vi = 0;
        for (let i = 0; i < video.length && video[i].time <= target; i++) {
          if (video[i].s.is_sync) vi = i;
        }
        let ai = 0;
        while (ai + 1 < audio.length && audio[ai + 1].time <= target) ai++;
        ad.configure(ac);
        vd.configure(vc);

        const end = Math.min(duration, target + 1.5);
        for (const [track, index] of [
          [video, vi],
          [audio, ai],
        ] as const) {
          let prev = -1;
          for (let i = index; i < track.length; i++) {
            const { s, time } = track[i];
            if (time > end || !live()) break;
            const page = Math.floor(s.offset / BLOCK) * BLOCK;
            if (page !== prev) await reader.page(page);
            prev = page;
          }
        }
        if (!live()) return;
        const anchor = clock.currentTime;
        let nextReport = 0;
        const interval = duration / Math.max(1, video.length);
        while (live()) {
          if (fatal) throw Error(fatal);
          if (paused) {
            updateMetricsDataset({ id, pos: position, duration, drawn, dropped, peak, gaps, audioCount, last });
            await sleep(25);
            continue;
          }
          if (first < 0 && clock.currentTime - anchor > 10) throw Error("首帧解码超时");
          const now = first < 0 ? target : clock.currentTime - origin;
          if (audioEnd && audioEnd < clock.currentTime && ai < audio.length) {
            gaps++;
            audioEnd = 0;
          }
          while (
            first >= 0 &&
            ai < audio.length &&
            audio[ai].time < now + 1 &&
            ad.decodeQueueSize < 64
          ) {
            const { s, time } = audio[ai++];
            const data = await reader.sample(s);
            if (!live()) return;
            ad.decode(
              new EncodedAudioChunk({ type: "key", timestamp: Math.round(time * 1e6), data }),
            );
          }
          const preroll = last < target && video[vi]?.time < target;
          const needFrame =
            now >= target && (last < target || last + interval <= now + 0.004);
          if (
            vi < video.length &&
            vd.decodeQueueSize < 3 &&
            (preroll || (needFrame && performance.now() - submittedAt >= 12))
          ) {
            const { s, time } = video[vi++];
            const data = await reader.sample(s);
            if (!live()) return;
            submittedAt = performance.now();
            vd.decode(
              new EncodedVideoChunk({
                type: s.is_sync ? "key" : "delta",
                timestamp: Math.round(time * 1e6),
                data,
              }),
            );
            if (vi === video.length) await vd.flush();
          }
          if (first >= 0 && (clock.currentTime >= nextReport || now >= duration)) {
            nextReport = clock.currentTime + 0.1;
            analyser.getFloatTimeDomainData(signal);
            for (const x of signal) peak = Math.max(peak, Math.abs(x));
            lastPeak = peak;
            const pos = Math.min(duration, Math.max(target, now));
            if (paused || !live()) continue;
            if ((clock.state as string) === "suspended") {
              showOverlay("音频已静音等待授权", true);
            } else {
              showOverlay(null, false);
            }
            publishState("PLAYING", pos);
            syncSeekUi(pos, duration);
            const fps = (drawn - 1) / Math.max(0.01, clock.currentTime - first);
            const sorted = errors.slice(-600).sort((a, b) => a - b);
            const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
            metaEl.textContent = `${activeMedia.label} · ${fps.toFixed(0)} fps · 局域网直传`;
            updateMetricsDataset({
              id,
              pos,
              duration,
              drawn,
              dropped,
              fps,
              peak,
              gaps,
              audioCount,
              p95,
              maxError,
              last,
              kind: reader.kind || "mp4",
              requests: reader.requests,
              offset: reader.offset,
            });
          }
          if (now >= duration) {
            await ad.flush();
            if (live()) {
              publishState("STOPPED", duration);
              setPlayButtonMode("replay");
              paused = true;
              await clock.suspend();
              showOverlay("播放完成 · 点击重播", false);
              updateMetricsDataset({ id, pos: duration, duration, drawn, dropped, peak, gaps, audioCount, last });
            }
            break;
          }
          await sleep(3);
        }
      } else {
        const segReader = segments;
        if (!segReader) return;
        const { manifest } = activeMedia;
        const duration = manifest.duration;
        const initBytes = manifest.init ? await segReader.get("init") : undefined;
        if (!live()) return;

        let segIdx = manifest.segments.findIndex((s) => s.t + s.d > target);
        if (segIdx < 0) segIdx = Math.max(0, manifest.segments.length - 1);

        const loadDemuxed = async (idx: number): Promise<DemuxedSegment> => {
          const segMeta = manifest.segments[idx];
          const raw = await segReader.get(String(segMeta.i));
          const parsed = initBytes ? demuxFmp4Segment(initBytes, raw) : demuxTsSegment(raw);
          return normalizeSegmentTimestamps(parsed, segMeta.t);
        };

        const loadedSeg = await loadDemuxed(segIdx);
        if (!live()) return;
        if (!loadedSeg.vc || !loadedSeg.ac) throw Error("HLS 缺少 H.264/AAC 轨道");
        let currentVcCodec = loadedSeg.vc.codec;
        let currentAcCodec = loadedSeg.ac.codec;
        ad.configure(loadedSeg.ac);
        vd.configure(loadedSeg.vc);

        let vQueue = loadedSeg.video;
        let aQueue = loadedSeg.audio;
        let vi = 0;
        for (let i = 0; i < vQueue.length && vQueue[i].time <= target; i++) {
          if (vQueue[i].key) vi = i;
        }
        let ai = 0;
        while (ai + 1 < aQueue.length && aQueue[ai + 1].time <= target) ai++;

        let nextSegIdx = segIdx + 1;
        let prefetching: Promise<DemuxedSegment> | undefined;
        let flushed = false;
        const anchor = clock.currentTime;
        let nextReport = 0;

        while (live()) {
          if (fatal) throw Error(fatal);
          if (paused) {
            updateMetricsDataset({ id, pos: position, duration, drawn, dropped, peak, gaps, audioCount, last });
            await sleep(25);
            continue;
          }
          if (first < 0 && clock.currentTime - anchor > 10) throw Error("首帧解码超时");
          const now = first < 0 ? target : clock.currentTime - origin;

          if (
            nextSegIdx < manifest.segments.length &&
            !prefetching &&
            (vi + 12 >= vQueue.length || ai + 24 >= aQueue.length)
          ) {
            prefetching = loadDemuxed(nextSegIdx);
            // Cancellation can reject before the current tracks drain. Await below
            // still propagates failures for the active playback.
            void prefetching.catch(() => {});
          }
          if (prefetching && vi >= vQueue.length && ai >= aQueue.length) {
            const nextData = await prefetching;
            prefetching = undefined;
            if (!live()) return;
            if (nextData.vc && nextData.vc.codec !== currentVcCodec) {
              currentVcCodec = nextData.vc.codec;
              vd.configure(nextData.vc);
            }
            if (nextData.ac && nextData.ac.codec !== currentAcCodec) {
              currentAcCodec = nextData.ac.codec;
              ad.configure(nextData.ac);
            }
            // Both tracks have drained. Release the previous segment.
            vQueue = nextData.video;
            aQueue = nextData.audio;
            vi = ai = 0;
            nextSegIdx++;
          }

          if (
            audioEnd &&
            audioEnd < clock.currentTime &&
            (ai < aQueue.length || nextSegIdx < manifest.segments.length)
          ) {
            gaps++;
            audioEnd = 0;
          }
          while (
            first >= 0 &&
            ai < aQueue.length &&
            aQueue[ai].time < now + 1 &&
            ad.decodeQueueSize < 64
          ) {
            const sample = aQueue[ai++];
            ad.decode(
              new EncodedAudioChunk({
                type: "key",
                timestamp: Math.round(sample.time * 1e6),
                data: sample.data,
              }),
            );
          }
          const curInterval =
            vQueue.length > 1
              ? Math.max(0.01, (vQueue[vQueue.length - 1].time - vQueue[0].time) / vQueue.length)
              : 0.033;
          const preroll = last < target && vQueue[vi]?.time < target;
          const needFrame =
            now >= target && (last < target || last + curInterval <= now + 0.004);
          if (
            vi < vQueue.length &&
            vd.decodeQueueSize < 3 &&
            (preroll || (needFrame && performance.now() - submittedAt >= 12))
          ) {
            const sample = vQueue[vi++];
            submittedAt = performance.now();
            vd.decode(
              new EncodedVideoChunk({
                type: sample.key ? "key" : "delta",
                timestamp: Math.round(sample.time * 1e6),
                data: sample.data,
              }),
            );
          }
          if (!flushed && nextSegIdx >= manifest.segments.length && vi === vQueue.length) {
            flushed = true;
            await vd.flush();
          }

          if (first >= 0 && (clock.currentTime >= nextReport || now >= duration)) {
            nextReport = clock.currentTime + 0.1;
            analyser.getFloatTimeDomainData(signal);
            for (const x of signal) peak = Math.max(peak, Math.abs(x));
            lastPeak = peak;
            const pos = Math.min(duration, Math.max(target, now));
            if (paused || !live()) continue;
            if ((clock.state as string) === "suspended") {
              showOverlay("音频已静音等待授权", true);
            } else {
              showOverlay(null, false);
            }
            publishState("PLAYING", pos);
            syncSeekUi(pos, duration);
            const fps = (drawn - 1) / Math.max(0.01, clock.currentTime - first);
            const sorted = errors.slice(-600).sort((a, b) => a - b);
            const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
            metaEl.textContent = `${activeMedia.label} · ${fps.toFixed(0)} fps · 局域网直传`;
            updateMetricsDataset({
              id,
              pos,
              duration,
              drawn,
              dropped,
              fps,
              peak,
              gaps,
              audioCount,
              p95,
              maxError,
              last,
              kind: segReader.kind || "hls",
              requests: segReader.requests,
              offset: segReader.offset,
            });
          }
          if (
            now >= duration &&
            nextSegIdx >= manifest.segments.length &&
            ai >= aQueue.length &&
            vi >= vQueue.length
          ) {
            await ad.flush();
            if (live()) {
              publishState("STOPPED", duration);
              setPlayButtonMode("replay");
              paused = true;
              await clock.suspend();
              showOverlay("播放完成 · 点击重播", false);
              updateMetricsDataset({ id, pos: duration, duration, drawn, dropped, peak, gaps, audioCount, last });
            }
            break;
          }
          await sleep(3);
        }
      }
    } catch (e) {
      if (live()) {
        finishSession(e instanceof Error ? `播放失败 · ${e.message}` : "播放失败 · 解码异常", true);
      }
    } finally {
      if (vd && vd.state !== "closed") vd.close();
      if (ad && ad.state !== "closed") ad.close();
    }
  }

  async function setPlaying(play: boolean): Promise<void> {
    requested = play;
    if (stopped || !media) return;
    if (!context || playMode === "replay") {
      if (!play) return;
      if (playMode === "replay") position = 0;
      paused = false;
      setPlayButtonMode("pause");
      seekEl.disabled = false;
      void start(position);
    } else if (paused === play) {
      paused = !play;
      const active = context;
      if (paused) await active.suspend();
      else await active.resume().catch(() => {});
      if (stopped || active !== context || paused === play) return;
      setPlayButtonMode(paused ? "resume" : "pause");
      if (!paused && (active.state as string) === "suspended") {
        showOverlay("浏览器需要轻触屏幕后才允许播放声音", true);
      } else if (paused) {
        showOverlay("已暂停", false);
      } else {
        showOverlay(null, false);
      }
      publishState(paused ? "PAUSED_PLAYBACK" : "PLAYING");
      updateMetricsDataset();
    }
  }

  function seek(value: number): void {
    if (!Number.isFinite(value)) return;
    if (!media) {
      // Keep the last target until metadata arrives. attachChannel resets it.
      position = value;
      return;
    }
    position = clampSeekSeconds(value, media.duration);
    syncSeekUi(position, media.duration);
    if (!context) return;
    if (playMode === "replay") setPlayButtonMode("resume");
    void start(position);
  }

  async function mediaReady(): Promise<void> {
    // A queued Play must not look like a terminal Stop to polling controllers.
    if (requested) return setPlaying(true);
    publishState(requested === false ? "PAUSED_PLAYBACK" : "STOPPED", position);
    showOverlay("视频已就绪 · 点击播放", false);
  }

  async function initHlsManifest(rawJson: string): Promise<void> {
    if (!activeDc) return;
    segments = new Segments(activeDc);
    const manifest = parseHlsManifest(rawJson);
    if (mediaTitle === "" && manifest.title) {
      mediaTitle = manifest.title;
    }
    titleEl.textContent = mediaTitle || "手机投屏视频";
    badgeKind = "hls";
    media = {
      kind: "hls",
      manifest,
      label: `HLS · ${manifest.segments.length} 分片`,
      duration: manifest.duration,
    };
    metaEl.textContent = `${media.label} · 局域网直传`;
    seekEl.max = String(media.duration);
    syncSeekUi(position, media.duration);
    if (stopped) return;
    setControlsDisabled(false);
    seek(position);
    await mediaReady();
    updateMetricsDataset();
  }

  btnPlay.addEventListener("click", () => {
    void setPlaying(paused);
  });
  btnBack15.addEventListener("click", () => {
    if (media) seek(position - 15);
  });
  btnFwd15.addEventListener("click", () => {
    if (media) seek(position + 15);
  });
  seekEl.addEventListener("input", () => {
    const val = Number(seekEl.value);
    if (media && Number.isFinite(val)) {
      updateRangeFill(seekEl, "--seek-pct", media.duration > 0 ? (val / media.duration) * 100 : 0);
      timeEl.textContent = `${formatDlnaTime(val)} / ${formatDlnaTime(media.duration)}`;
    }
  });
  seekEl.addEventListener("change", () => {
    seek(Number(seekEl.value));
  });
  btnMute.addEventListener("click", () => {
    setAudioState(volume, !muted, true);
  });
  volSlider.addEventListener("input", () => {
    setAudioState(Number(volSlider.value), muted, true);
  });
  btnAudioUnlock.addEventListener("click", () => {
    const active = context;
    if (!active) return;
    void active.resume().then(() => {
      if ((active.state as string) === "running" && !paused && !stopped) {
        showOverlay(null, false);
      }
    });
  });

  setControlsDisabled(true);
  setAudioState(100, false, false);
  syncBadge();
  syncSeekUi(0, 0);
  updateMetricsDataset();

  return {
    attachChannel(channel: RTCDataChannel, onStop?: () => void): void {
      onStopped = onStop;
      teardownPlayback();
      detachCurrentChannel();

      activeDc = channel;
      channel.binaryType = "arraybuffer";
      stopped = false;
      paused = true;
      position = 0;
      lastDrawnCount = 0;
      lastPeak = 0;
      mediaTitle = "";
      badgeKind = "loading";
      currentTransportState = "STOPPED";
      blocks = new Blocks(channel);
      segments = null;

      setControlsDisabled(true);
      setPlayButtonMode("play");
      titleEl.textContent = "正在载入投屏视频…";
      metaEl.textContent = "等待手机端同步媒体信息";
      syncBadge();
      syncSeekUi(0, 0);
      showOverlay("正在连接手机视频流…", false);
      updateMetricsDataset({ pos: 0, duration: 0, drawn: 0, peak: 0 });

      const currentBlocks = blocks;

      channel.onclose = () => {
        if (activeDc !== channel) return;
        finishSession("已停止 · 可在手机端重新投播或切回镜像");
      };

      channel.onmessage = async ({ data }) => {
        if (activeDc !== channel || stopped) return;
        try {
          if (typeof data === "string" && data.startsWith("title ")) {
            mediaTitle = data.slice(6).trim();
            titleEl.textContent = mediaTitle || "手机投屏视频";
          } else if (typeof data === "string" && data.startsWith("size ")) {
            currentBlocks.setKnownSize(Number(data.slice(5)));
          } else if (typeof data === "string" && data.startsWith("hls ")) {
            hlsParts = [];
            await initHlsManifest(data.slice(4));
          } else if (typeof data === "string" && data.startsWith("hls-part ")) {
            hlsParts.push(data.slice(9));
          } else if (typeof data === "string" && data.startsWith("hls-end ")) {
            const expectedLen = Number(data.slice(8));
            const raw = hlsParts.join("");
            hlsParts = [];
            if (raw.length !== expectedLen) throw Error("HLS 清单校验失败");
            await initHlsManifest(raw);
          } else if (typeof data === "string" && data.startsWith("ready ")) {
            titleEl.textContent = mediaTitle || "手机投屏视频";
            metaEl.textContent = "正在解析视频索引…";
            badgeKind = "loading";
            syncBadge();
            const parsed = await inspectMp4(currentBlocks);
            if (activeDc !== channel || stopped) return;
            media = parsed;
            badgeKind = "mp4";
            metaEl.textContent = `${media.label} · 局域网直传`;
            seekEl.max = String(media.duration);
            setControlsDisabled(false);
            seek(position);
            await mediaReady();
            updateMetricsDataset();
          } else if (data === "play" || data === "pause") {
            await setPlaying(data === "play");
          } else if (typeof data === "string" && data.startsWith("seek ")) {
            seek(Number(data.slice(5)));
          } else if (typeof data === "string" && data.startsWith("vol ")) {
            setAudioState(Number(data.slice(4)), muted, false);
          } else if (typeof data === "string" && data.startsWith("mute ")) {
            setAudioState(volume, data.slice(5).trim() === "1", false);
          } else if (data === "waiting") {
            metaEl.textContent = "等待手机推送视频地址…";
          } else if (typeof data === "string" && data.startsWith("error ")) {
            finishSession(data.slice(6) || "媒体加载失败", true);
          } else if (segments) {
            segments.receive(data);
          } else {
            currentBlocks.receive(data);
          }
        } catch (e) {
          if (activeDc === channel && !stopped) {
            finishSession(e instanceof Error ? e.message : "媒体解析失败", true);
          }
        }
      };

      const sendHello = () => {
        if (activeDc !== channel || stopped) return;
        channel.send("hello 1");
      };
      if (channel.readyState === "open") {
        sendHello();
      } else {
        channel.onopen = sendHello;
      }
    },

    async pause(): Promise<void> {
      await setPlaying(false);
    },

    stop(): void {
      finishSession("已停止 · 可在手机端重新投播或切回镜像");
    },

    destroy(): void {
      onStopped = undefined;
      teardownPlayback();
      detachCurrentChannel();
      setControlsDisabled(true);
      setPlayButtonMode("play");
      badgeKind = "idle";
      currentTransportState = "STOPPED";
      titleEl.textContent = "等待手机投屏视频";
      metaEl.textContent = "在手机视频 App 点击 TV 投屏并选择「CastMan」";
      syncBadge();
      syncSeekUi(0, 0);
      seekEl.max = "0";
      showOverlay(null, false);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      delete stageEl.dataset.metrics;
    },

    isActive(): boolean {
      return !stopped && activeDc !== null && activeDc.readyState === "open";
    },
  };
}
