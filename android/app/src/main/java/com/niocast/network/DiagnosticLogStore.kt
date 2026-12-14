package com.niocast.network

import android.content.Context
import android.os.Build
import android.util.AtomicFile
import android.util.Log
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.util.zip.GZIPOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

data class DiagLogEntry(
    val ts: Long,
    val level: String,
    val tag: String,
    val msg: String,
    val data: Map<String, Any?>? = null,
    val firstTs: Long = ts,
    val count: Int = 1,
) {
    fun formatShort(): String {
        val time = SimpleDateFormat("HH:mm:ss.SSS", Locale.US).format(Date(ts))
        val mark = when (level) {
            "error" -> "E"
            "warn" -> "W"
            else -> "I"
        }
        val extra = if (data.isNullOrEmpty()) "" else " ${JSONObject(data)}"
        val repeats = if (count > 1) " ×$count (首次 ${SimpleDateFormat("MM-dd HH:mm:ss", Locale.US).format(Date(firstTs))})" else ""
        return "$time $mark/$tag: $msg$repeats$extra"
    }

    fun toJson(): JSONObject = JSONObject().apply {
        put("ts", ts)
        if (count > 1) {
            put("firstTs", firstTs)
            put("count", count)
        }
        put("level", level)
        put("tag", tag)
        put("msg", msg)
        if (!data.isNullOrEmpty()) {
            put("data", JSONObject(data))
        }
    }
}

data class DiagUploadResult(
    val ok: Boolean,
    val id: String? = null,
    val error: String? = null,
)

/**
 * Bounded app-private connection history for real-time UI display
 * and one-tap upload to Cloudflare Workers KV (`/api/diagnostics/logs`).
 */
object DiagnosticLogStore {
    private const val TAG = "DiagLog"
    private const val MAX_ENTRIES = 10_000
    private const val MAX_BYTES = 3 * 1024 * 1024
    private const val RETENTION_MS = 24 * 60 * 60 * 1000L
    private val writer = Executors.newSingleThreadScheduledExecutor()
    private var file: AtomicFile? = null
    private var writePending = false
    private val rows = ArrayDeque<String>()
    private var bytes = 2

    // Only the writer thread touches history. Compose receives a bounded preview.
    private val buffer = ArrayDeque<DiagLogEntry>(MAX_ENTRIES)
    data class Preview(val size: Int, val recent: List<DiagLogEntry>)
    private val _entries = MutableStateFlow(Preview(0, emptyList()))
    val entries: StateFlow<Preview> = _entries

    private fun publish() {
        _entries.value = Preview(buffer.size, buffer.takeLast(80))
    }

    @Synchronized
    fun initialize(context: Context) {
        if (file != null) return
        val history = AtomicFile(File(context.noBackupFilesDir, "diagnostics-v1.json"))
        file = history
        writer.execute { restore(history) }
        writer.scheduleWithFixedDelay({ prune() }, 1, 1, TimeUnit.MINUTES)
    }

    private fun restore(history: AtomicFile) {
        if (!history.baseFile.exists()) return
        runCatching {
            val saved = JSONArray(history.readFully().toString(Charsets.UTF_8))
            val now = System.currentTimeMillis()
            for (i in (saved.length() - MAX_ENTRIES).coerceAtLeast(0) until saved.length()) {
                val obj = saved.optJSONObject(i) ?: continue
                val timestamp = obj.optLong("ts", 0L)
                if (timestamp <= now - RETENTION_MS || timestamp > now) continue
                val data = obj.optJSONObject("data")?.let { json ->
                    json.keys().asSequence().associateWith { json.opt(it) }
                }
                append(DiagLogEntry(timestamp, obj.optString("level", "info"),
                    obj.optString("tag", "diag"), obj.optString("msg"), data,
                    obj.optLong("firstTs", timestamp), obj.optInt("count", 1).coerceAtLeast(1)))
            }
            if (saved.length() != rows.size) persist()
            publish()
        }.onFailure {
            Log.w(TAG, "Cannot restore diagnostics", it)
            persist()
        }
    }

    private fun prune(now: Long = System.currentTimeMillis()) {
        var changed = false
        while (buffer.isNotEmpty() && buffer.first().ts <= now - RETENTION_MS) {
            buffer.removeFirst()
            bytes -= rows.removeFirst().toByteArray().size + 1
            changed = true
        }
        if (changed) {
            publish()
            persist()
        }
    }

    private fun append(entry: DiagLogEntry) {
        val previous = buffer.lastOrNull()
        val merged = if (previous != null && previous.level == entry.level &&
            previous.tag == entry.tag && previous.msg == entry.msg && previous.data == entry.data &&
            entry.ts >= previous.ts && entry.ts - previous.firstTs < RETENTION_MS
        ) {
            buffer.removeLast()
            bytes -= rows.removeLast().toByteArray().size + 1
            entry.copy(firstTs = previous.firstTs, count = previous.count + entry.count)
        } else entry
        val encoded = runCatching { merged.toJson().toString() }.getOrNull()
        val valid = encoded != null && encoded.toByteArray().size + 3 <= MAX_BYTES
        val stored = if (valid) merged else DiagLogEntry(entry.ts, "warn", "diag", "Skipped invalid or oversized event")
        val row = if (valid) requireNotNull(encoded) else stored.toJson().toString()
        buffer.addLast(stored)
        rows.addLast(row)
        bytes += row.toByteArray().size + 1
        while (buffer.size > MAX_ENTRIES || bytes > MAX_BYTES) {
            buffer.removeFirst()
            bytes -= rows.removeFirst().toByteArray().size + 1
        }
    }

    // Coalesce ICE bursts, and serialize clear and write operations on one thread.
    private fun persist() {
        val target = file ?: return
        if (writePending) return
        writePending = true
        writer.schedule({
            writePending = false
            runCatching {
                if (rows.isEmpty()) {
                    target.delete()
                    return@runCatching
                }
                val output = target.startWrite()
                try {
                    val stream = output.buffered()
                    stream.write('['.code)
                    rows.forEachIndexed { index, row ->
                        if (index > 0) stream.write(','.code)
                        stream.write(row.toByteArray())
                    }
                    stream.write(']'.code)
                    stream.flush()
                    target.finishWrite(output)
                } catch (e: Exception) {
                    target.failWrite(output)
                    throw e
                }
            }.onFailure { Log.w(TAG, "Cannot persist diagnostics", it) }
        }, 150, TimeUnit.MILLISECONDS)
    }

    fun record(level: String, tag: String, msg: String, data: Map<String, Any?>? = null) {
        val entry = DiagLogEntry(
            ts = System.currentTimeMillis(),
            level = level,
            tag = tag,
            msg = msg,
            data = data,
        )
        writer.execute {
            prune()
            append(entry)
            persist()
            publish()
        }
        val logLine = "[$tag] $msg" + if (data.isNullOrEmpty()) "" else " ${JSONObject(data)}"
        when (level) {
            "error" -> Log.e(TAG, logLine)
            "warn" -> Log.w(TAG, logLine)
            else -> Log.i(TAG, logLine)
        }
    }

    fun info(tag: String, msg: String, data: Map<String, Any?>? = null) =
        record("info", tag, msg, data)

    fun warn(tag: String, msg: String, data: Map<String, Any?>? = null) =
        record("warn", tag, msg, data)

    fun error(tag: String, msg: String, data: Map<String, Any?>? = null) =
        record("error", tag, msg, data)

    fun clear() {
        writer.execute {
            buffer.clear()
            rows.clear()
            bytes = 2
            persist()
            publish()
        }
    }

    fun uploadToCloudflare(
        serverUrl: String,
        roomId: String,
        appVersion: String,
        summary: Map<String, Any?>,
    ): DiagUploadResult {
        val base = serverUrl.trim().trimEnd('/').ifBlank { "https://nio-cast.wnli.cc" }
        val endpoint = "$base/api/diagnostics/logs"
        return try {
            val snapshot = writer.submit<List<String>> {
                prune()
                rows.toList()
            }.get()
            val payload = JSONObject().apply {
                put("source", "android")
                put("roomId", roomId)
                put("appVersion", appVersion)
                put(
                    "deviceInfo",
                    "${Build.MANUFACTURER} ${Build.MODEL} (Android ${Build.VERSION.RELEASE}, SDK ${Build.VERSION.SDK_INT})",
                )
                put("summary", JSONObject(summary))
            }

            val conn = (URL(endpoint).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 10_000
                readTimeout = 15_000
                doOutput = true
                setRequestProperty("Content-Type", "application/gzip")
            }
            GZIPOutputStream(conn.outputStream).bufferedWriter(Charsets.UTF_8).use { out ->
                out.write(payload.toString().dropLast(1))
                out.write(",\"events\":[")
                snapshot.forEachIndexed { index, row ->
                    if (index > 0) out.write(",")
                    out.write(row)
                }
                out.write("]}")
            }

            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val bodyText = stream?.use { s ->
                BufferedReader(InputStreamReader(s, Charsets.UTF_8)).readText()
            }.orEmpty()
            conn.disconnect()

            val resp = runCatching { JSONObject(bodyText) }.getOrNull()
            val ok = code in 200..299 && resp?.optBoolean("ok", false) == true
            val id = resp?.optString("id", "")?.takeIf { it.isNotBlank() }
            if (ok && id != null) {
                DiagUploadResult(ok = true, id = id)
            } else {
                val errMsg = resp?.optString("message")?.takeIf { it.isNotBlank() }
                    ?: resp?.optString("error")?.takeIf { it.isNotBlank() }
                    ?: "HTTP $code"
                DiagUploadResult(ok = false, error = errMsg)
            }
        } catch (t: Throwable) {
            DiagUploadResult(ok = false, error = t.message ?: t.javaClass.simpleName)
        }
    }
}
