package org.castman.daemon

/** A per-connection preference. REMOTE_SUBMIX captures other phone apps too. */
internal class CastAudioRoute(
    private val start: () -> Boolean,
    private val stop: () -> Unit,
) {
    private var requested = false
    private var capturing = false

    fun sync(hasVisibleDisplay: Boolean, carRequested: Boolean = requested) {
        requested = carRequested
        val needed = requested && hasVisibleDisplay
        if (needed == capturing) return
        if (needed) {
            capturing = start()
        } else {
            stop()
            capturing = false
        }
    }
}
