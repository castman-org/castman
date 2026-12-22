# Castman Invariants

Hard constraints whose **Why** is not obvious from reading a single file. Read before modifying cross-end protocol, WebRTC, or Android privileged/daemon code.

## 1. Cross-Language Protocol Mirror (TS <-> Kotlin)
- `shared/src/protocol.ts`, `shared/src/framing.ts`, and `web/src/core/wireNegotiation.ts` are manually mirrored in `android/app/src/main/java/org/castman/protocol/CastmanProtocol.kt` and `WireNegotiation.kt`.
- Any change to `NC_CMD`, `"NV"` (16 B) / `"NA"` (12 B) headers, or wire negotiation MUST update both ends and `shared/protocol-contract.json`.
- Historical clients omitting protocol declarations MUST default to v1 compatibility. Incompatible, malformed, or conflicting negotiations MUST abort with an actionable update prompt and stop automatic retries.

An app entry with optional `carUi: true` advertises an enabled, exported UCAR launcher from the Android allowlist. Only then may a browser request `uiMode: "car"` on `surface.open` or `surface.relaunch`. Missing, unknown or unsupported modes use the native launcher. Component names and launch arguments are selected locally by the daemon. A failed car launch falls back once in the same slot and reports `surface.uiFallback` with its stage and package.

## 2. Zero-TURN / Zero-STUN Car-Hotspot LAN Transport
- Both Web and Android intentionally construct `PeerConnection` with empty `iceServers` (`typ host` + ICE-TCP passive) so active casting stays 100% inside the car Wi-Fi hotspot and survives public internet drops. Never reintroduce public `stun:` or `turn:` servers.
- Video (`nc.video.0..2`) and audio (`nc.audio`) DataChannels are isolated with `ordered=true, maxRetransmits=1` (PR-SCTP prevents cross-slot head-of-line blocking and 1.2 s IDR freezes).
- Keep `DEFAULT_VIDEO_CHUNK_BYTES = 4096` (`u16` chunk count) and the `24/30/60 fps` ladder—avoid `45 fps`, which creates 1:2:1:2 beat jitter on 60 Hz car displays.

## 3. Android Privileged Daemon (`UID-2000`) & OS Limits
- `CastmanSessionService` MUST stay `foregroundServiceType="mediaPlayback"` and MUST NOT include `dataSync` (Android 15 enforces a 6-hour cumulative cap on `dataSync` FGS and throws fatal `RemoteServiceException`).
- Keep `127.0.0.1` authenticated loopback TCP (`"NC"` 20 B framing) between the App and `DisplayHostDaemon`; do NOT replace it with an abstract `LocalServerSocket` across `untrusted_app -> shell` (blocked by SELinux).
- Android 14–16 physical screen-off requires reflecting `DisplayControl` via `/system/framework/services.jar`. `FLAG_SECURE` windows render black by OS design. HarmonyOS NEXT 5.0+ lacks AOSP/ADB and is unsupported.

## 4. Car Browser WebCodecs, Cloudflare Storage & Privacy
- Never queue decoded `VideoFrame` objects in WebCodecs (exhausts car GPU surface pools and deadlocks decoding); buffer only pre-decode compressed chunks with single-slot `rAF` rendering.
- Cloudflare Worker carries NO media, audio, or input traffic—only SPA assets, signaling/pairing SQLite DOs (`SignalingRoom`, `PairingGrant` using additive `ALTER TABLE` migrations), APK release proxy, and 7-day TTL gzipped diagnostic logs in `APK_RELEASES` KV.
- Diagnostics MUST exclude tokens, pairing credentials, SDP, LAN IPs, notification text, and input text, and must never interrupt casting.
- `org.castman` is strictly isolated from the legacy NIO Cast app (`legacy/`); never mix KV manifests, signing keys, or `versionCode` across channels.

## 5. Remote wake for inactive paired browsers
- Optional `/ws/wake/<room>` sockets require the stored phone ID, browser ID and positive pairing epoch. They receive a reduced `pairing.state` snapshot including the browser label. Only timestamped `pairing.update_label` commands for the authenticated epoch are accepted. They must never participate in peer presence, occupancy, signaling relay or media.
- Revoke watchers on pairing changes. Android may switch only for a live, unexpired request from a still-saved pairing and must not replay a previously handled request. Unsupported servers retain manual switching through the normal room socket.
- Optional `browserKind` is a display hint from the admitted browser, independent of its editable label. Only pass a known type identifier in pairing and wake snapshots, never the raw user agent. Older clients may omit it.
- Optional `browserLabelAt` is the edit time in Unix milliseconds. Replay only newer edits on reconnect. Equal timestamps retain the server value. Never advance the timestamp merely by connecting.

## 6. DLNA Video Casting Relay
- Only start the LAN SSDP/UPnP DLNA renderer and open `nc.dlna` when both peers negotiate `dlna_video` (or in explicit local debug PoC harnesses). Stop the renderer immediately on session end or transport loss.
- Media URL fetching in `DlnaMediaRelay` MUST block loopback/link-local/RFC-1918/ULA destinations (while permitting fake-ip `198.18.0.0/15` TUN proxies and optionally `samePhoneIp` for local phone caches), enforce an 8 GiB max source size, and reject encrypted `#EXT-X-KEY` HLS playlists.
- Chunk large HLS manifest JSON over `nc.dlna` with `hls-part`/`hls-end` (<=4096 chars/frame) and never record raw media URLs or titles in diagnostic logs.
