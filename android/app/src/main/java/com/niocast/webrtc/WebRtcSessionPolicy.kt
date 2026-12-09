package com.niocast.webrtc

/**
 * Pure connection/recovery policy helpers for Android WebRTC sessions,
 * ensuring LAN-direct casting stays completely unaffected by public signaling drops
 * and only tears down when the data plane itself fails unrecoverably.
 */
object WebRtcSessionPolicy {

    const val DISCONNECTED_UNRECOVERABLE_MS = 30_000L
    const val HARD_FAILURE_GRACE_SIGNALING_ONLINE_MS = 6_000L
    const val HARD_FAILURE_GRACE_SIGNALING_OFFLINE_MS = 3_000L

    enum class DataPlaneSeverity {
        DISCONNECTED,
        FAILED,
        CHANNEL_CLOSED,
    }

    private val PRIVATE_IP_RE = Regex(
        "^(10\\.|192\\.168\\.|172\\.(1[6-9]|2\\d|3[01])\\.|fe80:|fd)",
        RegexOption.IGNORE_CASE,
    )

    fun isPrivateIp(ip: String): Boolean {
        return ip.isNotBlank() && PRIVATE_IP_RE.containsMatchIn(ip)
    }

    fun classifyTransportPath(
        localType: String,
        remoteType: String,
        localIp: String,
        remoteIp: String,
    ): String {
        val local = localType.lowercase()
        val remote = remoteType.lowercase()
        return when {
            local == "relay" || remote == "relay" -> "relay"
            (local == "host" && remote == "host") ||
                (local == "host" && remote == "prflx" && (remoteIp.isBlank() || isPrivateIp(remoteIp))) ||
                (remote == "host" && local == "prflx" && (localIp.isBlank() || isPrivateIp(localIp))) -> "host"
            local == "srflx" || remote == "srflx" -> "srflx"
            local == "prflx" || remote == "prflx" -> "prflx"
            local == "host" || remote == "host" -> "host"
            else -> "unknown"
        }
    }

    /**
     * Resolves a single effective display/lifecycle state from PeerConnectionState and IceConnectionState.
     * Hard failures always take precedence over stale `COMPLETED` ICE states.
     */
    fun resolveEffectiveState(connState: String, iceState: String): String {
        return when {
            connState == "FAILED" || iceState == "FAILED" -> "FAILED"
            connState == "CLOSED" || iceState == "CLOSED" -> "CLOSED"
            connState == "DISCONNECTED" || iceState == "DISCONNECTED" -> "DISCONNECTED"
            connState == "CONNECTED" || iceState == "CONNECTED" || iceState == "COMPLETED" -> "CONNECTED"
            connState == "CONNECTING" || iceState == "CHECKING" -> "CONNECTING"
            else -> connState.ifBlank { "IDLE" }
        }
    }

    /**
     * Signaling `peerLeft(web)` must NOT tear down an active or locally self-healing
     * WebRTC data plane (especially LAN direct where data does not traverse public internet).
     */
    fun shouldIgnoreSignalingPeerLeft(
        hasPeerConnection: Boolean,
        effectiveWebRtcState: String,
    ): Boolean {
        if (!hasPeerConnection) return false
        return effectiveWebRtcState == "CONNECTED" ||
            effectiveWebRtcState == "DISCONNECTED" ||
            effectiveWebRtcState == "CONNECTING"
    }

    /**
     * Computes how long to wait before declaring the data plane unrecoverably dead and
     * cleaning up CastDaemon virtual displays.
     *
     * - `DISCONNECTED`: 30s (RFC 7675 ICE consent timeout) to let LAN/P2P self-heal locally.
     * - `FAILED` / `CHANNEL_CLOSED`: 6s when signaling is online (allows web-initiated `startOffer`
     *   rebuild without losing virtual displays), or 3s when signaling is offline.
     */
    fun computeFailureWatchdogDelayMs(
        severity: DataPlaneSeverity,
        signalingConnected: Boolean,
    ): Long {
        return when (severity) {
            DataPlaneSeverity.DISCONNECTED -> DISCONNECTED_UNRECOVERABLE_MS
            DataPlaneSeverity.FAILED,
            DataPlaneSeverity.CHANNEL_CLOSED,
            -> if (signalingConnected) {
                HARD_FAILURE_GRACE_SIGNALING_ONLINE_MS
            } else {
                HARD_FAILURE_GRACE_SIGNALING_OFFLINE_MS
            }
        }
    }
}
