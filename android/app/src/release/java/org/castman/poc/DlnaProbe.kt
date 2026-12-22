package org.castman.poc

// The release variant has no SSDP or HTTP listener.
class DlnaProbe {
    fun start(@Suppress("UNUSED_PARAMETER") send: (String) -> Unit) = Unit
    fun close() = Unit
}
