export type DlnaBadgeKind = "idle" | "loading" | "mp4" | "hls" | "stopped" | "error";

export function formatDlnaTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
  const whole = Math.floor(seconds);
  const hours = Math.floor(whole / 3600);
  const mins = Math.floor((whole % 3600) / 60);
  const secs = whole % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  }
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function clampSeekSeconds(target: number, duration: number): number {
  if (!Number.isFinite(target) || target <= 0) return 0;
  if (!Number.isFinite(duration) || duration <= 0) return Math.max(0, target);
  return Math.max(0, Math.min(target, Math.max(0, duration - 0.1)));
}

export function clampVolume(volume: number): number {
  if (!Number.isFinite(volume)) return 100;
  return Math.max(0, Math.min(100, Math.round(volume)));
}

export function formatDlnaBadge(kind: DlnaBadgeKind, state: string): string {
  if (kind === "error") return "DLNA · 异常";
  if (kind === "stopped" || state === "STOPPED") return "DLNA · 已停止";
  if (kind === "loading") return "DLNA · 加载中";
  if (state === "PAUSED_PLAYBACK") {
    if (kind === "hls") return "DLNA · HLS · 已暂停";
    if (kind === "mp4") return "DLNA · MP4 · 已暂停";
    return "DLNA · 已暂停";
  }
  if (kind === "hls") return "DLNA · HLS";
  if (kind === "mp4") return "DLNA · MP4";
  return "DLNA · 待命";
}

export function formatDlnaStatePayload(
  state: "PLAYING" | "PAUSED_PLAYBACK" | "STOPPED" | "TRANSITIONING",
  positionSeconds: number,
  durationSeconds: number,
): string {
  const dur = Number.isFinite(durationSeconds)
    ? Math.max(0, Math.min(86_400, Math.floor(durationSeconds)))
    : 0;
  const pos = Number.isFinite(positionSeconds)
    ? Math.max(0, Math.min(dur, Math.floor(positionSeconds)))
    : 0;
  return `state ${state} ${pos} ${dur}`;
}
