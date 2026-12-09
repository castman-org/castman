package com.niocast.webrtc

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WebRtcSessionPolicyTest {

    @Test
    fun classifyTransportPathDetectsLanDirectIncludingPrivatePrflx() {
        assertEquals(
            "host",
            WebRtcSessionPolicy.classifyTransportPath("host", "host", "192.168.43.1", "192.168.43.88"),
        )
        assertEquals(
            "host",
            WebRtcSessionPolicy.classifyTransportPath("host", "prflx", "192.168.43.1", "192.168.43.88"),
        )
        assertEquals(
            "relay",
            WebRtcSessionPolicy.classifyTransportPath("host", "relay", "192.168.43.1", "162.159.192.1"),
        )
        assertEquals(
            "srflx",
            WebRtcSessionPolicy.classifyTransportPath("srflx", "srflx", "1.2.3.4", "5.6.7.8"),
        )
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
