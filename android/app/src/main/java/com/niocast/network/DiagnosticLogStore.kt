package com.niocast.network

import android.os.Build
import android.util.Log
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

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
 * In-memory ring buffer of timestamped connection diagnostics for real-time UI display
 * and one-tap upload to Cloudflare Workers KV (`/api/diagnostics/logs`).
 */
object DiagnosticLogStore {
    private const val TAG = "DiagLog"
    private const val MAX_ENTRIES = 500

    private val lock = Any()
    private val buffer = ArrayDeque<DiagLogEntry>(MAX_ENTRIES)
    private val _entries = MutableStateFlow<List<DiagLogEntry>>(emptyList())
    val entries: StateFlow<List<DiagLogEntry>> = _entries

    fun record(level: String, tag: String, msg: String, data: Map<String, Any?>? = null) {
        val entry = DiagLogEntry(
            ts = System.currentTimeMillis(),
            level = level,
            tag = tag,
            msg = msg,
            data = data,
        )
        val snapshot: List<DiagLogEntry>
        synchronized(lock) {
            if (buffer.size >= MAX_ENTRIES) {
                buffer.removeFirst()
            }
            buffer.addLast(entry)
            snapshot = buffer.toList()
        }
        _entries.value = snapshot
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
        }
        _entries.value = emptyList()
    }

    fun uploadToCloudflare(
        serverUrl: String,
        roomId: String,
        appVersion: String,
        summary: Map<String, Any?>,
    ): DiagUploadResult {
        val base = serverUrl.trim().trimEnd('/').ifBlank { "https://nio-cast.wnli.cc" }
        val endpoint = "$base/api/diagnostics/logs"
        val snapshot = synchronized(lock) { buffer.toList() }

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
                put("events", JSONArray().apply {
                    for (entry in snapshot) put(entry.toJson())
                })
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
