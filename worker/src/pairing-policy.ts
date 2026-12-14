import { isValidRoomId } from "@castman/shared";

export type ResolvePairingRoomResult =
  | { ok: true; roomId: string; reused: boolean }
  | { ok: false; error: "INVALID_ROOM_ID"; message: string };

/**
 * Resolves the target roomId for `/api/pairing/start`.
 * - When `requestedRoomId` is omitted or blank, creates a fresh roomId.
 * - When provided and valid, binds the new 6-digit pairing code to the existing roomId
 *   so page refreshes and pairing-code refreshes do not rotate the room.
 * - When provided but malformed, returns `INVALID_ROOM_ID` so the client can treat the
 *   persisted room as unrecoverable and regenerate a clean one.
 */
export function resolvePairingRoomId(
  requestedRoomId: unknown,
  generateRoomId: () => string,
): ResolvePairingRoomResult {
  if (requestedRoomId === undefined || requestedRoomId === null) {
    return { ok: true, roomId: generateRoomId(), reused: false };
  }
  if (typeof requestedRoomId !== "string") {
    return {
      ok: false,
      error: "INVALID_ROOM_ID",
      message: "Invalid roomId format",
    };
  }
  const trimmed = requestedRoomId.trim();
  if (trimmed.length === 0) {
    return { ok: true, roomId: generateRoomId(), reused: false };
  }
  if (!isValidRoomId(trimmed)) {
    return {
      ok: false,
      error: "INVALID_ROOM_ID",
      message: "Invalid roomId format",
    };
  }
  return { ok: true, roomId: trimmed, reused: true };
}

/**
 * Sanitizes an optional client-supplied label or identifier by stripping ASCII
 * control characters, trimming whitespace, and truncating to `maxLen`.
 */
export function sanitizeLabel(
  value: unknown,
  maxLen = 64,
): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (cleaned.length === 0) return undefined;
  return cleaned.slice(0, maxLen);
}
