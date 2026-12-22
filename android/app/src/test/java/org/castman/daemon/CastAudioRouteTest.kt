package org.castman.daemon

import org.junit.Assert.assertEquals
import org.junit.Test

class CastAudioRouteTest {
    @Test fun captureFollowsVisibleDisplaysWithoutLosingPreference() {
        val calls = mutableListOf<String>()
        val route = CastAudioRoute({ calls.add("start") }, { calls.add("stop") })
        route.sync(true) // phone by default
        route.sync(false, carRequested = true)
        assertEquals(emptyList<String>(), calls)
        route.sync(true)
        route.sync(true) // another display is still visible
        route.sync(false)
        route.sync(false)
        route.sync(true)
        route.sync(true, carRequested = false)
        route.sync(false)
        route.sync(true)
        assertEquals(listOf("start", "stop", "start", "stop"), calls)
    }

    @Test fun failedStartCanRetryButNeverWhileIdle() {
        var attempts = 0
        val route = CastAudioRoute({ ++attempts > 1 }, {})
        route.sync(true, carRequested = true)
        route.sync(false)
        assertEquals(1, attempts)
        route.sync(true)
        route.sync(true)
        assertEquals(2, attempts)
    }
}
