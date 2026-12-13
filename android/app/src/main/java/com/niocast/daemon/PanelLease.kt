package com.niocast.daemon

/** Only a successful physical blank creates an obligation to restore the panel.
 * The service renews while the LAN connection is healthy, even without video frames.
 */
internal class PanelLease(
    private val now: () -> Long,
    private val acquire: () -> Boolean,
    private val power: (Boolean) -> Boolean,
    private val release: () -> Unit,
) {
    private var deadline: Long? = null
    private var restoring = false

    @Synchronized
    fun blank(hasDisplay: Boolean, interactive: Boolean): Boolean {
        if (!hasDisplay || !interactive) return false
        if (deadline != null) return !restoring
        if (!acquire()) return false
        deadline = now() + TIMEOUT_MS
        if (power(false)) return true
        // A foldable may have changed just one panel before returning failure.
        restore()
        return false
    }

    @Synchronized
    fun renew() {
        val until = deadline ?: return
        val time = now()
        if (!restoring && time < until) deadline = time + TIMEOUT_MS
    }

    @Synchronized
    fun expire(): Boolean? {
        val until = deadline ?: return null
        return if (now() >= until) restore() else null
    }

    /** null means we never turned it off. Keep failed restores eligible for retry. */
    @Synchronized
    fun restore(): Boolean? {
        if (deadline == null) return null
        val restored = power(true)
        restoring = !restored
        release()
        deadline = if (restored) null else now() + 2_000L
        return restored
    }

    companion object {
        const val TIMEOUT_MS = 15_000L
    }
}
