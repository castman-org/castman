import { createFile, DataStream, MP4BoxBuffer, type Sample } from "mp4box";

const status = document.querySelector<HTMLOutputElement>("#status")!;
const stats = document.querySelector<HTMLOutputElement>("#stats")!;
const canvas = document.querySelector("canvas")!;
const ctx = canvas.getContext("2d")!;
const input = document.querySelector("input")!;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
let active: AbortController | undefined;

async function play(raw: string | ReadableStream<Uint8Array>, source: string) {
  active?.abort();
  const controller = active = new AbortController();
  const { signal } = controller;
  const start = performance.now();
  let label = source;
  let stage = "检查 URL";
  let decoder: VideoDecoder | undefined;
  let error = "";
  let bytes = 0, count = 0, first = 0, base = 0;
  const samples: Sample[] = [];
  const verify = typeof raw !== "string" && new URLSearchParams(location.search).has("verify");
  let expected = 0;
  if (verify) label += " · 加速验收";
  stats.value = "";
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  try {
    let body: ReadableStream<Uint8Array>;
    if (typeof raw === "string") {
      label += " · 已收到链接";
      const url = new URL(raw);
      if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw Error();
      label += " · " + url.protocol + " " + url.hostname;
      stage = "Fetch（检查 CORS、网络和地址有效期）";
      status.value = label + " · 请求中";
      const response = await fetch(url, {signal, credentials:"omit", referrerPolicy:"no-referrer", cache:"no-store"});
      label += " · HTTP " + response.status + " · " + (response.headers.get("content-type")?.split(";")[0] ?? "未知格式");
      if (!response.ok || !response.body) throw Error();
      body = response.body;
    } else {
      body = raw;
    }
    status.value = label;
    stage = "MP4 解封装";
    const file = createFile();
    file.onError = () => { error = "MP4 解析失败"; };
    file.onReady = info => {
      const track = info.videoTracks[0];
      if (!track?.video || !/^avc[13]/.test(track.codec)) throw Error();
      expected = track.nb_samples;
      const entry = file.getTrackById(track.id).mdia.minf.stbl.stsd.entries[0];
      if (!("avcC" in entry) || !entry.avcC) throw Error();
      const stream = new DataStream();
      (entry.avcC as {write(out: DataStream): void}).write(stream);
      stage = "WebCodecs 解码";
      label += " · " + track.codec + " · " + track.video.width + "×" + track.video.height;
      status.value = label;
      decoder = new VideoDecoder({
        error: e => { error = e.name; },
        output(frame) {
          try {
            if (signal.aborted) return;
            if (!count) {
              canvas.width = frame.displayWidth;
              canvas.height = frame.displayHeight;
              first = performance.now() - start;
            }
            ctx.drawImage(frame, 0, 0);
            count++;
            stats.value = Math.round(bytes/1024) + " KiB · 已绘制 " + count + " 帧 · 首帧 " +
              Math.round(first) + " ms · " + ((count-1)*1000/Math.max(1,performance.now()-start-first)).toFixed(1) + " fps";
          } finally { frame.close(); }
        }
      });
      decoder.configure({codec:track.codec, description:stream.buffer.slice(8), hardwareAcceleration:"prefer-hardware"});
      file.setExtractionOptions(track.id, null, {nbSamples: 1});
      file.start();
    };
    file.onSamples = (_, __, batch) => samples.push(...batch);
    const reader = body.getReader();
    signal.addEventListener("abort", () => { void reader.cancel().catch(() => {}); }, {once:true});
    while (!signal.aborted) {
      const {value,done} = await reader.read();
      signal.throwIfAborted();
      if (done) file.flush();
      else {
        if (bytes + value.length > 64 * 1024 * 1024) { error = "达到 64 MiB 测试限制"; throw Error(); }
        file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(value.slice().buffer, bytes));
        bytes += value.length;
      }
      for (const sample of samples) {
        if (error || !decoder || !sample.data) throw Error();
        const time = sample.dts * 1000 / sample.timescale;
        if (!base) base = performance.now() - time;
        while ((!verify && base + time > performance.now()) || decoder.decodeQueueSize > 8) {
          signal.throwIfAborted();
          if (error) throw Error();
          await sleep(8);
        }
        decoder.decode(new EncodedVideoChunk({
          type:sample.is_sync ? "key" : "delta",
          timestamp:Math.round(sample.cts * 1e6 / sample.timescale),
          data:sample.data,
        }));
        file.releaseUsedSamples(sample.track_id, sample.number + 1);
      }
      samples.length = 0;
      if (error) throw Error();
      if (done) break;
    }
    await decoder?.flush();
    if (!count) throw Error();
    if (verify && expected > 0 && count !== expected) {
      error = "帧数不一致 " + count + "/" + expected;
      throw Error();
    }
    if (!signal.aborted) status.value = label + " · 播放完成";
  } catch (cause) {
    if (cause instanceof Error) error ||= stage + "失败 · " + cause.name;
    if (!signal.aborted) status.value = label + " · " + (error || stage + "失败");
  } finally {
    controller.abort();
    if (decoder && decoder.state !== "closed") decoder.close();
  }
}

document.querySelector("form")!.onsubmit = event => {
  event.preventDefault();
  void play(input.value, "手动");
  input.value = "";
};
document.querySelector<HTMLButtonElement>('button[type=button]')!.onclick = () => {
  active?.abort();
  status.value = "已停止";
  ctx.clearRect(0, 0, canvas.width, canvas.height);
};
const key = location.hash.slice(1);
if (key && new URLSearchParams(location.search).has("relay")) {
  input.hidden = true;
  document.querySelector<HTMLButtonElement>("form button")!.hidden = true;
  void import("./pocRelay").then(({relay}) => relay(key, status, play));
} else if (key) {
  async function poll() {
    try {
      const response = await fetch("/usb-uri", {headers:{Authorization:key}});
      if (!response.ok) {
        status.value = "USB · 请重新打开终端提供的地址";
        return;
      }
      const uri = await response.text();
      if (uri) void play(uri, "USB");
    } catch {
      status.value = "USB · 调试服务已断开";
      return;
    }
    setTimeout(poll, 1000);
  }
  void poll();
} else {
  const channel = new BroadcastChannel("castman-dlna-poc");
  channel.onmessage = ({data}) => {
    if (typeof data !== "string") return;
    if (data === "ready" || data === "unavailable") {
      status.value = data === "ready" ? "WebRTC · 接收器已就绪" : "WebRTC · 接收器启动失败";
      return;
    }
    if (/^https?:\/\//.test(data)) void play(data, "WebRTC");
  };
}
