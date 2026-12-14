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
import java.io.OutputStreamWriter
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
) {
    fun formatShort(): String {
        val time = SimpleDateFormat("HH:mm:ss.SSS", Locale.US).format(Date(ts))
        val mark = when (level) {
            "error" -> "E"
            "warn" -> "W"
            else -> "I"
        }
        val extra = if (data.isNullOrEmpty()) "" else " ${JSONObject(data)}"
        return "$time $mark/$tag: $msg$extra"
    }

    fun toJson(): JSONObject = JSONObject().apply {
        put("ts", ts)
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
    private const val MAX_ENTRIES = 500
    private const val MAX_BYTES = 384 * 1024
    private const val RETENTION_MS = 24 * 60 * 60 * 1000L
    private val writer = Executors.newSingleThreadScheduledExecutor()
    private var file: AtomicFile? = null
    private var writePending = false
    private val rows = ArrayDeque<String>()
    private var bytes = 2

    private val lock = Any()
    private val buffer = ArrayDeque<DiagLogEntry>(MAX_ENTRIES)
    private val _entries = MutableStateFlow<List<DiagLogEntry>>(emptyList())
    val entries: StateFlow<List<DiagLogEntry>> = _entries

    fun initialize(context: Context) = synchronized(lock) {
        if (file != null) return@synchronized
        val history = AtomicFile(File(context.noBackupFilesDir, "diagnostics-v1.json"))
        file = history
        writer.scheduleWithFixedDelay({ synchronized(lock) { prune() } }, 1, 1, TimeUnit.MINUTES)
        if (!history.baseFile.exists()) return@synchronized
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
                    obj.optString("tag", "diag"), obj.optString("msg"), data))
            }
            if (saved.length() != rows.size) persist()
            _entries.value = buffer.toList()
        }.onFailure {
            Log.w(TAG, "Cannot restore diagnostics", it)
            persist()
        }
        Unit
    }

    private fun prune(now: Long = System.currentTimeMillis()) {
        if (buffer.none { it.ts <= now - RETENTION_MS || it.ts > now }) return
        val kept = buffer.filter { it.ts > now - RETENTION_MS && it.ts <= now }
        buffer.clear()
        rows.clear()
        bytes = 2
        kept.forEach(::append)
        _entries.value = buffer.toList()
        persist()
    }

    private fun append(entry: DiagLogEntry) {
        val encoded = runCatching { entry.toJson().toString() }.getOrNull()
        val valid = encoded != null && encoded.toByteArray().size + 3 <= MAX_BYTES
        val stored = if (valid) entry else DiagLogEntry(entry.ts, "warn", "diag", "Skipped invalid or oversized event")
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
        writer.execute {
            val snapshot = synchronized(lock) {
                writePending = false
                rows.toList()
            }
            runCatching {
                if (snapshot.isEmpty()) {
                    target.delete()
                    return@runCatching
                }
                val output = target.startWrite()
                try {
                    output.write(snapshot.joinToString(",", "[", "]").toByteArray())
                    target.finishWrite(output)
                } catch (e: Exception) {
                    target.failWrite(output)
                    throw e
                }
            }.onFailure { Log.w(TAG, "Cannot persist diagnostics", it) }
        }
    }

    fun record(level: String, tag: String, msg: String, data: Map<String, Any?>? = null) {
        val entry = DiagLogEntry(
            ts = System.currentTimeMillis(),
            level = level,
            tag = tag,
            msg = msg,
            data = data,
        )
        synchronized(lock) {
            prune()
            append(entry)
            persist()
            _entries.value = buffer.toList()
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
        synchronized(lock) {
            buffer.clear()
            rows.clear()
            bytes = 2
            persist()
            _entries.value = emptyList()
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
        val snapshot = synchronized(lock) {
            prune()
            rows.toList()
        }

        return try {
            val payload = JSONObject().apply {
                put("source", "android")
                put("roomId", roomId)
                put("appVersion", appVersion)
                put(
                    "deviceInfo",
                    "${Build.MANUFACTURER} ${Build.MODEL} (Android ${Build.VERSION.RELEASE}, SDK ${Build.VERSION.SDK_INT})",
                )
                put("summary", JSONObject(summary))
                put("events", JSONArray(snapshot.joinToString(",", "[", "]")))
            }

            val conn = (URL(endpoint).openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 10_000
                readTimeout = 15_000
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
            }
            OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { writer ->
                writer.write(payload.toString())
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
