package com.niocast.daemon

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class OrientationTransitionTrackerTest {

    @Test
    fun emitsOnlyOnExplicitOrientationChangeAndDeduplicates() {
        val tracker = OrientationTransitionTracker()
        tracker.syncCurrentOrientation("stage-0", landscape = false)

        // Unspecified or matching current -> null
        assertNull(tracker.recordAndDetectChange("stage-0", requestedLandscape = null, currentDisplayLandscape = false))
        assertNull(tracker.recordAndDetectChange("stage-0", requestedLandscape = false, currentDisplayLandscape = false))

        // App switches to explicit landscape while slot is portrait -> emit true once
        assertEquals(true, tracker.recordAndDetectChange("stage-0", requestedLandscape = true, currentDisplayLandscape = false))
        // Repeated poll with same requested orientation -> deduplicated (null)
        assertNull(tracker.recordAndDetectChange("stage-0", requestedLandscape = true, currentDisplayLandscape = false))

        // App later exits fullscreen video back to explicit portrait while slot is landscape -> emit false
        assertEquals(false, tracker.recordAndDetectChange("stage-0", requestedLandscape = false, currentDisplayLandscape = true))
    }

    @Test
    fun parsesRequestedOrientationFromDumpsysDisplaySection() {
        val dumpsys = """
            DISPLAY MANAGER CONTENTS (dumpsys window displays)
            Display: mDisplayId=7 stacks=1
              mLastOrientation=SCREEN_ORIENTATION_PORTRAIT

            Display: mDisplayId=12 stacks=1
              mCurrentFocus=Window{abc u0 tv.danmaku.bili/.VideoActivity}
              mLastOrientation=SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        """.trimIndent()

        assertNull(HiddenApi.parseRequestedLandscapeFromDumpsys(dumpsys, 0))
        assertEquals(false, HiddenApi.parseRequestedLandscapeFromDumpsys(dumpsys, 7))
        assertEquals(true, HiddenApi.parseRequestedLandscapeFromDumpsys(dumpsys, 12))
        assertNull(HiddenApi.parseRequestedLandscapeFromDumpsys(dumpsys, 99))
    }
}
