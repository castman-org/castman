package org.castman.poc

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import org.webrtc.DataChannel
import java.io.File
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.TimeUnit

private const val BLOCK = 512 * 1024
private const val LIMIT = 64 * 1024 * 1024

internal fun mediaUrl(uri: String): okhttp3.HttpUrl {
    val url = Request.Builder().url(uri).build().url
    require(url.host.endsWith(".bilivideo.com") && url.port == okhttp3.HttpUrl.defaultPort(url.scheme))
    return url.newBuilder().scheme("https").port(443).build()
}

internal fun OkHttpClient.fetchMedia(url: String, offset: Long? = null): Response {
    val request = Request.Builder().url(url)
        .apply {
            if (offset != null) {
                header("Range", "bytes=$offset-${offset + BLOCK - 1}")
                header("Accept-Encoding", "identity")
            }
        }
        .header("User-Agent", "CastMan-Debug/1.0 (Android)")
        .build()
    val response = newCall(request).execute()
    if (!response.isSuccessful) {
        response.close()
        error("HTTP ${response.code}")
    }
    return response
}

internal fun DataChannel.sendText(value: String) =
    send(DataChannel.Buffer(ByteBuffer.wrap(value.toByteArray()), false))

internal class RangeRelay(
    private val http: OkHttpClient,
    private val channel: DataChannel,
    private val commands: ArrayBlockingQueue<String>,
) {
    private fun text(value: String) = check(channel.sendText(value))

    // One outstanding request. A seek cannot mix bytes from different offsets.
    fun run(name: String, file: File?, url: String?) {
        text("ready $name")
        var size = file?.length()
        val bytes = ByteArray(BLOCK)
        while (true) {
            val command = commands.poll(10, TimeUnit.MINUTES) ?: error("idle")
            if (command == "close") return
            require(command.startsWith("read "))
            val offset = command.substringAfter(' ').toLong()
            require(offset in 0L until LIMIT.toLong() && offset % BLOCK == 0L)
            val count = if (file != null) {
                val length = minOf(BLOCK.toLong(), file.length() - offset).toInt()
                require(length > 0)
                RandomAccessFile(file, "r").use {
                    it.seek(offset)
                    it.readFully(bytes, 0, length)
                }
                length
            } else http.fetchMedia(checkNotNull(url), offset).use { response ->
                check(response.code == 206)
                val span = response.header("Content-Range").orEmpty()
                val total = span.substringAfter('/').toLong()
                require(total in 1L..LIMIT.toLong() && (size == null || size == total))
                size = total
                val end = minOf(total, offset + BLOCK) - 1
                check(span == "bytes $offset-$end/$total" && end >= offset)
                val length = (end - offset + 1).toInt()
                java.io.DataInputStream(response.body!!.byteStream()).readFully(bytes, 0, length)
                length
            }
            for (start in 0 until count step 16384) {
                val deadline = android.os.SystemClock.elapsedRealtime() + 15000
                while (channel.bufferedAmount() > 262144) {
                    check(channel.state() == DataChannel.State.OPEN && android.os.SystemClock.elapsedRealtime() < deadline)
                    Thread.sleep(4)
                }
                val part = ByteBuffer.wrap(bytes, start, minOf(16384, count - start))
                check(channel.send(DataChannel.Buffer(part, true)))
            }
            text("block $offset $count $size " + if (file == null) "206" else "local")
        }
    }
}
