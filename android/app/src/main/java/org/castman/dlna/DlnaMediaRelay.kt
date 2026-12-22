package org.castman.dlna

import android.os.SystemClock
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import org.webrtc.DataChannel
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.File
import java.io.InputStream
import java.io.RandomAccessFile
import java.net.InetAddress
import java.net.URI
import java.nio.ByteBuffer
import java.util.Locale
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit

private const val BLOCK = 512 * 1024
private const val LIMIT = 8L * 1024 * 1024 * 1024 // 8 GiB
private const val MAX_REDIRECTS = 5
private const val MAX_PLAYLIST_BYTES = 4 * 1024 * 1024
private const val MAX_SEGMENT_BYTES = 32 * 1024 * 1024
private const val MAX_MANIFEST_CHUNK_CHARS = 4096

internal fun isAllowedMediaAddress(addr: InetAddress, samePhoneIp: InetAddress? = null): Boolean {
    if (samePhoneIp != null && (addr == samePhoneIp || addr.isLoopbackAddress)) return true
    if (addr.isAnyLocalAddress || addr.isLoopbackAddress || addr.isLinkLocalAddress ||
        addr.isSiteLocalAddress || addr.isMulticastAddress
    ) {
        return false
    }
    val raw = addr.address
    if (raw.size == 4) {
        val b0 = raw[0].toInt() and 0xFF
        val b1 = raw[1].toInt() and 0xFF
        val b2 = raw[2].toInt() and 0xFF
        if (b0 == 0) return false
        if (b0 == 100 && (b1 and 0xC0) == 64) return false // 100.64.0.0/10 CGNAT
        if (b0 == 169 && b1 == 254) return false // link-local
        if (b0 == 192 && b1 == 0 && (b2 == 0 || b2 == 2)) return false
        // Allow 198.18.0.0/15 so fake-ip TUN proxies (Clash/Surge) work transparently.
        if (b0 == 198 && b1 == 51 && b2 == 100) return false
        if (b0 == 203 && b1 == 0 && b2 == 113) return false
        if (b0 >= 224) return false
    } else if (raw.size == 16) {
        val b0 = raw[0].toInt() and 0xFF
        if ((b0 and 0xFE) == 0xFC) return false // fc00::/7 ULA
    }
    return true
}

internal fun validateSafeUrl(uri: String, samePhoneIp: InetAddress? = null): HttpUrl {
    val url = uri.toHttpUrl()
    require(url.scheme == "http" || url.scheme == "https") { "Unsupported scheme" }
    require(url.username.isEmpty() && url.password.isEmpty()) { "Credentials not allowed in URI" }
    val addrs = InetAddress.getAllByName(url.host)
    require(addrs.isNotEmpty() && addrs.all { isAllowedMediaAddress(it, samePhoneIp) }) {
        "Blocked target address"
    }
    return url
}

internal fun OkHttpClient.fetchSafeMedia(
    url: String,
    offset: Long? = null,
    endInclusive: Long? = null,
    samePhoneIp: InetAddress? = null,
): Pair<HttpUrl, Response> {
    var current = url
    for (hop in 0..MAX_REDIRECTS) {
        val target = validateSafeUrl(current, samePhoneIp)
        val request = Request.Builder().url(target)
            .apply {
                if (offset != null) {
                    val end = endInclusive ?: (offset + BLOCK - 1)
                    header("Range", "bytes=$offset-$end")
                    header("Accept-Encoding", "identity")
                }
            }
            .header("User-Agent", "CastMan/1.0 (Android)")
            .build()
        val response = newCall(request).execute()
        if (response.code in listOf(301, 302, 303, 307, 308)) {
            val loc = response.header("Location")
            response.close()
            check(hop < MAX_REDIRECTS && !loc.isNullOrBlank()) { "Redirect limit or missing Location" }
            current = target.resolve(loc)?.toString() ?: error("Invalid redirect URL")
            continue
        }
        if (!response.isSuccessful) {
            response.close()
            error("HTTP ${response.code}")
        }
        return target to response
    }
    error("Redirect limit")
}

internal fun parseContentRange(header: String): Triple<Long, Long, Long>? {
    val trimmed = header.trim()
    val body = if (trimmed.regionMatches(0, "bytes", 0, 5, ignoreCase = true)) {
        val rest = trimmed.substring(5).trimStart()
        if (rest.isEmpty() || !rest[0].isDigit()) return null
        rest
    } else {
        trimmed
    }
    val slash = body.indexOf('/')
    if (slash <= 0 || slash == body.lastIndex) return null
    val rangePart = body.substring(0, slash).trim()
    val total = body.substring(slash + 1).trim().toLongOrNull() ?: return null
    val dash = rangePart.indexOf('-')
    if (dash <= 0 || dash == rangePart.lastIndex) return null
    val start = rangePart.substring(0, dash).trim().toLongOrNull() ?: return null
    val end = rangePart.substring(dash + 1).trim().toLongOrNull() ?: return null
    if (start < 0 || end < start || end >= total) return null
    return Triple(start, end, total)
}

internal fun probeMediaFormat(http: OkHttpClient, url: String, samePhoneIp: InetAddress): Pair<String, Boolean> {
    val (finalUrl, response) = http.fetchSafeMedia(url, 0L, 4095L, samePhoneIp)
    return response.use { resp ->
        val ct = resp.header("Content-Type").orEmpty().lowercase(Locale.ROOT)
        val pathLooksHls = finalUrl.encodedPath.endsWith(".m3u8", ignoreCase = true)
        val ctLooksHls = ct.contains("mpegurl") || ct.contains("x-mpegurl")
        val head = ByteArray(16)
        val n = resp.body!!.byteStream().read(head)
        val textHead = if (n > 0) String(head, 0, n, Charsets.UTF_8).trimStart() else ""
        val magicHls = textHead.startsWith("#EXTM3U")
        finalUrl.toString() to (pathLooksHls || ctLooksHls || magicHls)
    }
}

internal fun DataChannel.sendDlnaText(value: String): Boolean =
    send(DataChannel.Buffer(ByteBuffer.wrap(value.toByteArray(Charsets.UTF_8)), false))

internal fun DataChannel.sendDlnaBackpressure(bytes: ByteArray, length: Int) {
    for (start in 0 until length step 16384) {
        val deadline = SystemClock.elapsedRealtime() + 15000
        while (bufferedAmount() > 262144) {
            check(state() == DataChannel.State.OPEN && SystemClock.elapsedRealtime() < deadline)
            Thread.sleep(4)
        }
        val part = ByteBuffer.wrap(bytes, start, minOf(16384, length - start))
        check(send(DataChannel.Buffer(part, true)))
    }
}

internal class DlnaRangeRelay(
    private val http: OkHttpClient,
    private val channel: DataChannel,
    private val commands: ArrayBlockingQueue<String>,
) {
    private fun text(value: String) = check(channel.sendDlnaText(value))

    fun run(
        name: String,
        url: String,
        samePhoneIp: InetAddress,
        title: String = "",
        onReady: (sizeBytes: Long) -> Unit = {},
    ) {
        text("ready $name")
        if (title.isNotBlank()) text("title $title")
        val size: Long = http.fetchSafeMedia(url, 0L, 0L, samePhoneIp).second.use { response ->
            check(response.code == 206) { "需要支持 HTTP Range (206)" }
            val span = response.header("Content-Range").orEmpty()
            val (_, _, total) = parseContentRange(span) ?: error("缺少 Content-Range")
            require(total in 1L..LIMIT) { "文件大小超出限制" }
            total
        }
        text("size $size")
        onReady(size)
        val bytes = ByteArray(BLOCK)
        while (true) {
            val command = commands.poll(10, TimeUnit.MINUTES) ?: error("idle")
            if (command == "close") return
            require(command.startsWith("read "))
            val offset = command.substringAfter(' ').toLong()
            require(offset in 0L until size && offset % BLOCK == 0L)
            val expectedEnd = minOf(size, offset + BLOCK) - 1
            val count = http.fetchSafeMedia(url, offset, expectedEnd, samePhoneIp).second.use { response ->
                check(response.code == 206)
                val span = response.header("Content-Range").orEmpty()
                val (start, end, total) = parseContentRange(span) ?: error("Content-Range 无效")
                require(total == size)
                check(start == offset && end == expectedEnd)
                val length = (expectedEnd - offset + 1).toInt()
                DataInputStream(response.body!!.byteStream()).readFully(bytes, 0, length)
                length
            }
            channel.sendDlnaBackpressure(bytes, count)
            text("block $offset $count $size 206")
        }
    }
}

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
            val lower = v.codecs.lowercase(Locale.ROOT)
            lower.contains("avc1") ||
                (!lower.contains("hvc1") && !lower.contains("hev1") && !lower.contains("av01") && !lower.contains("vp09"))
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
                    val method = attrs["METHOD"]?.uppercase(Locale.ROOT) ?: "NONE"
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
            val key = input.substring(i, eq).trim().uppercase(Locale.ROOT)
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

private fun appendJsonString(sb: StringBuilder, value: String) {
    sb.append('"')
    for (ch in value) {
        when (ch) {
            '"' -> sb.append("\\\"")
            '\\' -> sb.append("\\\\")
            '\b' -> sb.append("\\b")
            '\u000C' -> sb.append("\\f")
            '\n' -> sb.append("\\n")
            '\r' -> sb.append("\\r")
            '\t' -> sb.append("\\t")
            else -> if (ch < ' ') {
                sb.append("\\u").append(ch.code.toString(16).padStart(4, '0'))
            } else {
                sb.append(ch)
            }
        }
    }
    sb.append('"')
}

internal fun buildHlsManifestJson(name: String, title: String, playlist: HlsMediaPlaylist): String {
    val sb = StringBuilder(64 + playlist.segments.size * 6)
    sb.append("{\"name\":")
    appendJsonString(sb, name)
    sb.append(",\"title\":")
    appendJsonString(sb, title)
    sb.append(",\"duration\":").append(Math.round(playlist.totalDuration * 1000.0) / 1000.0)
    sb.append(",\"live\":").append(playlist.isLive)
    sb.append(",\"init\":").append(playlist.initUrl != null)
    sb.append(",\"durations\":[")
    playlist.segments.forEachIndexed { idx, seg ->
        if (idx > 0) sb.append(',')
        sb.append(Math.round(seg.duration * 1000.0) / 1000.0)
    }
    sb.append("]}")
    return sb.toString()
}

internal fun encodeHlsManifestFrames(manifestJson: String, maxChunkChars: Int = MAX_MANIFEST_CHUNK_CHARS): List<String> {
    if (manifestJson.toByteArray(Charsets.UTF_8).size <= maxChunkChars) {
        return listOf("hls $manifestJson")
    }
    val frames = mutableListOf<String>()
    var pos = 0
    while (pos < manifestJson.length) {
        val end = minOf(manifestJson.length, pos + maxChunkChars)
        frames += "hls-part " + manifestJson.substring(pos, end)
        pos = end
    }
    frames += "hls-end ${manifestJson.length}"
    return frames
}

internal class DlnaHlsRelay(
    private val http: OkHttpClient,
    private val channel: DataChannel,
    private val commands: ArrayBlockingQueue<String>,
) {
    private fun text(value: String) {
        val deadline = SystemClock.elapsedRealtime() + 15000
        while (channel.bufferedAmount() > 262144) {
            check(channel.state() == DataChannel.State.OPEN && SystemClock.elapsedRealtime() < deadline)
            Thread.sleep(4)
        }
        check(channel.sendDlnaText(value))
    }

    fun run(
        name: String,
        url: String,
        samePhoneIp: InetAddress,
        title: String = "",
        onReady: (segments: Int, live: Boolean) -> Unit = { _, _ -> },
    ) {
        val playlist = loadPlaylist(url, samePhoneIp)
        if (playlist.encrypted) {
            text("error 暂不支持加密/DRM视频流")
            return
        }
        require(playlist.segments.isNotEmpty()) { "HLS 播放列表为空" }

        val manifestJson = buildHlsManifestJson(name, title, playlist)
        for (frame in encodeHlsManifestFrames(manifestJson)) {
            text(frame)
        }
        onReady(playlist.segments.size, playlist.isLive)

        while (true) {
            val command = commands.poll(10, TimeUnit.MINUTES) ?: error("idle")
            if (command == "close") return
            require(command.startsWith("seg "))
            val key = command.substringAfter(' ').trim()
            val (targetUrl, offset, length) = if (key == "init") {
                val u = checkNotNull(playlist.initUrl) { "No init segment" }
                Triple(u, playlist.initByteOffset, playlist.initByteLength)
            } else {
                val idx = key.toInt()
                val seg = playlist.segments.getOrElse(idx) { error("Invalid segment $idx") }
                Triple(seg.url, seg.byteOffset, seg.byteLength)
            }
            val (bytes, kind) = fetchRemoteBytes(targetUrl, offset, length, samePhoneIp)
            channel.sendDlnaBackpressure(bytes, bytes.size)
            text("seg-end $key ${bytes.size} $kind")
        }
    }

    private fun loadPlaylist(url: String, samePhoneIp: InetAddress): HlsMediaPlaylist {
        val (resolvedBase, firstBody) = fetchPlaylistText(url, samePhoneIp)
        if (!HlsPlaylist.isMasterPlaylist(firstBody)) {
            return HlsPlaylist.parseMediaPlaylist(firstBody, resolvedBase)
        }
        val best = HlsPlaylist.pickBestVariant(HlsPlaylist.parseMasterPlaylist(firstBody, resolvedBase))
            ?: error("无可用的 HLS 清晰度")
        val (mediaBase, mediaBody) = fetchPlaylistText(best.url, samePhoneIp)
        return HlsPlaylist.parseMediaPlaylist(mediaBody, mediaBase)
    }

    private fun fetchPlaylistText(url: String, samePhoneIp: InetAddress): Pair<String, String> {
        val (finalUrl, response) = http.fetchSafeMedia(url, null, null, samePhoneIp)
        return response.use {
            val bytes = readBounded(it.body!!.byteStream(), MAX_PLAYLIST_BYTES)
            finalUrl.toString() to bytes.toString(Charsets.UTF_8)
        }
    }

    private fun fetchRemoteBytes(
        url: String,
        offset: Long?,
        length: Long?,
        samePhoneIp: InetAddress,
    ): Pair<ByteArray, String> {
        val end = if (offset != null && length != null) offset + length - 1 else null
        val (_, response) = http.fetchSafeMedia(url, offset, end, samePhoneIp)
        return response.use {
            val bytes = readBounded(it.body!!.byteStream(), MAX_SEGMENT_BYTES)
            val kind = if (it.code == 206) "206" else "http"
            bytes to kind
        }
    }

    private fun readBounded(stream: InputStream, maxBytes: Int): ByteArray {
        val out = ByteArrayOutputStream()
        val buf = ByteArray(16384)
        var total = 0
        while (true) {
            val n = stream.read(buf)
            if (n < 0) break
            total += n
            require(total <= maxBytes) { "数据超过上限" }
            out.write(buf, 0, n)
        }
        return out.toByteArray()
    }
}
