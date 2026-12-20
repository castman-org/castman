export function channelMatches(url: URL, preview: boolean): boolean {
  const values = url.searchParams.getAll("channel");
  if (values.length > 1) return false;
  return (values[0] ?? "stable") === (preview ? "preview" : "stable");
}
