package com.niocast.webrtc

/**
 * Pure connection/recovery and hotspot-LAN policy helpers for Android WebRTC sessions.
 * Enforces zero-TURN / zero-STUN host-only LAN transport while keeping the data plane
 * completely decoupled from signaling WebSocket drops.
 */
object WebRtcSessionPolicy {

    const val DISCONNECTED_UNRECOVERABLE_MS = 30_000L
    const val HARD_FAILURE_GRACE_SIGNALING_ONLINE_MS = 6_000L
    const val HARD_FAILURE_GRACE_SIGNALING_OFFLINE_MS = 3_000L
    const val LAN_CONNECT_WATCHDOG_MS = 10_000L

    enum class DataPlaneSeverity {
        DISCONNECTED,
        FAILED,
        CHANNEL_CLOSED,
    }

    data class ParsedIceCandidate(
        val foundation: String,
        val component: Int,
        val protocol: String,
        val priority: Long,
        val address: String,
        val port: Int,
        val type: String,
        val tcpType: String? = null,
    )

    private val IPV6_PRIVATE_RE = Regex("^(fe80:|fd[0-9a-f]{2}:|fc[0-9a-f]{2}:)", RegexOption.IGNORE_CASE)

    /**
     * Parses a standard RFC 8839 / SDP ICE candidate line (with or without leading `a=` / `candidate:`).
     */
    fun parseIceCandidate(sdpLine: String): ParsedIceCandidate? {
        val trimmed = sdpLine.trim()
        if (trimmed.isEmpty()) return null
        val withoutAttr = if (trimmed.startsWith("a=", ignoreCase = true)) trimmed.substring(2) else trimmed
        val body = if (withoutAttr.startsWith("candidate:", ignoreCase = true)) {
            withoutAttr.substring("candidate:".length)
        } else {
            withoutAttr
        }
        val tokens = body.trim().split(Regex("\\s+"))
        if (tokens.size < 8) return null
        val foundation = tokens[0]
        val component = tokens[1].toIntOrNull() ?: return null
        val protocol = tokens[2].lowercase()
        val priority = tokens[3].toLongOrNull() ?: return null
        val address = tokens[4]
        val port = tokens[5].toIntOrNull() ?: return null

        var candType: String? = null
        var tcpType: String? = null
        var i = 6
        while (i + 1 < tokens.size) {
            when (tokens[i].lowercase()) {
                "typ" -> candType = tokens[i + 1].lowercase()
                "tcptype" -> tcpType = tokens[i + 1].lowercase()
            }
            i += 2
        }
        if (candType.isNullOrBlank()) return null

        return ParsedIceCandidate(
            foundation = foundation,
            component = component,
            protocol = protocol,
            priority = priority,
            address = address,
            port = port,
            type = candType,
            tcpType = tcpType,
        )
    }

    /**
     * Extracts the candidate address ONLY when the SDP line is a valid `typ host` candidate.
     */
    fun parseHostCandidateIp(sdpLine: String): String? {
        val parsed = parseIceCandidate(sdpLine) ?: return null
        return if (parsed.type == "host") parsed.address else null
    }

    fun filterSdpCandidates(sdp: String, allowCandidate: (String) -> Boolean): String =
        sdp.splitToSequence('\n')
            .filter { !it.startsWith("a=candidate:", ignoreCase = true) || allowCandidate(it) }
            .joinToString("\n")

    fun isWifiInterfaceCandidate(sdpLine: String, wifiIpv4: String?): Boolean {
        val address = parseHostCandidateIp(sdpLine) ?: return false
        return address == wifiIpv4 && isPrivateIpv4(address)
    }

    fun isMdnsHostname(address: String): Boolean {
        val clean = address.trim().lowercase()
        return clean.endsWith(".local") && clean.length > 6
    }

    fun parseIpv4ToInt(ip: String): Int? {
        val parts = ip.trim().split('.')
        if (parts.size != 4) return null
        var result = 0
        for (part in parts) {
            if (part.isEmpty() || part.length > 3) return null
            if (part.length > 1 && part[0] == '0') return null
            val v = part.toIntOrNull() ?: return null
            if (v !in 0..255) return null
            result = (result shl 8) or v
        }
        return result
    }

    fun isPrivateIpv4(ip: String): Boolean {
        val v = parseIpv4ToInt(ip) ?: return false
        val a = (v ushr 24) and 0xFF
        val b = (v ushr 16) and 0xFF
        return when {
            a == 10 -> true
            a == 172 && b in 16..31 -> true
            a == 192 && b == 168 -> true
            a == 169 && b == 254 -> true
            else -> false
        }
    }

    fun isLoopbackOrUnspecified(address: String): Boolean {
        val clean = address.trim().lowercase()
        if (clean.isEmpty() || clean == "::1" || clean == "::" || clean == "0.0.0.0") return true
        val v4 = parseIpv4ToInt(clean)
        if (v4 != null) {
            val firstOctet = (v4 ushr 24) and 0xFF
            if (firstOctet == 127 || firstOctet == 0) return true
        }
        return false
    }

    fun isPrivateIp(ip: String): Boolean {
        val clean = ip.trim()
        if (clean.isEmpty() || isLoopbackOrUnspecified(clean)) return false
        return isPrivateIpv4(clean) || IPV6_PRIVATE_RE.containsMatchIn(clean)
    }

    /**
     * Checks whether two IPv4 addresses belong to the same subnet for [prefixLength] (default /24).
     */
    fun isSameSubnet(ipA: String, ipB: String, prefixLength: Int = 24): Boolean {
        if (prefixLength !in 0..32) return false
        val a = parseIpv4ToInt(ipA) ?: return false
        val b = parseIpv4ToInt(ipB) ?: return false
        val mask = if (prefixLength == 0) 0 else (-1 shl (32 - prefixLength))
        return (a and mask) == (b and mask)
    }

    /**
     * Validates that an ICE candidate is a hotspot-LAN `typ host` candidate.
     *
     * When [wifiIpv4] is provided (outbound Android filtering while Wi-Fi is up), IPv4 host
     * candidates from non-Wi-Fi interfaces (e.g. cellular `rmnet`/`ccmni`) are strictly excluded
     * by requiring either an exact IP match or same-subnet match with [wifiIpv4]/[wifiPrefixLength].
     * When [allowMdns] is true (inbound browser candidates), `.local` mDNS host candidates are allowed.
     */
    fun isLanHostCandidate(
        sdpLine: String,
        wifiIpv4: String? = null,
        wifiPrefixLength: Int = 24,
        allowMdns: Boolean = false,
    ): Boolean {
        val parsed = parseIceCandidate(sdpLine) ?: return false
        if (parsed.type != "host") return false
        val addr = parsed.address.trim()
        if (isLoopbackOrUnspecified(addr)) return false

        if (isMdnsHostname(addr)) {
            return allowMdns
        }

        val isV4 = parseIpv4ToInt(addr) != null
        if (!wifiIpv4.isNullOrBlank()) {
            return if (isV4) {
                isPrivateIpv4(addr) && (addr == wifiIpv4 || isSameSubnet(addr, wifiIpv4, wifiPrefixLength))
            } else {
                // Exclude IPv6 cellular addresses when an active Wi-Fi IPv4 interface is known;
                // only link-local / ULA could ever be local LAN, and car hotspots are IPv4-first.
                false
            }
        }

        return isPrivateIp(addr)
    }

    /**
     * Classifies the active ICE candidate pair into a hotspot-LAN transport path:
     * `"lan-udp"` | `"lan-tcp"` | `"lan-prflx"` | `"unknown"`.
     */
    fun classifyTransportPath(
        localType: String,
        remoteType: String,
        localIp: String,
        remoteIp: String,
        protocol: String = "udp",
    ): String {
        val local = localType.lowercase()
        val remote = remoteType.lowercase()
        val proto = protocol.lowercase()

        if (local == "relay" || remote == "relay" || local == "srflx" || remote == "srflx") {
            return "unknown"
        }

        val hasPrflx = local == "prflx" || remote == "prflx"
        if (hasPrflx) {
            val localOk = local == "host" || localIp.isBlank() || isPrivateIp(localIp) || isMdnsHostname(localIp)
            val remoteOk = remote == "host" || remoteIp.isBlank() || isPrivateIp(remoteIp) || isMdnsHostname(remoteIp)
            return if (localOk && remoteOk) "lan-prflx" else "unknown"
        }

        if (local == "host" && remote == "host") {
            return if (proto == "tcp") "lan-tcp" else "lan-udp"
        }

        if (local == "host" || remote == "host") {
            return if (proto == "tcp") "lan-tcp" else "lan-udp"
        }

        return "unknown"
    }

    fun isLanTransportPath(path: String): Boolean {
        return path == "lan-udp" || path == "lan-tcp" || path == "lan-prflx"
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
     * Signaling `peer.offline(web)` must NOT tear down an active or locally self-healing
     * WebRTC LAN data plane (data travels directly over car Wi-Fi hotspot).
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
     * cleaning up DisplayHostDaemon virtual displays.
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
