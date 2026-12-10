/**
 * Constant-time passcode verification using Web Crypto SHA-256 digest comparison.
 */
export async function verifyPasscode(
  provided: string | null | undefined,
  expected: string | undefined,
): Promise<boolean> {
  if (!expected || expected.trim() === "") {
    return true;
  }
  if (!provided) {
    return false;
  }
  const enc = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(provided)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const a = new Uint8Array(hashA);
  const b = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}
