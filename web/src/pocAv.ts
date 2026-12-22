import { createFile, DataStream, MP4BoxBuffer, type Movie, type Track, type Sample } from "mp4box";
import { demuxFmp4Segment, demuxTsSegment, findMp4MoovBox, type DemuxedSegment } from "./hlsTs";

const BLOCK = 512 * 1024;
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

interface HlsSegmentMeta {
  i: number;
  d: number;
  t: number;
}

interface HlsManifest {
  name: string;
  title?: string;
  duration: number;
  live: boolean;
  init: boolean;
  segments: HlsSegmentMeta[];
}

// Serialize requests on the ordered channel, including seeks during a pending read.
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
    if (tag !== "block" || +offset !== p.offset || +count !== p.used ||
        +count !== Math.min(BLOCK, +size - p.offset) || (this.size && this.size !== +size) ||
        !["206", "local"].includes(kind)) throw Error("分段校验失败");
    this.size = +size;
    this.offset = +offset;
    this.kind = kind;
    this.requests++;
    this.pending = undefined;
    p.resolve(p.data.subarray(0, p.used));
  }

  cancel() { this.pending?.reject(Error("读取中止")); }

  page(offset: number) {
    let data = this.pages.get(offset);
    this.pages.delete(offset);
    if (!data) {
      data = this.tail.then(() => new Promise<Uint8Array<ArrayBuffer>>((resolve, reject) => {
        this.pending = {offset, data:new Uint8Array(BLOCK), used:0, resolve, reject};
        this.dc.send("read " + offset);
      }));
      this.tail = data.then(() => {}, () => {});
    }
    this.pages.set(offset, data);
    if (this.pages.size > 12) this.pages.delete(this.pages.keys().next().value!);
    return data;
  }

  async readSlice(offset: number, length: number): Promise<Uint8Array> {
    const out = new Uint8Array(length);
    for (let n = 0; n < length;) {
      const pos = offset + n;
      const data = await this.page(pos - pos % BLOCK);
      const part = data.subarray(pos % BLOCK, pos % BLOCK + length - n);
      if (!part.length) break;
      out.set(part, n);
      n += part.length;
    }
    return out;
  }

  async sample(s: Sample) {
    if (s.offset < 0 || s.offset + s.size > this.size || s.size > 4 * BLOCK) throw Error("样本越界");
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
    if (tag !== "seg-end" || key !== p.key || +count !== p.used ||
        !["206", "http", "local"].includes(kind)) throw Error("分片校验失败");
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

  cancel() { this.pending?.reject(Error("分片读取中止")); }

  get(key: string): Promise<Uint8Array> {
    let hit = this.cache.get(key);
    this.cache.delete(key);
    if (!hit) {
      hit = this.tail.then(() => new Promise<Uint8Array>((resolve, reject) => {
        this.pending = { key, chunks: [], used: 0, resolve, reject };
        this.dc.send("seg " + key);
      }));
      this.tail = hit.then(() => {}, () => {});
    }
    this.cache.set(key, hit);
    if (key !== "init" && this.cache.size > 5) {
      for (const k of this.cache.keys()) {
        if (k !== "init") { this.cache.delete(k); break; }
      }
    }
    return hit;
  }
}

async function inspect(blocks: Blocks) {
  const file = createFile();
  let info: Movie | undefined;
  file.onReady = movie => { info = movie; };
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
  const v = movie?.videoTracks[0], a = movie?.audioTracks[0];
  if (!v || !a?.audio || !v.codec.startsWith("avc") || !a.codec.startsWith("mp4a.40."))
    throw Error("需要 H.264 + AAC MP4");
  const entry = (t: Track) => file.getTrackById(t.id).mdia.minf.stbl.stsd.entries[0];
  const stream = new DataStream();
  (entry(v) as unknown as { avcC: {write(out: DataStream): void} }).avcC.write(stream);
  type Descriptor = {findDescriptor(tag: number): Descriptor; data: Uint8Array};
  const esds = (entry(a) as unknown as {esds: {esd: Descriptor}}).esds;
  const asc = esds.esd.findDescriptor(4).findDescriptor(5).data.slice();
  const samples = (track: Track) => {
    const edit = track.edits?.find(e => e.media_time >= 0);
    const delay = (track.edits ?? []).filter(e => e.media_time < 0)
      .reduce((t,e) => t + e.segment_duration / track.movie_timescale, 0);
    return file.getTrackSamplesInfo(track.id).map(s => ({
      s, time: delay + (s.cts - (edit?.media_time ?? 0)) / s.timescale,
    }));
  };
  return {
    kind: "mp4" as const,
    video: samples(v), audio: samples(a), duration: v.movie_duration / v.movie_timescale,
    vc: {codec:v.codec, description:stream.buffer.slice(8), optimizeForLatency:true},
    ac: {codec:a.codec, sampleRate:a.audio.sample_rate, numberOfChannels:a.audio.channel_count, description:asc},
    label: v.video!.width + "×" + v.video!.height + " · " + a.codec,
  };
}

type Mp4Media = Awaited<ReturnType<typeof inspect>>;
type ActiveMedia = Mp4Media | { kind: "hls"; manifest: HlsManifest; label: string; duration: number };

export function avPlayer(dc: RTCDataChannel, status: HTMLOutputElement, report: HTMLOutputElement, close: () => void) {
  const document = status.ownerDocument;
  const paired = dc.label === "debug.dlna.av1";
  const blocks = new Blocks(dc);
  let segments: Segments | undefined;
  const canvas = document.querySelector("canvas")!;
  const ctx = canvas.getContext("2d")!;
  const stats = document.querySelector<HTMLOutputElement>("#stats")!;
  const toggle = document.querySelector<HTMLButtonElement>("form button")!;
  const stop = document.querySelector<HTMLButtonElement>("button[type=button]")!;
  const slider = document.createElement("input");
  slider.type = "range";
  slider.min = "0";
  slider.step = "0.01";
  slider.value = "0";
  slider.disabled = true;
  slider.setAttribute("aria-label", "播放进度");
  slider.style.cssText = "flex:1;min-width:120px";
  toggle.type = "button";
  toggle.hidden = false;
  toggle.disabled = true;
  toggle.textContent = "播放";
  toggle.after(slider);

  const muteBtn = document.createElement("button");
  muteBtn.type = "button";
  muteBtn.textContent = "静音";
  muteBtn.disabled = true;
  const volSlider = document.createElement("input");
  volSlider.type = "range";
  volSlider.min = "0";
  volSlider.max = "100";
  volSlider.step = "1";
  volSlider.value = "100";
  volSlider.setAttribute("aria-label", "音量");
  volSlider.style.cssText = "width:76px;min-width:76px;flex:0 0 auto;padding:10px 6px";
  stop.before(muteBtn, volSlider);

  let media: ActiveMedia | undefined;
  let generation = 0, paused = true, stopped = false;
  let context: AudioContext | undefined;
  let gainNode: GainNode | undefined;

  let name = "";
  let mediaTitle = "";
  let requested: boolean | undefined;
  let position = 0, sent = "";
  let volume = 100, muted = false;

  function applyGain() {
    if (gainNode) gainNode.gain.value = muted ? 0 : volume / 100;
  }

  function publishVolume() {
    if (!paired || dc.readyState !== "open") return;
    dc.send(`vol ${volume} ${muted ? 1 : 0}`);
  }

  function setAudioState(nextVol: number, nextMuted: boolean, notify = false) {
    volume = Math.max(0, Math.min(100, Math.round(nextVol)));
    muted = nextMuted;
    volSlider.value = String(volume);
    muteBtn.textContent = muted ? "取消静音" : "静音";
    applyGain();
    if (notify) publishVolume();
  }

  muteBtn.onclick = () => setAudioState(volume, !muted, true);
  volSlider.oninput = () => setAudioState(Number(volSlider.value), muted, true);

  function displayName() {
    return mediaTitle ? `${name} · ${mediaTitle}` : name;
  }

  function publish(state: string, pos = position) {
    position = pos;
    if (!paired || !media || dc.readyState !== "open") return;
    const value = "state " + state + " " + Math.floor(pos) + " " + Math.floor(media.duration);
    if (sent !== value) {
      dc.send(value);
      sent = value;
    }
  }
  function timestamp(seconds: number) {
    return Math.floor(seconds/60) + ":" + String(Math.floor(seconds%60)).padStart(2, "0");
  }
  function finish(error = "") {
    if (stopped) return;
    publish("STOPPED", 0);
    stopped = true;
    generation++;
    blocks.cancel();
    segments?.cancel();
    void context?.close();
    close();
    slider.disabled = toggle.disabled = muteBtn.disabled = volSlider.disabled = true;
    report.value = "";
    status.value = error || "已停止";
  }

  async function start(target: number) {
    const activeMedia = media;
    if (!activeMedia) return;
    const id = ++generation;
    publish(paused ? "PAUSED_PLAYBACK" : "TRANSITIONING", target);
    const live = () => id === generation && !stopped;
    void context?.close();
    const clock = context = new AudioContext();
    const gain = gainNode = clock.createGain();
    applyGain();
    const analyser = clock.createAnalyser();
    gain.connect(analyser);
    analyser.connect(clock.destination);
    const signal = new Float32Array(analyser.fftSize);
    let fatal = "";
    const errors: number[] = [];
    let submittedAt = -Infinity;
    let peak = 0, drawn = 0, dropped = 0, audioCount = 0, maxError = 0;
    let first = -1, last = -1, origin = 0, audioEnd = 0, gaps = 0;

    const error = (e: DOMException) => { if (live()) fatal = e.name; };
    const ad = new AudioDecoder({
      error, output(data) {
        try {
          if (!live()) return;
          const buf = clock.createBuffer(data.numberOfChannels, data.numberOfFrames, data.sampleRate);
          for (let i=0; i<data.numberOfChannels; i++)
            data.copyTo(buf.getChannelData(i), {format:"f32-planar", planeIndex:i});
          const when = origin + data.timestamp / 1e6;
          const trim = Math.max(0, clock.currentTime - when, origin + target - when);
          if (trim >= buf.duration) return;
          const node = clock.createBufferSource();
          node.buffer = buf;
          node.connect(gain);
          node.start(when + trim, trim);
          audioCount++;
          audioEnd = when + buf.duration;
        } finally { data.close(); }
      }
    });
    const vd = new VideoDecoder({
      error, output(frame) {
        try {
          if (!live()) return;
          const pts = frame.timestamp / 1e6;
          last = pts;
          submittedAt = -Infinity;
          if (pts < target - 0.001) return;
          if (first < 0) origin = clock.currentTime + .025 - pts;
          const delta = clock.currentTime - origin - pts;
          if (delta > .1) { dropped++; return; }
          if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
            canvas.width = frame.displayWidth;
            canvas.height = frame.displayHeight;
          }
          ctx.drawImage(frame, 0, 0);
          if (first < 0) first = clock.currentTime;
          drawn++;
          maxError = Math.max(maxError, Math.abs(delta));
          errors[(drawn-1)%600] = Math.abs(delta);
        } finally { frame.close(); }
      }
    });

    try {
      status.value = displayName() + (paused ? " · 已暂停 · " + timestamp(target) : " · 缓冲中");
      if (paused) await clock.suspend();
      else await clock.resume();

      if (activeMedia.kind === "mp4") {
        const {video, audio, vc, ac, duration} = activeMedia;
        let vi = 0;
        for (let i = 0; i < video.length && video[i].time <= target; i++) {
          if (video[i].s.is_sync) vi = i;
        }
        let ai = 0;
        while (ai + 1 < audio.length && audio[ai+1].time <= target) ai++;
        ad.configure(ac);
        vd.configure(vc);

        const end = Math.min(duration, target + 1.5);
        for (const [track, index] of [[video, vi], [audio, ai]] as const) {
          let prev = -1;
          for (let i=index; i<track.length; i++) {
            const {s, time} = track[i];
            if (time > end || !live()) break;
            const page = Math.floor(s.offset / BLOCK) * BLOCK;
            if (page !== prev) await blocks.page(page);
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
            stats.dataset.clock = String(clock.currentTime);
            await sleep(20);
            continue;
          }
          if (first < 0 && clock.currentTime - anchor > 10) throw Error("首帧超时");
          const now = first < 0 ? target : clock.currentTime - origin;
          if (audioEnd && audioEnd < clock.currentTime && ai < audio.length) { gaps++; audioEnd = 0; }
          while (first >= 0 && ai < audio.length && audio[ai].time < now + 1 && ad.decodeQueueSize < 64) {
            const {s,time} = audio[ai++];
            const data = await blocks.sample(s);
            if (!live()) return;
            ad.decode(new EncodedAudioChunk({type:"key", timestamp:Math.round(time*1e6), data}));
          }
          const preroll = last < target && video[vi]?.time < target;
          const needFrame = now >= target && (last < target || last + interval <= now + .004);
          if (vi < video.length && vd.decodeQueueSize < 3 && (preroll ||
              (needFrame && performance.now() - submittedAt >= 12))) {
            const {s,time} = video[vi++];
            const data = await blocks.sample(s);
            if (!live()) return;
            submittedAt = performance.now();
            vd.decode(new EncodedVideoChunk({type:s.is_sync?"key":"delta", timestamp:Math.round(time*1e6), data}));
            if (vi === video.length) await vd.flush();
          }
          if (first >= 0 && (clock.currentTime >= nextReport || now >= duration)) {
            nextReport = clock.currentTime + .1;
            analyser.getFloatTimeDomainData(signal);
            for (const x of signal) peak = Math.max(peak, Math.abs(x));
            const pos = Math.min(duration, Math.max(target, now));
            if (paused || !live()) continue;
            publish("PLAYING", pos);
            if (!slider.matches(":active")) slider.value = String(pos);
            status.value = displayName() + " · " + activeMedia.label + " · " + timestamp(pos) + " / " + timestamp(duration);
            report.value = (blocks.kind === "206" ? "HTTP 206" : "本地文件") + " · " + blocks.requests + " 段 · 上次读取偏移 " + blocks.offset;
            const fps = (drawn-1)/Math.max(.01,clock.currentTime-first);
            const sorted = errors.slice(-600).sort((a,b) => a-b);
            const p95 = sorted[Math.floor(sorted.length*.95)];
            stats.value = "已绘制 " + drawn + " 帧 · " + fps.toFixed(1) + " fps · 丢弃 " + dropped +
              " · 最大时钟偏差 " + Math.round(maxError*1000) + " ms · 音频峰值 " + peak.toFixed(3) + " · 断流 " + gaps;
            stats.dataset.metrics = JSON.stringify({id, pos, duration, drawn, dropped, fps, peak, gaps, audioCount, p95,
              maxError, last, kind:blocks.kind, requests:blocks.requests, offset:blocks.offset, volume, muted});
          }
          if (now >= duration) {
            await ad.flush();
            if (live()) {
              status.value += " · 播放完成";
              publish("STOPPED", duration);
              toggle.textContent = "重播";
              paused = true;
              await clock.suspend();
            }
            break;
          }
          await sleep(3);
        }
      } else {
        const segReader = segments!;
        const { manifest } = activeMedia;
        const duration = manifest.duration;
        const initBytes = manifest.init ? await segReader.get("init") : undefined;
        if (!live()) return;

        let segIdx = manifest.segments.findIndex(s => s.t + s.d > target);
        if (segIdx < 0) segIdx = Math.max(0, manifest.segments.length - 1);

        const loadDemuxed = async (idx: number): Promise<DemuxedSegment> => {
          const segMeta = manifest.segments[idx];
          const raw = await segReader.get(String(segMeta.i));
          const parsed = initBytes ? demuxFmp4Segment(initBytes, raw) : demuxTsSegment(raw);
          const baseV = parsed.video[0]?.time ?? 0;
          const baseA = parsed.audio[0]?.time ?? 0;
          const offsetV = baseV < segMeta.t - 0.5 ? segMeta.t : 0;
          const offsetA = baseA < segMeta.t - 0.5 ? segMeta.t : 0;
          return {
            ...parsed,
            video: parsed.video.map(s => ({ ...s, time: s.time + offsetV })),
            audio: parsed.audio.map(s => ({ ...s, time: s.time + offsetA })),
          };
        };

        const loadedSeg = await loadDemuxed(segIdx);
        if (!live()) return;
        if (!loadedSeg.vc || !loadedSeg.ac) throw Error("HLS 缺少 H.264/AAC 轨道");
        let currentVcCodec = loadedSeg.vc.codec;
        let currentAcCodec = loadedSeg.ac.codec;
        ad.configure(loadedSeg.ac);
        vd.configure(loadedSeg.vc);

        const vQueue = [...loadedSeg.video];
        const aQueue = [...loadedSeg.audio];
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
            stats.dataset.clock = String(clock.currentTime);
            await sleep(20);
            continue;
          }
          if (first < 0 && clock.currentTime - anchor > 10) throw Error("首帧超时");
          const now = first < 0 ? target : clock.currentTime - origin;

          if (nextSegIdx < manifest.segments.length && !prefetching && (vi + 12 >= vQueue.length || ai + 24 >= aQueue.length)) {
            prefetching = loadDemuxed(nextSegIdx);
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
            vQueue.push(...nextData.video);
            aQueue.push(...nextData.audio);
            nextSegIdx++;
          }

          if (audioEnd && audioEnd < clock.currentTime && (ai < aQueue.length || nextSegIdx < manifest.segments.length)) {
            gaps++;
            audioEnd = 0;
          }
          while (first >= 0 && ai < aQueue.length && aQueue[ai].time < now + 1 && ad.decodeQueueSize < 64) {
            const sample = aQueue[ai++];
            ad.decode(new EncodedAudioChunk({ type: "key", timestamp: Math.round(sample.time * 1e6), data: sample.data }));
          }
          const curInterval = vQueue.length > 1 ? Math.max(0.01, (vQueue[vQueue.length - 1].time - vQueue[0].time) / vQueue.length) : 0.033;
          const preroll = last < target && vQueue[vi]?.time < target;
          const needFrame = now >= target && (last < target || last + curInterval <= now + .004);
          if (vi < vQueue.length && vd.decodeQueueSize < 3 && (preroll ||
              (needFrame && performance.now() - submittedAt >= 12))) {
            const sample = vQueue[vi++];
            submittedAt = performance.now();
            vd.decode(new EncodedVideoChunk({ type: sample.key ? "key" : "delta", timestamp: Math.round(sample.time * 1e6), data: sample.data }));
          }
          if (!flushed && nextSegIdx >= manifest.segments.length && vi === vQueue.length) {
            flushed = true;
            await vd.flush();
          }

          if (first >= 0 && (clock.currentTime >= nextReport || now >= duration)) {
            nextReport = clock.currentTime + .1;
            analyser.getFloatTimeDomainData(signal);
            for (const x of signal) peak = Math.max(peak, Math.abs(x));
            const pos = Math.min(duration, Math.max(target, now));
            if (paused || !live()) continue;
            publish("PLAYING", pos);
            if (!slider.matches(":active")) slider.value = String(pos);
            status.value = displayName() + " · " + activeMedia.label + " · " + timestamp(pos) + " / " + timestamp(duration);
            report.value = "HLS (" + (segReader.kind || "准备中") + ") · " + segReader.requests + " 分片 · 当前片段 #" + segReader.offset;
            const fps = (drawn-1)/Math.max(.01,clock.currentTime-first);
            const sorted = errors.slice(-600).sort((a,b) => a-b);
            const p95 = sorted[Math.floor(sorted.length*.95)];
            stats.value = "已绘制 " + drawn + " 帧 · " + fps.toFixed(1) + " fps · 丢弃 " + dropped +
              " · 最大时钟偏差 " + Math.round(maxError*1000) + " ms · 音频峰值 " + peak.toFixed(3) + " · 断流 " + gaps;
            stats.dataset.metrics = JSON.stringify({id, pos, duration, drawn, dropped, fps, peak, gaps, audioCount, p95,
              maxError, last, kind: segReader.kind || "hls", requests: segReader.requests, offset: segReader.offset, volume, muted});
          }
          if (now >= duration && nextSegIdx >= manifest.segments.length && ai >= aQueue.length && vi >= vQueue.length) {
            await ad.flush();
            if (live()) {
              status.value += " · 播放完成";
              publish("STOPPED", duration);
              toggle.textContent = "重播";
              paused = true;
              await clock.suspend();
            }
            break;
          }
          await sleep(3);
        }
      }
    } catch (e) {
      if (live()) finish("播放失败 · " + (e instanceof Error ? e.message : "解码异常"));
    } finally {
      if (vd.state !== "closed") vd.close();
      if (ad.state !== "closed") ad.close();
    }
  }

  async function setPlaying(play: boolean) {
    requested = play;
    if (stopped || !media) return;
    if (!context || toggle.textContent === "重播") {
      if (!play) return;
      if (toggle.textContent === "重播") position = 0;
      paused = false;
      toggle.textContent = "暂停";
      slider.disabled = false;
      void start(position);
    } else if (paused === play) {
      paused = !play;
      const active = context;
      if (paused) await active.suspend();
      else await active.resume();
      if (stopped || active !== context || paused === play) return;
      toggle.textContent = paused ? "继续" : "暂停";
      publish(paused ? "PAUSED_PLAYBACK" : "PLAYING");
    }
  }

  function seek(value: number) {
    if (!Number.isFinite(value)) return;
    position = Math.max(0, value);
    if (!media) return;
    position = Math.min(position, Math.max(0, media.duration-.1));
    slider.value = String(position);
    if (!context) return;
    if (toggle.textContent === "重播") toggle.textContent = "继续";
    void start(position);
  }

  toggle.onclick = () => { void setPlaying(paused); };
  slider.onchange = () => seek(Number(slider.value));
  stop.addEventListener("click", () => finish());
  dc.onclose = () => finish("连接关闭");
  dc.onmessage = async ({data}) => {
    try {
      if (typeof data === "string" && data.startsWith("title ")) {
        mediaTitle = data.slice(6).trim();
        if (media) status.value = displayName() + " · " + media.label;
      } else if (typeof data === "string" && data.startsWith("size ")) {
        blocks.setKnownSize(Number(data.slice(5)));
      } else if (typeof data === "string" && data.startsWith("hls ")) {
        const manifest = JSON.parse(data.slice(4)) as HlsManifest;
        segments = new Segments(dc);
        name = "Android → WebRTC · " + manifest.name;
        if (manifest.title) mediaTitle = manifest.title;
        media = { kind: "hls", manifest, label: `HLS · ${manifest.segments.length} 分片`, duration: manifest.duration };
        slider.max = String(media.duration);
        status.value = displayName() + " · " + media.label;
        report.value = "点击播放开启音频";
        if (stopped) return;
        toggle.disabled = muteBtn.disabled = false;
        seek(position);
        publish("STOPPED");
        if (requested) await setPlaying(true);
      } else if (typeof data === "string" && data.startsWith("ready ")) {
        name = "Android → WebRTC · " + (data.includes("SSDP + SOAP") ? "SSDP + SOAP" : data.slice(6));
        status.value = displayName() + " · 读取索引";
        media = await inspect(blocks);
        slider.max = String(media.duration);
        status.value = displayName() + " · " + media.label;
        report.value = "点击播放开启音频";
        if (stopped) return;
        toggle.disabled = muteBtn.disabled = false;
        seek(position);
        publish("STOPPED");
        if (requested) await setPlaying(true);
      } else if (paired && (data === "play" || data === "pause")) {
        await setPlaying(data === "play");
      } else if (paired && typeof data === "string" && data.startsWith("seek ")) {
        seek(Number(data.slice(5)));
      } else if (paired && typeof data === "string" && data.startsWith("vol ")) {
        setAudioState(Number(data.slice(4)), muted, false);
      } else if (paired && typeof data === "string" && data.startsWith("mute ")) {
        setAudioState(volume, data.slice(5).trim() === "1", false);
      } else if (data === "waiting") report.value = "等待投屏";
      else if (typeof data === "string" && data.startsWith("error ")) finish(data);
      else if (segments) segments.receive(data);
      else blocks.receive(data);
    } catch (e) { finish(e instanceof Error ? e.message : "解析失败"); }
  };
  return () => finish();
}
