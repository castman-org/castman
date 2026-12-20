package org.castman

object Channel {
    const val PREVIEW = BuildConfig.CHANNEL == "preview"
    const val PREVIEW_URL = "https://preview.castman.org"
    const val DOWNLOAD = "https://preview-download.castman.org"
    val site = if (PREVIEW) "preview.castman.org" else "go.castman.org"
    val other = if (PREVIEW) "stable" else "preview"

    fun accepts(server: String): Boolean {
        val url = server.trim().trimEnd('/')
        return if (PREVIEW) url == PREVIEW_URL else
            url == BuildConfig.DEFAULT_SERVER_URL.trimEnd('/') || url == "https://go.castman.org"
    }

    fun acceptsDeclaration(value: Any?) = (value ?: "stable") == BuildConfig.CHANNEL
}
