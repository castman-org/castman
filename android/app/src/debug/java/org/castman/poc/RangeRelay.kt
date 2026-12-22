package org.castman.poc

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import org.webrtc.DataChannel
import java.io.File
import java.io.RandomAccessFile
import java.net.Inet4Address
import java.net.InetAddress
import java.nio.ByteBuffer
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit

private const val BLOCK = 512 * 1024
private const val LIMIT = 8L * 1024 * 1024 * 1024 // 8 GiB
private const val MAX_REDIRECTS = 5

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
        // Allow 198.18.0.0/15 so fake-ip TUN proxies (Clash/Surge) on phones or dev hosts work.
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

internal fun mediaUrl(uri: String, samePhoneIp: InetAddress? = null): HttpUrl =
    validateSafeUrl(uri, samePhoneIp)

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
            .header("User-Agent", "CastMan-Debug/1.0 (Android)")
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

internal fun OkHttpClient.fetchMedia(url: String, offset: Long? = null): Response =
    fetchSafeMedia(url, offset).second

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

internal fun DataChannel.sendText(value: String) =
    send(DataChannel.Buffer(ByteBuffer.wrap(value.toByteArray()), false))

internal fun DataChannel.sendWithBackpressure(bytes: ByteArray, length: Int) {
    for (start in 0 until length step 16384) {
        val deadline = android.os.SystemClock.elapsedRealtime() + 15000
        while (bufferedAmount() > 262144) {
            check(state() == DataChannel.State.OPEN && android.os.SystemClock.elapsedRealtime() < deadline)
            Thread.sleep(4)
        }
        val part = ByteBuffer.wrap(bytes, start, minOf(16384, length - start))
        check(send(DataChannel.Buffer(part, true)))
    }
}

internal class RangeRelay(
    private val http: OkHttpClient,
    private val channel: DataChannel,
    private val commands: ArrayBlockingQueue<String>,
) {
    private fun text(value: String) = check(channel.sendText(value))

    // One outstanding request. A seek cannot mix bytes from different offsets.
    fun run(
        name: String,
        file: File?,
        url: String?,
        samePhoneIp: InetAddress? = null,
        title: String = "",
    ) {
        text("ready $name")
        if (title.isNotBlank()) text("title $title")
        var size: Long = file?.length() ?: http.fetchSafeMedia(checkNotNull(url), 0L, 0L, samePhoneIp).second.use { response ->
            check(response.code == 206) { "需要支持 HTTP Range (206)" }
            val span = response.header("Content-Range").orEmpty()
            val (_, _, total) = parseContentRange(span) ?: error("缺少 Content-Range")
            require(total in 1L..LIMIT) { "文件大小超出限制" }
            total
        }
        require(size in 1L..LIMIT) { "文件大小超出限制" }
        text("size $size")
        val bytes = ByteArray(BLOCK)
        while (true) {
            val command = commands.poll(10, TimeUnit.MINUTES) ?: error("idle")
            if (command == "close") return
            require(command.startsWith("read "))
            val offset = command.substringAfter(' ').toLong()
            require(offset in 0L until size && offset % BLOCK == 0L)
            val expectedEnd = minOf(size, offset + BLOCK) - 1
            val count = if (file != null) {
                val length = (expectedEnd - offset + 1).toInt()
                require(length > 0)
                RandomAccessFile(file, "r").use {
                    it.seek(offset)
                    it.readFully(bytes, 0, length)
                }
                length
            } else http.fetchSafeMedia(checkNotNull(url), offset, expectedEnd, samePhoneIp).second.use { response ->
                check(response.code == 206)
                val span = response.header("Content-Range").orEmpty()
                val (start, end, total) = parseContentRange(span) ?: error("Content-Range 无效")
                require(total == size)
                check(start == offset && end == expectedEnd)
                val length = (expectedEnd - offset + 1).toInt()
                java.io.DataInputStream(response.body!!.byteStream()).readFully(bytes, 0, length)
                length
            }
            channel.sendWithBackpressure(bytes, count)
            text("block $offset $count $size " + if (file == null) "206" else "local")
        }
    }
}
