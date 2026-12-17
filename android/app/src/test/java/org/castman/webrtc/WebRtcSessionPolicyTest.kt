package org.castman.webrtc

import org.castman.network.HotspotNetworkGuard
import java.net.InetAddress
import org.castman.network.WifiLink
import org.castman.network.HotspotWifiSnapshot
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

        val wifi = HotspotWifiSnapshot(wifiConnected = true, links = listOf(
            WifiLink(InetAddress.getByName("192.168.43.88"), 24),
            WifiLink(InetAddress.getByName("100.72.1.9"), 27),
            WifiLink(InetAddress.getByName("fd00::2"), 64),
        ))
        val carCand = wifiCand.replace("192.168.43.88", "192.168.43.1")
        for (line in listOf(wifiCand, tcpWifiCand, wifiCand.replace("192.168.43.88", "fd00:0:0:0:0:0:0:2"))) {
            assertTrue(wifi.allowsCandidate(line, local = true))
        }
        for (line in listOf(carCand, cellularTenCand, cellularCgnatCand, loopbackCand, publicCand, mdnsCand, relayCand)) {
            assertFalse(wifi.allowsCandidate(line, local = true))
        }
        assertFalse(wifi.copy(wifiConnected = false).allowsCandidate(wifiCand, local = true))
        for (host in listOf(
            "192.168.43.1",
            "100.72.1.30",
            "fd00::1",
            "fd00:1::1",
            "172.20.41.14",
            "10.0.0.1",
            "192.168.205.116",
            "e3b0c442.local",
        )) {
            assertTrue(wifi.allowsCandidate(wifiCand.replace("192.168.43.88", host), local = false))
        }
        for (host in listOf("100.72.1.32", "2001:4860:4860::8888", "8.8.8.8", "127.0.0.1")) {
            assertFalse(wifi.allowsCandidate(wifiCand.replace("192.168.43.88", host), local = false))
        }
        val sdp = "v=0\r\na=$wifiCand\r\na=$relayCand\r\na=$carCand\r\na=mid:0\r\n"
        assertEquals("v=0\r\na=$wifiCand\r\na=mid:0\r\n", WebRtcSessionPolicy.filterSdpCandidates(sdp) {
            wifi.allowsCandidate(it, local = true)
        })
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

        val vpnBlocked = HotspotNetworkGuard.diagnoseNetworkMismatch(
            phoneSnapshot = HotspotWifiSnapshot(
                wifiConnected = true,
                wifiIp = "192.168.205.58",
                prefixLength = 24,
                vpnActive = true,
                vpnBlocksWifiBind = true,
            ),
            remoteHostIps = listOf("172.20.41.14"),
            sawMdnsCandidate = false,
            localUdpCandidateCount = 0,
        )
        assertEquals("lan_blocked", vpnBlocked.reason)
        assertTrue(vpnBlocked.detail.contains("允许应用绕过 VPN"))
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

    @Test
    fun effectiveVideoBufferedLimitAllowsPostIdrPFramesAndRevertsAfterGraceWindow() {
        val baseP = 256 * 1024L
        val idrMax = 1024 * 1024L

        assertEquals(
            idrMax,
            WebRtcSessionPolicy.computeEffectiveVideoBufferedLimit(
                isKeyOrConfig = true,
                nowElapsedMs = 5_000L,
                lastIdrSentElapsedMs = 0L,
                lastIdrBytes = 0L,
                basePFrameLimit = baseP,
                idrLimit = idrMax,
            ),
        )

        val idrBytes = 420 * 1024L
        assertEquals(
            idrBytes + baseP,
            WebRtcSessionPolicy.computeEffectiveVideoBufferedLimit(
                isKeyOrConfig = false,
                nowElapsedMs = 5_016L,
                lastIdrSentElapsedMs = 5_000L,
                lastIdrBytes = idrBytes,
                basePFrameLimit = baseP,
                idrLimit = idrMax,
                idrDrainGraceMs = 350L,
            ),
        )

        assertEquals(
            idrMax,
            WebRtcSessionPolicy.computeEffectiveVideoBufferedLimit(
                isKeyOrConfig = false,
                nowElapsedMs = 5_016L,
                lastIdrSentElapsedMs = 5_000L,
                lastIdrBytes = 900 * 1024L,
                basePFrameLimit = baseP,
                idrLimit = idrMax,
                idrDrainGraceMs = 350L,
            ),
        )

        assertEquals(
            baseP,
            WebRtcSessionPolicy.computeEffectiveVideoBufferedLimit(
                isKeyOrConfig = false,
                nowElapsedMs = 5_351L,
                lastIdrSentElapsedMs = 5_000L,
                lastIdrBytes = idrBytes,
                basePFrameLimit = baseP,
                idrLimit = idrMax,
                idrDrainGraceMs = 350L,
            ),
        )
    }

    @Test
    fun classifyLanWatchdogTimeoutDistinguishesAnswerTimeoutFromLanBlocked() {
        assertEquals(
            WebRtcSessionPolicy.LanWatchdogAction.ALREADY_CONNECTED,
            WebRtcSessionPolicy.classifyLanWatchdogTimeout(
                channelsReady = true,
                effectiveState = "CONNECTED",
                remoteDescriptionSet = true,
            ),
        )
        assertEquals(
            WebRtcSessionPolicy.LanWatchdogAction.DATA_CHANNEL_TIMEOUT,
            WebRtcSessionPolicy.classifyLanWatchdogTimeout(
                channelsReady = false,
                effectiveState = "CONNECTED",
                remoteDescriptionSet = true,
            ),
        )
        assertEquals(
            WebRtcSessionPolicy.LanWatchdogAction.SIGNALING_ANSWER_TIMEOUT,
            WebRtcSessionPolicy.classifyLanWatchdogTimeout(
                channelsReady = false,
                effectiveState = "CONNECTING",
                remoteDescriptionSet = false,
            ),
        )
        assertEquals(
            WebRtcSessionPolicy.LanWatchdogAction.NETWORK_MISMATCH,
            WebRtcSessionPolicy.classifyLanWatchdogTimeout(
                channelsReady = false,
                effectiveState = "CONNECTING",
                remoteDescriptionSet = true,
            ),
        )
    }
}
