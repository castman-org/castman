import { createFile, DataStream, MP4BoxBuffer, type Movie, type Track, type Sample } from "mp4box";

const BLOCK = 512 * 1024;
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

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

  async sample(s: Sample) {
    if (s.offset < 0 || s.offset + s.size > this.size || s.size > 4 * BLOCK) throw Error("样本越界");
    const out = new Uint8Array(s.size);
    for (let n = 0; n < s.size;) {
      const pos = s.offset + n;
      const data = await this.page(pos - pos % BLOCK);
      const part = data.subarray(pos % BLOCK, pos % BLOCK + s.size - n);
      out.set(part, n);
      n += part.length;
    }
    return out;
  }
}

async function inspect(blocks: Blocks) {
  const file = createFile();
  let info: Movie | undefined;
  file.onReady = movie => { info = movie; };
  for (let offset = 0; !info && offset < 8 * BLOCK; offset += BLOCK) {
    if (offset && offset >= blocks.size) break;
    const data = await blocks.page(offset);
    file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(data.slice().buffer, offset));
  }
  const movie = info as Movie | undefined;
  const v = movie?.videoTracks[0], a = movie?.audioTracks[0];
  if (!v || !a?.audio || !v.codec.startsWith("avc") || !a.codec.startsWith("mp4a.40."))
    throw Error("需要前置索引的 H.264 + AAC MP4");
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
    video: samples(v), audio: samples(a), duration: v.movie_duration / v.movie_timescale,
    vc: {codec:v.codec, description:stream.buffer.slice(8), optimizeForLatency:true},
    ac: {codec:a.codec, sampleRate:a.audio.sample_rate, numberOfChannels:a.audio.channel_count, description:asc},
    label: v.video!.width + "×" + v.video!.height + " · " + a.codec,
  };
}

type Media = Awaited<ReturnType<typeof inspect>>;

export function avPlayer(dc: RTCDataChannel, status: HTMLOutputElement, report: HTMLOutputElement, close: () => void) {
  const document = status.ownerDocument;
  const paired = dc.label === "debug.dlna.av1";
  const blocks = new Blocks(dc);
  const canvas = document.querySelector("canvas")!;
  const ctx = canvas.getContext("2d")!;
  const stats = document.querySelector<HTMLOutputElement>("#stats")!;
  const toggle = document.querySelector<HTMLButtonElement>("form button")!;
  const stop = document.querySelector<HTMLButtonElement>("button[type=button]")!;
  const slider = document.createElement("input");
  slider.type = "range";
  slider.setAttribute("aria-label", "播放进度");
  slider.min = "0";
  slider.step = "0.01";
  slider.value = "0";
  slider.disabled = true;
  toggle.type = "button";
  toggle.hidden = false;
  toggle.disabled = true;
  toggle.textContent = "播放";
  toggle.after(slider);

  let media: Media;
  let generation = 0, paused = true, stopped = false;
  let context: AudioContext | undefined;

  let name = "";
  let requested: boolean | undefined;
  let position = 0, sent = "";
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
    void context?.close();
    close();
    slider.disabled = toggle.disabled = true;
    report.value = "";
    status.value = error || "已停止";
  }

  async function start(target: number) {
    const id = ++generation;
    publish(paused ? "PAUSED_PLAYBACK" : "TRANSITIONING", target);
    const live = () => id === generation && !stopped;
    void context?.close();
    const clock = context = new AudioContext();
    const analyser = clock.createAnalyser();
    analyser.connect(clock.destination);
    const signal = new Float32Array(analyser.fftSize);
    let fatal = "";
    const errors: number[] = [];
    let submittedAt = -Infinity;
    let peak = 0, drawn = 0, dropped = 0, audioCount = 0, maxError = 0;
    let first = -1, last = -1, origin = 0, audioEnd = 0, gaps = 0;
    const {video, audio, vc, ac, duration} = media;
    let vi = 0;
    for (let i = 0; i < video.length && video[i].time <= target; i++) {
      if (video[i].s.is_sync) vi = i;
    }
    let ai = 0;
    while (ai + 1 < audio.length && audio[ai+1].time <= target) ai++;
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
          node.connect(analyser);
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
          // Prime the video decoder before anchoring Web Audio. Do not count
          // keyframe pre-roll or decoder initialization as elapsed playback.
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
      status.value = name + (paused ? " · 已暂停 · " + timestamp(target) : " · 缓冲中");
      ad.configure(ac);
      vd.configure(vc);
      if (paused) await clock.suspend();
      else await clock.resume();
      // Warm up compressed data only. The audio clock stays stationary during pause.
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
      const interval = duration / video.length;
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
        // B-frames arrive in decode order. Pace submission by the last presented PTS.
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
          status.value = name + " · " + media.label + " · " + timestamp(pos) + " / " + timestamp(duration);
          report.value = (blocks.kind === "206" ? "HTTP 206" : "本地文件") + " · " + blocks.requests + " 段 · 上次读取偏移 " + blocks.offset;
          const fps = (drawn-1)/Math.max(.01,clock.currentTime-first);
          const sorted = errors.slice(-600).sort((a,b) => a-b);
          const p95 = sorted[Math.floor(sorted.length*.95)];
          stats.value = "已绘制 " + drawn + " 帧 · " + fps.toFixed(1) + " fps · 丢弃 " + dropped +
            " · 最大时钟偏差 " + Math.round(maxError*1000) + " ms · 音频峰值 " + peak.toFixed(3) + " · 断流 " + gaps;
          stats.dataset.metrics = JSON.stringify({id, pos, duration, drawn, dropped, fps, peak, gaps, audioCount, p95,
            maxError, last, kind:blocks.kind, requests:blocks.requests, offset:blocks.offset});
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
      if (typeof data === "string" && data.startsWith("ready ")) {
        name = "Android → WebRTC · " + (data.includes("SSDP + SOAP") ? "SSDP + SOAP" : data.slice(6));
        status.value = name + " · 读取索引";
        media = await inspect(blocks);
        slider.max = String(media.duration);
        status.value = name + " · " + media.label;
        report.value = "点击播放开启音频";
        if (stopped) return;
        toggle.disabled = false;
        seek(position);
        publish("STOPPED");
        if (requested) await setPlaying(true);
      } else if (paired && (data === "play" || data === "pause")) {
        await setPlaying(data === "play");
      } else if (paired && typeof data === "string" && data.startsWith("seek ")) {
        seek(Number(data.slice(5)));
      } else if (data === "waiting") report.value = "等待投屏";
      else if (typeof data === "string" && data.startsWith("error ")) finish(data);
      else blocks.receive(data);
    } catch (e) { finish(e instanceof Error ? e.message : "解析失败"); }
  };
  return () => finish();
}
