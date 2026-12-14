package com.niocast.service

/** All timestamps are elapsed realtime, including time spent asleep. */
internal data class StandbyCountdown(val generation: Long, val deadlineMs: Long) {
    fun minutesLeft(nowMs: Long): Long =
        (remainingMs(nowMs) + MINUTE_MS - 1) / MINUTE_MS

    fun nextTickMs(nowMs: Long): Long {
        val remaining = remainingMs(nowMs)
        return if (remaining == 0L) 0 else (remaining - 1) % MINUTE_MS + 1
    }

    private fun remainingMs(nowMs: Long) = (deadlineMs - nowMs).coerceAtLeast(0)

    companion object {
        const val MINUTE_MS = 60_000L
    }
}
