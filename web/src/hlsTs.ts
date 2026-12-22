import { createFile, DataStream, MP4BoxBuffer, type Movie, type Track } from "mp4box";

export interface DemuxedSample {
  data: Uint8Array;
  time: number;
  key: boolean;
}

export interface DemuxedSegment {
  video: DemuxedSample[];
  audio: DemuxedSample[];
  vc?: VideoDecoderConfig;
  ac?: AudioDecoderConfig;
  label?: string;
}

export interface HlsSegmentMeta {
  i: number;
  d: number;
  t: number;
}

export interface HlsManifest {
  name: string;
  title?: string;
  duration: number;
  live: boolean;
  init: boolean;
  segments: HlsSegmentMeta[];
}

export function parseHlsManifest(rawJson: string): HlsManifest {
  const raw = JSON.parse(rawJson) as {
    name?: string;
    title?: string;
    duration?: number;
    live?: boolean;
    init?: boolean;
    durations?: number[];
    segments?: HlsSegmentMeta[];
  };
  let segments: HlsSegmentMeta[];
  let computedDuration = 0;
  if (Array.isArray(raw.durations)) {
    segments = raw.durations.map((dur, i) => {
      const d = Number.isFinite(dur) && dur >= 0 ? dur : 0;
      const t = computedDuration;
      computedDuration += d;
      return { i, d, t };
    });
  } else if (Array.isArray(raw.segments)) {
    segments = raw.segments.map((s, idx) => {
      const d = Number.isFinite(s.d) && s.d >= 0 ? s.d : 0;
      const t = Number.isFinite(s.t) && s.t >= 0 ? s.t : computedDuration;
      computedDuration = Math.max(computedDuration + d, t + d);
      return { i: typeof s.i === "number" ? s.i : idx, d, t };
    });
  } else {
    segments = [];
  }
  const duration = typeof raw.duration === "number" && Number.isFinite(raw.duration) && raw.duration > 0
    ? raw.duration
    : computedDuration;
  return {
    name: typeof raw.name === "string" ? raw.name : "HLS",
    title: typeof raw.title === "string" ? raw.title : "",
    duration,
    live: Boolean(raw.live),
    init: Boolean(raw.init),
    segments,
  };
}

export function normalizeSegmentTimestamps(seg: DemuxedSegment, segStartTime: number): DemuxedSegment {
  const firstVideo = seg.video.length > 0 ? seg.video[0].time : Infinity;
  const firstAudio = seg.audio.length > 0 ? seg.audio[0].time : Infinity;
  const base = Math.min(firstVideo, firstAudio);
  if (!Number.isFinite(base) || Math.abs(base - segStartTime) <= 0.5) {
    return seg;
  }
  const shift = segStartTime - base;
  return {
    ...seg,
    video: seg.video.map(s => ({ ...s, time: s.time + shift })),
    audio: seg.audio.map(s => ({ ...s, time: s.time + shift })),
  };
}

const ADTS_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
];

function u32be(buf: Uint8Array, offset: number): number {
  return ((buf[offset] << 24) | (buf[offset + 1] << 16) | (buf[offset + 2] << 8) | buf[offset + 3]) >>> 0;
}

function u64be(buf: Uint8Array, offset: number): number {
  const hi = u32be(buf, offset);
  const lo = u32be(buf, offset + 4);
  return hi * 4294967296 + lo;
}

function hex2(n: number): string {
  return n.toString(16).padStart(2, "0");
}

export async function findMp4MoovBox(
  readBytes: (offset: number, length: number) => Promise<Uint8Array>,
  totalSize: number,
): Promise<{ offset: number; size: number } | null> {
  let pos = 0;
  for (let count = 0; count < 1024 && pos + 8 <= totalSize; count++) {
    const header = await readBytes(pos, Math.min(16, totalSize - pos));
    if (header.length < 8) return null;
    const size32 = u32be(header, 0);
    const type = String.fromCharCode(header[4], header[5], header[6], header[7]);
    let boxSize = size32;
    let headerSize = 8;
    if (size32 === 1) {
      if (header.length < 16) return null;
      boxSize = u64be(header, 8);
      headerSize = 16;
    } else if (size32 === 0) {
      boxSize = totalSize - pos;
    }
    if (boxSize < headerSize || pos + boxSize > totalSize) return null;
    if (type === "moov") return { offset: pos, size: boxSize };
    pos += boxSize;
  }
  return null;
}

function readPts33(buf: Uint8Array, offset: number): number {
  const top = (buf[offset] >> 1) & 0x07;
  const mid = (buf[offset + 1] << 7) | (buf[offset + 2] >> 1);
  const low = (buf[offset + 3] << 7) | (buf[offset + 4] >> 1);
  return ((top * 1073741824) + (mid * 32768) + low) / 90000;
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function splitAnnexBNalus(buf: Uint8Array): Uint8Array[] {
  const nalus: Uint8Array[] = [];
  let i = 0;
  let naluStart = -1;
  while (i + 2 < buf.length) {
    if (buf[i] === 0 && buf[i + 1] === 0) {
      let scLen = 0;
      if (buf[i + 2] === 1) scLen = 3;
      else if (i + 3 < buf.length && buf[i + 2] === 0 && buf[i + 3] === 1) scLen = 4;
      if (scLen > 0) {
        if (naluStart >= 0 && i > naluStart) nalus.push(buf.subarray(naluStart, i));
        i += scLen;
        naluStart = i;
        continue;
      }
    }
    i++;
  }
  if (naluStart >= 0 && naluStart < buf.length) nalus.push(buf.subarray(naluStart));
  return nalus;
}

function buildAvcC(sps: Uint8Array, pps: Uint8Array): Uint8Array {
  const out = new Uint8Array(11 + sps.length + pps.length);
  out[0] = 1;
  out[1] = sps[1];
  out[2] = sps[2];
  out[3] = sps[3];
  out[4] = 0xff;
  out[5] = 0xe1;
  out[6] = (sps.length >> 8) & 0xff;
  out[7] = sps.length & 0xff;
  out.set(sps, 8);
  const ppsOff = 8 + sps.length;
  out[ppsOff] = 1;
  out[ppsOff + 1] = (pps.length >> 8) & 0xff;
  out[ppsOff + 2] = pps.length & 0xff;
  out.set(pps, ppsOff + 3);
  return out;
}

export function demuxTsSegment(bytes: Uint8Array): DemuxedSegment {
  let start = 0;
  while (start + 188 <= bytes.length) {
    if (bytes[start] === 0x47 && (start + 188 >= bytes.length || bytes[start + 188] === 0x47)) break;
    start++;
  }

  let pmtPid = -1;
  let videoPid = -1;
  let audioPid = -1;
  const pesQueues = new Map<number, Uint8Array[]>();
  const videoPes: { payload: Uint8Array; time: number }[] = [];
  const audioPes: { payload: Uint8Array; time: number }[] = [];
  let minTs = Infinity;

  function flushPes(pid: number) {
    const chunks = pesQueues.get(pid);
    if (!chunks || !chunks.length) return;
    pesQueues.set(pid, []);
    const pes = concatChunks(chunks);
    if (pes.length < 9 || pes[0] !== 0 || pes[1] !== 0 || pes[2] !== 1) return;
    const pesLen = (pes[4] << 8) | pes[5];
    const ptsDtsFlags = (pes[7] >> 6) & 0x03;
    const headerLen = pes[8];
    const dataOffset = 9 + headerLen;
    if (dataOffset >= pes.length || (ptsDtsFlags & 0x02) === 0 || pes.length < 14) return;
    const dataEnd = pesLen > 0 ? Math.min(pes.length, 6 + pesLen) : pes.length;
    if (dataOffset >= dataEnd) return;
    const pts = readPts33(pes, 9);
    if (pts < minTs) minTs = pts;
    const payload = pes.subarray(dataOffset, dataEnd);
    if (pid === videoPid) videoPes.push({ payload, time: pts });
    else if (pid === audioPid) audioPes.push({ payload, time: pts });
  }

  for (let off = start; off + 188 <= bytes.length; off += 188) {
    if (bytes[off] !== 0x47) continue;
    const pusi = (bytes[off + 1] & 0x40) !== 0;
    const pid = ((bytes[off + 1] & 0x1f) << 8) | bytes[off + 2];
    const afc = (bytes[off + 3] >> 4) & 0x03;
    if ((afc & 0x01) === 0) continue;
    let payloadOff = off + 4;
    if ((afc & 0x02) !== 0) {
      const afLen = bytes[payloadOff];
      payloadOff += 1 + afLen;
    }
    if (payloadOff >= off + 188) continue;
    const payload = bytes.subarray(payloadOff, off + 188);

    if (pid === 0) {
      if (!pusi || payload.length < 1) continue;
      const ptr = payload[0];
      const sec = payload.subarray(1 + ptr);
      if (sec.length < 12 || sec[0] !== 0x00) continue;
      const secLen = ((sec[1] & 0x0f) << 8) | sec[2];
      const end = Math.min(sec.length, 3 + secLen - 4);
      for (let p = 8; p + 4 <= end; p += 4) {
        const progNum = (sec[p] << 8) | sec[p + 1];
        if (progNum !== 0) {
          pmtPid = ((sec[p + 2] & 0x1f) << 8) | sec[p + 3];
          break;
        }
      }
      continue;
    }

    if (pid === pmtPid) {
      if (!pusi || payload.length < 1) continue;
      const ptr = payload[0];
      const sec = payload.subarray(1 + ptr);
      if (sec.length < 16 || sec[0] !== 0x02) continue;
      const secLen = ((sec[1] & 0x0f) << 8) | sec[2];
      const end = Math.min(sec.length, 3 + secLen - 4);
      const progInfoLen = ((sec[10] & 0x0f) << 8) | sec[11];
      let p = 12 + progInfoLen;
      while (p + 5 <= end) {
        const streamType = sec[p];
        const elemPid = ((sec[p + 1] & 0x1f) << 8) | sec[p + 2];
        const esInfoLen = ((sec[p + 3] & 0x0f) << 8) | sec[p + 4];
        if (streamType === 0x1b && videoPid < 0) videoPid = elemPid;
        else if (streamType === 0x0f && audioPid < 0) audioPid = elemPid;
        p += 5 + esInfoLen;
      }
      continue;
    }

    if (pid === videoPid || pid === audioPid) {
      if (pusi) flushPes(pid);
      let list = pesQueues.get(pid);
      if (!list) {
        list = [];
        pesQueues.set(pid, list);
      }
      list.push(payload);
    }
  }

  if (videoPid >= 0) flushPes(videoPid);
  if (audioPid >= 0) flushPes(audioPid);

  const baseTs = Number.isFinite(minTs) ? minTs : 0;
  let sps: Uint8Array | undefined;
  let pps: Uint8Array | undefined;
  const video: DemuxedSample[] = [];
  for (const item of videoPes) {
    const nalus = splitAnnexBNalus(item.payload);
    const frameNalus: Uint8Array[] = [];
    let isKey = false;
    for (const nalu of nalus) {
      if (!nalu.length) continue;
      const nalType = nalu[0] & 0x1f;
      if (nalType === 7) sps = nalu;
      else if (nalType === 8) pps = nalu;
      else if (nalType === 9) continue;
      else {
        if (nalType === 5) isKey = true;
        frameNalus.push(nalu);
      }
    }
    if (!frameNalus.length) continue;
    let total = 0;
    for (const n of frameNalus) total += 4 + n.length;
    const avcc = new Uint8Array(total);
    let pos = 0;
    for (const n of frameNalus) {
      avcc[pos] = (n.length >>> 24) & 0xff;
      avcc[pos + 1] = (n.length >>> 16) & 0xff;
      avcc[pos + 2] = (n.length >>> 8) & 0xff;
      avcc[pos + 3] = n.length & 0xff;
      avcc.set(n, pos + 4);
      pos += 4 + n.length;
    }
    video.push({ data: avcc, time: item.time - baseTs, key: isKey });
  }

  let audioCodec = "";
  let sampleRate = 0;
  let channels = 0;
  let asc: Uint8Array | undefined;
  const audio: DemuxedSample[] = [];
  for (const item of audioPes) {
    const buf = item.payload;
    let i = 0;
    let frameIndex = 0;
    while (i + 7 <= buf.length) {
      if (buf[i] !== 0xff || (buf[i + 1] & 0xf6) !== 0xf0) {
        i++;
        continue;
      }
      const hasCrc = (buf[i + 1] & 0x01) === 0;
      const profile = ((buf[i + 2] >> 6) & 0x03) + 1;
      const freqIdx = (buf[i + 2] >> 2) & 0x0f;
      const chanCfg = ((buf[i + 2] & 0x01) << 2) | ((buf[i + 3] >> 6) & 0x03);
      const frameLen = ((buf[i + 3] & 0x03) << 11) | (buf[i + 4] << 3) | ((buf[i + 5] >> 5) & 0x07);
      const headerLen = hasCrc ? 9 : 7;
      if (frameLen <= headerLen || i + frameLen > buf.length || freqIdx >= ADTS_SAMPLE_RATES.length) break;
      const sr = ADTS_SAMPLE_RATES[freqIdx];
      if (!asc) {
        sampleRate = sr;
        channels = chanCfg || 2;
        audioCodec = `mp4a.40.${profile}`;
        asc = new Uint8Array([
          ((profile & 0x1f) << 3) | ((freqIdx >> 1) & 0x07),
          ((freqIdx & 0x01) << 7) | ((channels & 0x0f) << 3),
        ]);
      }
      audio.push({
        data: buf.subarray(i + headerLen, i + frameLen),
        time: (item.time - baseTs) + (frameIndex * 1024) / sr,
        key: true,
      });
      frameIndex++;
      i += frameLen;
    }
  }

  const vc: VideoDecoderConfig | undefined = sps && pps
    ? {
        codec: `avc1.${hex2(sps[1])}${hex2(sps[2])}${hex2(sps[3])}`,
        description: buildAvcC(sps, pps),
        optimizeForLatency: true,
      }
    : undefined;
  const ac: AudioDecoderConfig | undefined = asc
    ? { codec: audioCodec, sampleRate, numberOfChannels: channels, description: asc }
    : undefined;

  return { video, audio, vc, ac, label: vc ? vc.codec : undefined };
}

export function demuxFmp4Segment(initBytes: Uint8Array, segBytes: Uint8Array): DemuxedSegment {
  const file = createFile();
  let movie: Movie | undefined;
  file.onReady = m => { movie = m; };
  file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(initBytes.slice().buffer, 0));
  file.appendBuffer(MP4BoxBuffer.fromArrayBuffer(segBytes.slice().buffer, initBytes.byteLength));
  file.flush();
  const v = movie?.videoTracks[0];
  const a = movie?.audioTracks[0];
  if (!v || !a?.audio) throw Error("需要 H.264 + AAC fMP4 分片");

  const entry = (t: Track) => file.getTrackById(t.id).mdia.minf.stbl.stsd.entries[0];
  const stream = new DataStream();
  (entry(v) as unknown as { avcC: { write(out: DataStream): void } }).avcC.write(stream);
  type Descriptor = { findDescriptor(tag: number): Descriptor; data: Uint8Array };
  const asc = (entry(a) as unknown as { esds: { esd: Descriptor } }).esds.esd
    .findDescriptor(4).findDescriptor(5).data.slice();

  const readTrack = (track: Track, raw: Uint8Array): DemuxedSample[] => {
    const samples = file.getTrackSamplesInfo(track.id);
    const out: DemuxedSample[] = [];
    for (const s of samples) {
      const localOff = s.offset - initBytes.byteLength;
      if (localOff < 0 || localOff + s.size > raw.length) continue;
      out.push({
        data: raw.subarray(localOff, localOff + s.size),
        time: s.cts / s.timescale,
        key: s.is_sync,
      });
    }
    return out;
  };

  return {
    video: readTrack(v, segBytes),
    audio: readTrack(a, segBytes),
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
