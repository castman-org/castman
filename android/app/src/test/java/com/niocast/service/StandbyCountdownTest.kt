package com.niocast.service

import org.junit.Assert.assertEquals
import org.junit.Test

class StandbyCountdownTest {
    private val timer = StandbyCountdown(1, 300_000)

    @Test fun roundsUpOnlyWhileTimeRemains() {
        assertEquals(5L, timer.minutesLeft(0))
        assertEquals(5L, timer.minutesLeft(59_999))
        assertEquals(4L, timer.minutesLeft(60_000))
        assertEquals(1L, timer.minutesLeft(299_999))
        assertEquals(0L, timer.minutesLeft(300_000))
        assertEquals(0L, timer.minutesLeft(360_000))
    }

    @Test fun lateRefreshReturnsToOriginalMinuteBoundary() {
        assertEquals(60_000L, timer.nextTickMs(0))
        assertEquals(2L, timer.minutesLeft(185_000))
        assertEquals(55_000L, timer.nextTickMs(185_000))
        assertEquals(1L, timer.nextTickMs(299_999))
        assertEquals(0L, timer.nextTickMs(310_000))
    }
}
