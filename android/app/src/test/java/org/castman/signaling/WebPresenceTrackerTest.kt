package org.castman.signaling

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WebPresenceTrackerTest {

    @Test
    fun legacyWebWithoutProbeCapabilityDefaultsToOnlineWithoutProbing() {
        val tracker = WebPresenceTracker()
        assertTrue(tracker.onSessionJoined(webPresent = true, probeCapable = false, nowMs = 0L))
        assertEquals(WebPresenceState.ONLINE, tracker.state)
        assertFalse(tracker.probeCapable)

        val poll = tracker.poll(nowMs = 0L, lanActive = false)
        assertFalse(poll.probe)
        assertNull(poll.delayMs)
        assertFalse(tracker.requestImmediateProbe(1_000L))

        assertTrue(tracker.onPeerOffline())
        assertEquals(WebPresenceState.OFFLINE, tracker.state)
    }

    @Test
    fun probeCapableHalfOpenWebTimesOutAndBecomesUnresponsive() {
        val tracker = WebPresenceTracker()
        assertTrue(tracker.onSessionJoined(webPresent = true, probeCapable = true, nowMs = 0L))
        assertEquals(WebPresenceState.CHECKING, tracker.state)

        val firstPoll = tracker.poll(nowMs = 0L, lanActive = false)
        assertTrue(firstPoll.probe)
        assertEquals(WebPresenceTracker.RESPONSE_TIMEOUT_MS, firstPoll.delayMs)
        assertFalse(firstPoll.stateChanged)

        val midPoll = tracker.poll(nowMs = 7_999L, lanActive = false)
        assertFalse(midPoll.probe)
        assertEquals(1L, midPoll.delayMs)

        val timeoutPoll = tracker.poll(nowMs = 8_000L, lanActive = false)
        assertFalse(timeoutPoll.probe)
        assertEquals(WebPresenceTracker.STANDBY_PROBE_INTERVAL_MS, timeoutPoll.delayMs)
        assertTrue(timeoutPoll.stateChanged)
        assertEquals(WebPresenceState.UNRESPONSIVE, tracker.state)
    }

    @Test
    fun webActivityConfirmsOnlineResetsTimerAndRecoversFromUnresponsive() {
        val tracker = WebPresenceTracker()
        tracker.onPeerOnline(probeCapable = true, nowMs = 0L)
        assertTrue(tracker.poll(nowMs = 0L, lanActive = false).probe)

        assertTrue(tracker.onWebActivity(nowMs = 200L))
        assertEquals(WebPresenceState.ONLINE, tracker.state)

        val nextStandby = tracker.poll(nowMs = 200L, lanActive = false)
        assertFalse(nextStandby.probe)
        assertEquals(WebPresenceTracker.STANDBY_PROBE_INTERVAL_MS, nextStandby.delayMs)

        assertTrue(tracker.poll(nowMs = 30_200L, lanActive = false).probe)
        val expired = tracker.poll(nowMs = 38_200L, lanActive = false)
        assertTrue(expired.stateChanged)
        assertEquals(WebPresenceState.UNRESPONSIVE, tracker.state)

        // Immediate manual probe wakes an unresponsive car as soon as it responds
        assertTrue(tracker.requestImmediateProbe(nowMs = 40_000L))
        val reProbe = tracker.poll(nowMs = 40_000L, lanActive = false)
        assertTrue(reProbe.probe)
        assertTrue(tracker.onWebActivity(nowMs = 40_150L))
        assertEquals(WebPresenceState.ONLINE, tracker.state)
    }

    @Test
    fun lanModeUsesLongerProbeIntervalAndOfflineResetsState() {
        val tracker = WebPresenceTracker()
        tracker.onSessionJoined(webPresent = true, probeCapable = true, nowMs = 0L)
        assertTrue(tracker.poll(nowMs = 0L, lanActive = true).probe)
        assertTrue(tracker.onWebActivity(nowMs = 100L))

        val lanPoll = tracker.poll(nowMs = 100L, lanActive = true)
        assertFalse(lanPoll.probe)
        assertEquals(WebPresenceTracker.LAN_PROBE_INTERVAL_MS, lanPoll.delayMs)

        assertTrue(tracker.onPeerOffline())
        assertEquals(WebPresenceState.OFFLINE, tracker.state)
        assertFalse(tracker.onWebActivity(nowMs = 200L))
    }
}
