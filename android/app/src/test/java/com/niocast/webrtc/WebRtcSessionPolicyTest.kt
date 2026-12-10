package com.niocast.webrtc

import com.niocast.network.HotspotNetworkGuard
import com.niocast.network.HotspotWifiSnapshot
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WebRtcSessionPolicyTest {

    @Test
    fun classifyTransportPathSupportsLanUdpTcpPrflxAndRejectsRelaySrflx() {
        assertEquals(
            "lan-udp",
            WebRtcSessionPolicy.classifyTransportPath("host", "host", "192.168.43.1", "192.168.43.88", "udp"),
        )
        assertEquals(
            "lan-tcp",
            WebRtcSessionPolicy.classifyTransportPath("host", "host", "192.168.43.1", "192.168.43.88", "tcp"),
        )
        assertEquals(
            "lan-prflx",
            WebRtcSessionPolicy.classifyTransportPath("host", "prflx", "192.168.43.1", "192.168.43.88", "udp"),
        )
        assertEquals(
            "unknown",
            WebRtcSessionPolicy.classifyTransportPath("host", "relay", "192.168.43.1", "162.159.192.1", "udp"),
        )
        assertEquals(
            "unknown",
            WebRtcSessionPolicy.classifyTransportPath("srflx", "srflx", "1.2.3.4", "5.6.7.8", "udp"),
        )
    }

    @Test
    fun parseHostCandidateIpExtractsOnlyTypHost() {
        val udpHost = "candidate:1234 1 udp 2122260223 192.168.43.88 54321 typ host generation 0"
        val tcpHost = "a=candidate:5678 1 tcp 1518280447 192.168.43.1 9 typ host tcptype active"
        val mdnsHost = "candidate:99 1 udp 2122260223 abcd-1234.local 51111 typ host"
        val srflx = "candidate:12 1 udp 1686052607 203.0.113.5 50000 typ srflx raddr 192.168.43.88 rport 54321"
        val relay = "candidate:34 1 udp 41885439 162.159.192.1 40000 typ relay"

        assertEquals("192.168.43.88", WebRtcSessionPolicy.parseHostCandidateIp(udpHost))
        assertEquals("192.168.43.1", WebRtcSessionPolicy.parseHostCandidateIp(tcpHost))
        assertEquals("abcd-1234.local", WebRtcSessionPolicy.parseHostCandidateIp(mdnsHost))
        assertNull(WebRtcSessionPolicy.parseHostCandidateIp(srflx))
        assertNull(WebRtcSessionPolicy.parseHostCandidateIp(relay))
        assertNull(WebRtcSessionPolicy.parseHostCandidateIp("not a candidate"))
    }

    @Test
    fun isLanHostCandidateEnforcesWifiSubnetAndRejectsCellularAndNonHost() {
        val wifiCand = "candidate:1 1 udp 2122260223 192.168.43.88 54321 typ host"
        val tcpWifiCand = "candidate:2 1 tcp 1518280447 192.168.43.88 9 typ host tcptype passive"
        val cellularTenCand = "candidate:3 1 udp 2122260223 10.123.45.67 54322 typ host"
        val cellularCgnatCand = "candidate:4 1 udp 2122260223 100.64.12.34 54323 typ host"
        val loopbackCand = "candidate:5 1 udp 2122260223 127.0.0.1 54324 typ host"
        val publicCand = "candidate:6 1 udp 2122260223 8.8.8.8 54325 typ host"
        val mdnsCand = "candidate:7 1 udp 2122260223 e3b0c442.local 54326 typ host"
        val relayCand = "candidate:8 1 udp 41885439 192.168.43.88 54327 typ relay"

        // Outbound with active Wi-Fi IPv4 192.168.43.88/24
        assertTrue(WebRtcSessionPolicy.isLanHostCandidate(wifiCand, wifiIpv4 = "192.168.43.88", wifiPrefixLength = 24))
        assertTrue(WebRtcSessionPolicy.isLanHostCandidate(tcpWifiCand, wifiIpv4 = "192.168.43.88", wifiPrefixLength = 24))
        assertFalse(WebRtcSessionPolicy.isLanHostCandidate(cellularTenCand, wifiIpv4 = "192.168.43.88", wifiPrefixLength = 24))
        assertFalse(WebRtcSessionPolicy.isLanHostCandidate(cellularCgnatCand, wifiIpv4 = "192.168.43.88", wifiPrefixLength = 24))
        assertFalse(WebRtcSessionPolicy.isLanHostCandidate(loopbackCand, wifiIpv4 = "192.168.43.88", wifiPrefixLength = 24))
        assertFalse(WebRtcSessionPolicy.isLanHostCandidate(publicCand, wifiIpv4 = "192.168.43.88", wifiPrefixLength = 24))
        assertFalse(WebRtcSessionPolicy.isLanHostCandidate(mdnsCand, wifiIpv4 = "192.168.43.88", allowMdns = false))
        assertFalse(WebRtcSessionPolicy.isLanHostCandidate(relayCand, wifiIpv4 = "192.168.43.88"))

        val carCand = "candidate:9 1 udp 2122260223 192.168.43.1 54321 typ host"
        assertTrue(WebRtcSessionPolicy.isWifiInterfaceCandidate(wifiCand, "192.168.43.88"))
        assertFalse(WebRtcSessionPolicy.isWifiInterfaceCandidate(carCand, "192.168.43.88"))
        assertFalse(WebRtcSessionPolicy.isWifiInterfaceCandidate(wifiCand, null))
        val sdp = "v=0\r\na=$wifiCand\r\na=$relayCand\r\na=$carCand\r\na=mid:0\r\n"
        assertEquals("v=0\r\na=$wifiCand\r\na=mid:0\r\n", WebRtcSessionPolicy.filterSdpCandidates(sdp) {
            WebRtcSessionPolicy.isWifiInterfaceCandidate(it, "192.168.43.88")
        })

        // Inbound browser candidates allow private IPv4 and .local mDNS host
        assertTrue(WebRtcSessionPolicy.isLanHostCandidate(mdnsCand, wifiIpv4 = null, allowMdns = true))
        assertTrue(WebRtcSessionPolicy.isLanHostCandidate(wifiCand, wifiIpv4 = null, allowMdns = true))
        assertFalse(WebRtcSessionPolicy.isLanHostCandidate(publicCand, wifiIpv4 = null, allowMdns = true))
    }

    @Test
    fun isSameSubnetValidatesPrefixMasksCorrectly() {
        assertTrue(WebRtcSessionPolicy.isSameSubnet("192.168.43.1", "192.168.43.88", 24))
        assertFalse(WebRtcSessionPolicy.isSameSubnet("192.168.43.1", "192.168.44.88", 24))
        assertTrue(WebRtcSessionPolicy.isSameSubnet("192.168.43.1", "192.168.44.88", 16))
        assertTrue(WebRtcSessionPolicy.isSameSubnet("172.20.10.1", "172.20.10.14", 28))
        assertFalse(WebRtcSessionPolicy.isSameSubnet("172.20.10.1", "172.20.10.20", 28))
        assertFalse(WebRtcSessionPolicy.isSameSubnet("invalid", "192.168.43.1", 24))
        assertFalse(WebRtcSessionPolicy.isSameSubnet("192.168.43.1", "192.168.43.2", 33))
    }

    @Test
    fun hotspotNetworkGuardClassifiesBandsAndMismatchReasons() {
        assertEquals("2.4g", HotspotNetworkGuard.freqMhzToBand(2437))
        assertEquals("5g", HotspotNetworkGuard.freqMhzToBand(5180))
        assertEquals("6g", HotspotNetworkGuard.freqMhzToBand(6115))
        assertEquals("unknown", HotspotNetworkGuard.freqMhzToBand(null))
        assertEquals("unknown", HotspotNetworkGuard.freqMhzToBand(0))

        val noWifi = HotspotNetworkGuard.diagnoseNetworkMismatch(
            phoneSnapshot = HotspotWifiSnapshot(wifiConnected = false),
            remoteHostIps = listOf("192.168.43.1"),
            sawMdnsCandidate = false,
        )
        assertEquals("no_wifi", noWifi.reason)

        val mismatch = HotspotNetworkGuard.diagnoseNetworkMismatch(
            phoneSnapshot = HotspotWifiSnapshot(wifiConnected = true, wifiIp = "192.168.1.50", prefixLength = 24),
            remoteHostIps = listOf("192.168.43.1"),
            sawMdnsCandidate = false,
        )
        assertEquals("subnet_mismatch", mismatch.reason)
        assertEquals("192.168.1.50", mismatch.phoneWifiIp)
        assertEquals("192.168.43.1", mismatch.carHostIp)

        val mdns = HotspotNetworkGuard.diagnoseNetworkMismatch(
            phoneSnapshot = HotspotWifiSnapshot(wifiConnected = true, wifiIp = "192.168.43.88", prefixLength = 24),
            remoteHostIps = emptyList(),
            sawMdnsCandidate = true,
        )
        assertEquals("mdns_masked", mdns.reason)

        val blocked = HotspotNetworkGuard.diagnoseNetworkMismatch(
            phoneSnapshot = HotspotWifiSnapshot(wifiConnected = true, wifiIp = "192.168.43.88", prefixLength = 24),
            remoteHostIps = listOf("192.168.43.1"),
            sawMdnsCandidate = false,
        )
        assertEquals("lan_blocked", blocked.reason)
    }

    @Test
    fun resolveEffectiveStatePrioritizesHardFailuresOverStaleIceCompleted() {
        assertEquals("FAILED", WebRtcSessionPolicy.resolveEffectiveState("FAILED", "COMPLETED"))
        assertEquals("CLOSED", WebRtcSessionPolicy.resolveEffectiveState("CLOSED", "CONNECTED"))
        assertEquals("DISCONNECTED", WebRtcSessionPolicy.resolveEffectiveState("CONNECTED", "DISCONNECTED"))
        assertEquals("CONNECTED", WebRtcSessionPolicy.resolveEffectiveState("CONNECTED", "COMPLETED"))
        assertEquals("CONNECTING", WebRtcSessionPolicy.resolveEffectiveState("CONNECTING", "CHECKING"))
    }

    @Test
    fun shouldIgnoreSignalingPeerLeftProtectsActiveAndRecoveringSessions() {
        assertTrue(WebRtcSessionPolicy.shouldIgnoreSignalingPeerLeft(true, "CONNECTED"))
        assertTrue(WebRtcSessionPolicy.shouldIgnoreSignalingPeerLeft(true, "DISCONNECTED"))
        assertTrue(WebRtcSessionPolicy.shouldIgnoreSignalingPeerLeft(true, "CONNECTING"))
        assertFalse(WebRtcSessionPolicy.shouldIgnoreSignalingPeerLeft(false, "CONNECTED"))
        assertFalse(WebRtcSessionPolicy.shouldIgnoreSignalingPeerLeft(true, "FAILED"))
        assertFalse(WebRtcSessionPolicy.shouldIgnoreSignalingPeerLeft(true, "CLOSED"))
        assertFalse(WebRtcSessionPolicy.shouldIgnoreSignalingPeerLeft(true, "IDLE"))
    }

    @Test
    fun computeFailureWatchdogDelayGivesLongWindowForDisconnectedAndShortGraceForHardFailure() {
        assertEquals(
            WebRtcSessionPolicy.DISCONNECTED_UNRECOVERABLE_MS,
            WebRtcSessionPolicy.computeFailureWatchdogDelayMs(
                WebRtcSessionPolicy.DataPlaneSeverity.DISCONNECTED,
                signalingConnected = false,
            ),
        )
        assertEquals(
            WebRtcSessionPolicy.HARD_FAILURE_GRACE_SIGNALING_ONLINE_MS,
            WebRtcSessionPolicy.computeFailureWatchdogDelayMs(
                WebRtcSessionPolicy.DataPlaneSeverity.FAILED,
                signalingConnected = true,
            ),
        )
        assertEquals(
            WebRtcSessionPolicy.HARD_FAILURE_GRACE_SIGNALING_OFFLINE_MS,
            WebRtcSessionPolicy.computeFailureWatchdogDelayMs(
                WebRtcSessionPolicy.DataPlaneSeverity.CHANNEL_CLOSED,
                signalingConnected = false,
            ),
        )
    }
}
