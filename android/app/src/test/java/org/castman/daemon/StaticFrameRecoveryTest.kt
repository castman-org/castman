package org.castman.daemon

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class StaticFrameRecoveryTest {
    @Test
    fun idleOrRepeatOnlyOutputDoesNotIndicateActiveEncoding() {
        assertEquals(1_000_000L, VirtualDisplaySession.REPEAT_FRAME_AFTER_US)
        assertFalse(VirtualDisplaySession.hasOutputBeyondRepeats(600_000L, 0L))
        assertFalse(VirtualDisplaySession.hasOutputBeyondRepeats(600_000L, 1L))
        assertFalse(VirtualDisplaySession.hasOutputBeyondRepeats(600_000L, 600L))
        assertFalse(VirtualDisplaySession.hasOutputBeyondRepeats(2_500L, 3L))
    }

    @Test
    fun activeDeltaFramesStillAllowRecoveryAfterTheIdrDeadline() {
        assertTrue(VirtualDisplaySession.hasOutputBeyondRepeats(2_500L, 4L))
        assertTrue(VirtualDisplaySession.hasOutputBeyondRepeats(2_500L, 75L))
    }
}
