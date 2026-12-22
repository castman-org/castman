package org.castman.poc

// The release variant has no SSDP or HTTP listener.
class DlnaProbe {
    fun attach(@Suppress("UNUSED_PARAMETER") open: () -> org.webrtc.DataChannel?) = false
    fun start(@Suppress("UNUSED_PARAMETER") send: (String) -> Unit) = Unit
    fun close() = Unit
}
