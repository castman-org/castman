import type { SignalingRoom } from "./signaling-room.ts";
import type { PairingGrant } from "./pairing-grant.ts";

export interface Env {
  ASSETS?: Fetcher;
  APK_RELEASES?: KVNamespace;
  SIGNALING_ROOM: DurableObjectNamespace<SignalingRoom>;
  PAIRING_GRANT: DurableObjectNamespace<PairingGrant>;
  TURN_KEY_ID?: string;
  TURN_KEY_API_TOKEN?: string;
  CUSTOM_STUN_URLS?: string;
  CUSTOM_TURN_URL?: string;
  CUSTOM_TURN_USERNAME?: string;
  CUSTOM_TURN_CREDENTIAL?: string;
  CUSTOM_TURN_SECRET?: string;
  ACCESS_PASSCODE?: string;
}
