package org.castman.poc

import okhttp3.OkHttpClient
import org.json.JSONArray
import org.json.JSONObject
import org.webrtc.DataChannel
import java.io.File
import java.io.RandomAccessFile
import java.net.InetAddress
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit

private const val MAX_PLAYLIST_BYTES = 4 * 1024 * 1024
private const val MAX_SEGMENT_BYTES = 32 * 1024 * 1024

internal class HlsRelay(
    private val http: OkHttpClient,
    private val channel: DataChannel,
    private val commands: ArrayBlockingQueue<String>,
) {
    private fun text(value: String) = check(channel.sendText(value))

    fun run(
        name: String,
        file: File?,
        url: String?,
        samePhoneIp: InetAddress? = null,
        title: String = "",
    ) {
        var playlist = loadPlaylist(file, url, samePhoneIp)
        if (playlist.encrypted) {
            text("error 暂不支持加密/DRM视频流")
            return
        }
        require(playlist.segments.isNotEmpty()) { "HLS 播放列表为空" }

        val manifest = JSONObject().apply {
            put("name", name)
            put("title", title)
            put("duration", playlist.totalDuration)
            put("live", playlist.isLive)
            put("init", playlist.initUrl != null)
            put("segments", JSONArray().apply {
                playlist.segments.forEach { seg ->
                    put(JSONObject().apply {
                        put("i", seg.index)
                        put("d", seg.duration)
                        put("t", seg.startTime)
                    })
                }
            })
        }
        text("hls $manifest")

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
            val (bytes, kind) = if (file != null) {
                readLocalBytes(File(targetUrl), offset, length) to "local"
            } else {
                fetchRemoteBytes(targetUrl, offset, length, samePhoneIp)
            }
            channel.sendWithBackpressure(bytes, bytes.size)
            text("seg-end $key ${bytes.size} $kind")
        }
    }

    private fun loadPlaylist(file: File?, url: String?, samePhoneIp: InetAddress?): HlsMediaPlaylist {
        if (file != null) {
            val raw = file.readText()
            if (!HlsPlaylist.isMasterPlaylist(raw)) {
                return HlsPlaylist.parseMediaPlaylist(raw, file.absolutePath)
            }
            val best = HlsPlaylist.pickBestVariant(HlsPlaylist.parseMasterPlaylist(raw, file.absolutePath))
                ?: error("无可用的 HLS 清晰度")
            val subFile = File(best.url)
            return HlsPlaylist.parseMediaPlaylist(subFile.readText(), subFile.absolutePath)
        }
        val (resolvedBase, firstBody) = fetchPlaylistText(checkNotNull(url), samePhoneIp)
        if (!HlsPlaylist.isMasterPlaylist(firstBody)) {
            return HlsPlaylist.parseMediaPlaylist(firstBody, resolvedBase)
        }
        val best = HlsPlaylist.pickBestVariant(HlsPlaylist.parseMasterPlaylist(firstBody, resolvedBase))
            ?: error("无可用的 HLS 清晰度")
        val (mediaBase, mediaBody) = fetchPlaylistText(best.url, samePhoneIp)
        return HlsPlaylist.parseMediaPlaylist(mediaBody, mediaBase)
    }

    private fun fetchPlaylistText(url: String, samePhoneIp: InetAddress?): Pair<String, String> {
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
        samePhoneIp: InetAddress?,
    ): Pair<ByteArray, String> {
        val end = if (offset != null && length != null) offset + length - 1 else null
        val (_, response) = http.fetchSafeMedia(url, offset, end, samePhoneIp)
        return response.use {
            val bytes = readBounded(it.body!!.byteStream(), MAX_SEGMENT_BYTES)
            val kind = if (it.code == 206) "206" else "http"
            bytes to kind
        }
    }

    private fun readLocalBytes(file: File, offset: Long?, length: Long?): ByteArray {
        val size = file.length()
        val start = offset ?: 0L
        val count = (length ?: (size - start)).toInt()
        require(start >= 0 && count in 1..MAX_SEGMENT_BYTES && start + count <= size)
        return ByteArray(count).also { buf ->
            RandomAccessFile(file, "r").use { raf ->
                raf.seek(start)
                raf.readFully(buf, 0, count)
            }
        }
    }

    private fun readBounded(stream: java.io.InputStream, maxBytes: Int): ByteArray {
        val out = java.io.ByteArrayOutputStream()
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
