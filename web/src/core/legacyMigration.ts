// NIO Cast releases used the workflow run number for both the patch and code.
export function isLegacyPhone(name?: string, code?: number): boolean {
  return typeof code === "number" && Number.isInteger(code) &&
    code >= 101 && code <= 155 && name === `1.0.${code - 100}`;
}

export const migrationDelay = 24 * 60 * 60 * 1000;

export function reminderDue(dismissedAt: number, now: number): boolean {
  return !Number.isFinite(dismissedAt) || dismissedAt <= 0 ||
    dismissedAt > now || now - dismissedAt >= migrationDelay;
}
