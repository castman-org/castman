declare const __PREVIEW__: boolean;

export const preview = typeof __PREVIEW__ !== "undefined" && __PREVIEW__;
export const channel = preview ? "preview" : "stable";

export function acceptsChannel(value: unknown, local: string = channel) {
  return (value === undefined ? "stable" : value) === local;
}

export function channelUrl(path: string, local: string = channel): string {
  if (local !== "preview" || !path.startsWith("/api/")) return path;
  return path + (path.includes("?") ? "&" : "?") + "channel=preview";
}
