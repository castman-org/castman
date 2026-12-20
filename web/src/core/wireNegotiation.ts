import { channel, acceptsChannel } from "./channel.ts";
import { WIRE_VERSION } from "@castman/shared";

// Advertise only implemented codecs/framing. Adding a version requires a codec dispatch path.
export const webProtocol = {
  channel,
  versions: [WIRE_VERSION],
  capabilities: ["lan_signal", "notification_sync", "video_h264", "audio_opus", "multi_display", "touch_injection", "diagnostic_health"],
};

export function highestCommon(local: number[], remote: unknown): number | null {
  if (!Array.isArray(remote) || !remote.length || remote.length > 15 ||
      remote.some(v => !Number.isInteger(v) || v < 1 || v > 15)) return null;
  return Math.max(0, ...local.filter(v => remote.includes(v))) || null;
}

export function selectOfferProtocol(raw: unknown) {
  const legacy = raw === undefined;
  const offer = legacy ? { versions: [1], selected: 1, capabilities: [] } : raw;
  if (!offer || typeof offer !== "object" || !("versions" in offer) || !("selected" in offer)) return null;
  if (!acceptsChannel("channel" in offer ? offer.channel : undefined)) return null;
  const selected = highestCommon(webProtocol.versions, offer.versions);
  if (!selected || selected !== offer.selected) return null;
  const caps = "capabilities" in offer ? offer.capabilities : [];
  if (!Array.isArray(caps) || caps.length > 64 || caps.some(c => typeof c !== "string" || c.length > 64)) return null;
  return {
    webSupportedVersions: webProtocol.versions,
    androidSupportedVersions: offer.versions as number[],
    negotiatedVersion: selected,
    legacyClient: legacy,
    compatibilityMode: legacy || selected < Math.max(...webProtocol.versions, ...(offer.versions as number[])),
    capabilities: webProtocol.capabilities.filter(c => caps.includes(c)),
  };
}

export type SessionProtocol = NonNullable<ReturnType<typeof selectOfferProtocol>>;

export function protocolLabel(protocol: SessionProtocol | null): string {
  if (!protocol) return "待协商";
  return `v${protocol.negotiatedVersion}${protocol.compatibilityMode ? " · 兼容模式" : ""}`;
}
