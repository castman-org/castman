import type { SignalingRoom } from "./signaling-room.ts";
import type { PairingGrant } from "./pairing-grant.ts";

export interface Env {
  CHANNEL?: "preview" | "stable";
  PREVIEW_APK?: string;
  STABLE_APK?: string;
  LOG_LIMIT?: RateLimit;
  ASSETS?: Fetcher;
  APK_RELEASES?: KVNamespace;
  SIGNALING_ROOM: DurableObjectNamespace<SignalingRoom>;
  PAIRING_GRANT: DurableObjectNamespace<PairingGrant>;
  ACCESS_PASSCODE?: string;
}
