package org.castman.service

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class VideoHealthTest {
    @Test fun tracksQuietAndRecoveryOnlyWithinVisibleDisplay() {
        val h = VideoHealth()
        fun tick(ms: Long, frames: Long, sent: Long, display: Int? = 1) =
            h.sample(ms, display, frames, sent, "unknown")
        assertEquals("start", tick(0, 0, 0)?.get("event"))
        assertNull(tick(1000, 30, 900))
        assertEquals("send quiet", tick(5000, 30, 900)?.get("event"))
        assertNull(tick(6000, 30, 900))
        assertEquals(5900L, tick(7000, 31, 6800)?.get("sendGapUpperBoundMs"))
        assertNull(tick(8000, 31, 6800, null))
        assertEquals("start", tick(20000, 31, 6800)?.get("event"))
    }

    @Test fun repeatsDoNotImplySendFailure() {
        val h = VideoHealth()
        h.sample(0, 2, 0, 0, "unknown")
        for (i in 1L..4L) assertNull(h.sample(i * 1000, 2, i, i * 1000, "unknown"))
        assertEquals("within repeat budget", h.sample(5000, 2, 5, 5000, "unknown")?.get("event"))
        assertEquals("above repeat budget", h.sample(6000, 2, 35, 6000, "unknown", 6000)?.get("event"))
    }
}
