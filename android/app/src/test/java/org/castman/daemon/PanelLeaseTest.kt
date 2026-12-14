package org.castman.daemon

import org.junit.Assert.*
import org.junit.Test

class PanelLeaseTest {
    private var time = 0L
    private var lock = false
    private val calls = mutableListOf<Boolean>()
    private var succeed = true
    private val panel = PanelLease({ time }, { lock = true; true }, { calls.add(it); succeed }, { lock = false })

    @Test fun standbyOrSystemSleepDoesNotTouchPower() {
        assertFalse(panel.blank(false, true))
        assertFalse(panel.blank(true, false))
        panel.renew()
        assertNull(panel.restore())
        assertTrue(calls.isEmpty())
        assertFalse(lock)
    }

    @Test fun lastCloseRestoresOnlyOnce() {
        assertTrue(panel.blank(true, true))
        assertTrue(panel.blank(true, true))
        assertEquals(true, panel.restore())
        assertNull(panel.restore())
        assertEquals(listOf(false, true), calls)
        assertFalse(lock)
    }

    @Test fun renewWithoutFramesThenLoseBrowser() {
        panel.blank(true, true)
        repeat(10) {
            time += 5_000
            panel.renew()
            assertNull(panel.expire())
        }
        time += PanelLease.TIMEOUT_MS
        panel.renew() // Late renewal cannot regain ownership.
        assertEquals(true, panel.expire())
        assertNull(panel.expire())
        assertFalse(lock)
    }

    @Test fun partialFailureRollsBackAndRetries() {
        succeed = false
        assertFalse(panel.blank(true, true))
        assertEquals(listOf(false, true), calls)
        assertFalse(lock)
        succeed = true
        time += 2_000
        assertEquals(true, panel.expire())
    }
}
