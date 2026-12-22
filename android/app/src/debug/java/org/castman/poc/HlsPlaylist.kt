package org.castman.poc

import java.io.File
import java.net.URI

internal data class HlsVariant(
    val url: String,
    val bandwidth: Int,
    val codecs: String,
    val resolution: String,
)

internal data class HlsSegment(
    val index: Int,
    val url: String,
    val duration: Double,
    val startTime: Double,
    val byteOffset: Long? = null,
    val byteLength: Long? = null,
)

internal data class HlsMediaPlaylist(
    val initUrl: String?,
    val initByteOffset: Long?,
    val initByteLength: Long?,
    val segments: List<HlsSegment>,
    val totalDuration: Double,
    val isLive: Boolean,
    val encrypted: Boolean,
)

internal object HlsPlaylist {
    fun resolveUri(baseUrl: String, relative: String): String {
        val trimmed = relative.trim()
        if (trimmed.startsWith("http://", ignoreCase = true) ||
            trimmed.startsWith("https://", ignoreCase = true)
        ) {
            return trimmed
        }
        return if (baseUrl.startsWith("http://", ignoreCase = true) ||
            baseUrl.startsWith("https://", ignoreCase = true)
        ) {
            URI(baseUrl).resolve(trimmed).toString()
        } else {
            val baseFile = File(baseUrl)
            val parent = baseFile.parentFile ?: File(".")
            File(parent, trimmed).canonicalPath
        }
    }

    fun isMasterPlaylist(text: String): Boolean =
        text.lineSequence().any { it.trim().startsWith("#EXT-X-STREAM-INF:") }

    fun parseMasterPlaylist(text: String, baseUrl: String): List<HlsVariant> {
        val out = mutableListOf<HlsVariant>()
        val lines = text.lines()
        var i = 0
        while (i < lines.size) {
            val line = lines[i].trim()
            if (line.startsWith("#EXT-X-STREAM-INF:")) {
                val attrs = parseAttributes(line.substringAfter(':'))
                var j = i + 1
                while (j < lines.size) {
                    val next = lines[j].trim()
                    if (next.isNotEmpty() && !next.startsWith("#")) {
                        out += HlsVariant(
                            url = resolveUri(baseUrl, next),
                            bandwidth = attrs["BANDWIDTH"]?.toIntOrNull() ?: 0,
                            codecs = attrs["CODECS"].orEmpty(),
                            resolution = attrs["RESOLUTION"].orEmpty(),
                        )
                        i = j
                        break
                    }
                    j++
                }
            }
            i++
        }
        return out
    }

    fun pickBestVariant(variants: List<HlsVariant>): HlsVariant? {
        if (variants.isEmpty()) return null
        val avcPreferred = variants.filter { v ->
            val lower = v.codecs.lowercase()
            lower.contains("avc1") || (!lower.contains("hvc1") && !lower.contains("hev1") && !lower.contains("av01") && !lower.contains("vp09"))
        }
        val pool = avcPreferred.ifEmpty { variants }
        return pool.maxByOrNull { it.bandwidth }
    }

    fun parseMediaPlaylist(text: String, baseUrl: String): HlsMediaPlaylist {
        val segments = mutableListOf<HlsSegment>()
        var initUrl: String? = null
        var initByteOffset: Long? = null
        var initByteLength: Long? = null
        var pendingDuration: Double? = null
        var pendingRangeLen: Long? = null
        var pendingRangeOff: Long? = null
        var nextByteOffset = 0L
        var elapsed = 0.0
        var isLive = true
        var encrypted = false

        for (rawLine in text.lines()) {
            val line = rawLine.trim()
            if (line.isEmpty()) continue
            when {
                line == "#EXT-X-ENDLIST" -> isLive = false
                line.startsWith("#EXT-X-KEY:") -> {
                    val attrs = parseAttributes(line.substringAfter(':'))
                    val method = attrs["METHOD"]?.uppercase() ?: "NONE"
                    if (method != "NONE") encrypted = true
                }
                line.startsWith("#EXT-X-MAP:") -> {
                    val attrs = parseAttributes(line.substringAfter(':'))
                    val uri = attrs["URI"]
                    if (!uri.isNullOrBlank()) {
                        initUrl = resolveUri(baseUrl, uri)
                        val br = attrs["BYTERANGE"]
                        if (!br.isNullOrBlank()) {
                            val parsed = parseByteRange(br, 0L)
                            initByteLength = parsed.first
                            initByteOffset = parsed.second
                        }
                    }
                }
                line.startsWith("#EXTINF:") -> {
                    val value = line.substringAfter(':').substringBefore(',').trim()
                    pendingDuration = value.toDoubleOrNull()?.coerceAtLeast(0.0) ?: 0.0
                }
                line.startsWith("#EXT-X-BYTERANGE:") -> {
                    val parsed = parseByteRange(line.substringAfter(':').trim(), nextByteOffset)
                    pendingRangeLen = parsed.first
                    pendingRangeOff = parsed.second
                    nextByteOffset = parsed.second + parsed.first
                }
                !line.startsWith("#") && pendingDuration != null -> {
                    val dur = pendingDuration
                    segments += HlsSegment(
                        index = segments.size,
                        url = resolveUri(baseUrl, line),
                        duration = dur,
                        startTime = elapsed,
                        byteOffset = pendingRangeOff,
                        byteLength = pendingRangeLen,
                    )
                    elapsed += dur
                    pendingDuration = null
                    pendingRangeLen = null
                    pendingRangeOff = null
                }
            }
        }
        return HlsMediaPlaylist(
            initUrl = initUrl,
            initByteOffset = initByteOffset,
            initByteLength = initByteLength,
            segments = segments,
            totalDuration = elapsed,
            isLive = isLive,
            encrypted = encrypted,
        )
    }

    private fun parseByteRange(raw: String, fallbackOffset: Long): Pair<Long, Long> {
        val parts = raw.split('@')
        val len = parts[0].trim().toLong()
        val off = if (parts.size > 1) parts[1].trim().toLong() else fallbackOffset
        return len to off
    }

    private fun parseAttributes(input: String): Map<String, String> {
        val out = linkedMapOf<String, String>()
        var i = 0
        while (i < input.length) {
            while (i < input.length && (input[i] == ',' || input[i].isWhitespace())) i++
            val eq = input.indexOf('=', i)
            if (eq < 0) break
            val key = input.substring(i, eq).trim().uppercase()
            i = eq + 1
            val value = if (i < input.length && input[i] == '"') {
                val close = input.indexOf('"', i + 1)
                if (close < 0) {
                    val v = input.substring(i + 1)
                    i = input.length
                    v
                } else {
                    val v = input.substring(i + 1, close)
                    i = close + 1
                    v
                }
            } else {
                val comma = input.indexOf(',', i)
                if (comma < 0) {
                    val v = input.substring(i).trim()
                    i = input.length
                    v
                } else {
                    val v = input.substring(i, comma).trim()
                    i = comma + 1
                    v
                }
            }
            out[key] = value
        }
        return out
    }
}
