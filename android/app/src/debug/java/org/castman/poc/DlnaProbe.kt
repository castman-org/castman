package org.castman.poc

import java.io.Closeable

class DlnaProbe : Closeable {
    private var renderer: Renderer? = null
    private var generation = 0

    @Synchronized
    fun start(send: (String) -> Unit) {
        if (renderer == null) {
            val current = ++generation
            renderer = runCatching {
                Renderer { uri ->
                    synchronized(this) {
                        if (generation == current) send(uri)
                    }
                }
            }.getOrNull()
        }
        send(if (renderer == null) "unavailable" else "ready")
    }

    @Synchronized
    override fun close() {
        generation++
        renderer?.close()
        renderer = null
    }
}
