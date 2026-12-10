package com.niocast.daemon

import android.annotation.SuppressLint
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.AudioTimestamp
import android.media.MediaCodec
import android.media.MediaFormat
import android.media.MediaRecorder
import android.os.Build
import android.os.Process
import android.util.Log
import com.niocast.protocol.LoopbackFlags
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.abs

data class AudioCaptureStats(
    val captured: Long,
    val silenceSkipped: Long,
    val dropped: Long,
    val unsupportedReason: String?,
)

/**
 * Captures internal Android app/system audio via AudioSource.REMOTE_SUBMIX under shell UID (2000)
 * and encodes 48kHz stereo PCM to raw RFC-6716 Opus packets (128kbps) via Android's built-in
 * Opus MediaCodec encoder with unified CLOCK_MONOTONIC timestamps and 64-bit silence gating.
 */
class AudioCaptureSession(
    private val onOpusPacket: (opusBytes: ByteArray, ptsUs: Long, flags: Int) -> Unit,
) {
    companion object {
        private const val TAG = "NioAudioCap"
        const val SAMPLE_RATE = 48_000
        const val CHANNELS = 2
        const val BITRATE_BPS = 128_000
        const val PCM_FRAME_BYTES = 3_840 // 20ms @ 48kHz stereo 16-bit PCM
        const val AUDIO_RECORD_BUFFER_BYTES = PCM_FRAME_BYTES * 4 // 80ms ring buffer
        const val SILENCE_GATE_HOLD_FRAMES = 15 // 300ms (15 * 20ms)
        private const val DEQUEUE_TIMEOUT_US = 10_000L

        internal data class BuilderAttempt(
            val useShellContext: Boolean,
            val useInternalPreset: Boolean,
            val shellPackageName: String = "com.android.shell",
        )

        /**
         * Ordered AudioRecord.Builder attempts for REMOTE_SUBMIX across Android 11–16 & OEM ROMs.
         * Intentionally omits `setPrivacySensitive(...)` (AOSP rejects any non-default privacy
         * flag on REMOTE_SUBMIX with UnsupportedOperationException) and `setPerformanceMode(...)`
         * (virtual r_submix HAL does not support low-latency/fast capture).
         */
        internal fun defaultBuilderAttempts(): List<BuilderAttempt> = listOf(
            BuilderAttempt(useShellContext = true, useInternalPreset = true, shellPackageName = "com.android.shell"),
            BuilderAttempt(useShellContext = true, useInternalPreset = false, shellPackageName = "com.android.shell"),
            BuilderAttempt(useShellContext = true, useInternalPreset = true, shellPackageName = "shell"),
            BuilderAttempt(useShellContext = true, useInternalPreset = false, shellPackageName = "shell"),
            BuilderAttempt(useShellContext = false, useInternalPreset = true),
            BuilderAttempt(useShellContext = false, useInternalPreset = false),
        )

        internal fun formatUnavailableReason(lastError: String?): String {
            val trimmed = lastError?.trim()?.take(80)
            return if (trimmed.isNullOrEmpty()) {
                "REMOTE_SUBMIX_UNAVAILABLE"
            } else {
                "REMOTE_SUBMIX_UNAVAILABLE ($trimmed)"
            }
        }

        /**
         * Fast 8-byte Long-step silence detector (<2 us for 3,840 B PCM).
         */
        internal fun isAllZeroPcm(pcm: ByteArray, length: Int = pcm.size): Boolean {
            val safeLen = minOf(length, pcm.size)
            if (safeLen <= 0) return true
            val bb = ByteBuffer.wrap(pcm, 0, safeLen).order(ByteOrder.nativeOrder())
            var offset = 0
            val longEnd = safeLen and 7.inv()
            while (offset < longEnd) {
                if (bb.getLong(offset) != 0L) return false
                offset += 8
            }
            while (offset < safeLen) {
                if (pcm[offset] != 0.toByte()) return false
                offset++
            }
            return true
        }
    }

    private val running = AtomicBoolean(false)
    private var recorder: AudioRecord? = null
    private var codec: MediaCodec? = null
    private var captureThread: Thread? = null
    private var drainThread: Thread? = null

    private val capturedPackets = AtomicLong(0L)
    private val silenceSkippedFrames = AtomicLong(0L)
    private val droppedFrames = AtomicLong(0L)
    private val silenceResumePtsUs = AtomicLong(-1L)

    @Volatile
    var unsupportedReason: String? = null
        private set

    fun snapshotStats(): AudioCaptureStats {
        return AudioCaptureStats(
            captured = capturedPackets.get(),
            silenceSkipped = silenceSkippedFrames.get(),
            dropped = droppedFrames.get(),
            unsupportedReason = unsupportedReason,
        )
    }

    @SuppressLint("MissingPermission")
    fun start(): Boolean {
        if (!running.compareAndSet(false, true)) return true
        unsupportedReason = null
        silenceResumePtsUs.set(-1L)

        val (rec, lastErr) = createRemoteSubmixRecorder()
        if (rec == null || rec.state != AudioRecord.STATE_INITIALIZED) {
            val reason = formatUnavailableReason(lastErr)
            unsupportedReason = reason
            Log.e(TAG, "AudioRecord REMOTE_SUBMIX init failed ($reason)")
            rec?.release()
            running.set(false)
            return false
        }

        val mc = try {
            val format = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_OPUS, SAMPLE_RATE, CHANNELS).apply {
                setInteger(MediaFormat.KEY_BIT_RATE, BITRATE_BPS)
                setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, PCM_FRAME_BYTES * 4)
            }
            MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_OPUS).apply {
                configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
                start()
            }
        } catch (t: Throwable) {
            val reason = "OPUS_ENCODER_UNSUPPORTED: ${t.message ?: "API ${Build.VERSION.SDK_INT}"}"
            unsupportedReason = reason
            Log.e(TAG, "Opus MediaCodec init failed: $reason")
            rec.release()
            running.set(false)
            return false
        }

        recorder = rec
        codec = mc

        try {
            rec.startRecording()
            Log.i(TAG, "Internal audio capture started (REMOTE_SUBMIX 48kHz stereo 80ms buf -> Opus 128kbps)")
        } catch (t: Throwable) {
            unsupportedReason = "START_RECORDING_FAILED: ${t.message}"
            Log.e(TAG, "startRecording failed: ${t.message}")
            stop()
            return false
        }

        drainThread = Thread({ drainLoop(mc) }, "audio-opus-drain").apply {
            isDaemon = true
            start()
        }

        captureThread = Thread({ feedLoop(rec, mc) }, "audio-pcm-feed").apply {
            isDaemon = true
            start()
        }

        return true
    }

    fun stop() {
        if (!running.compareAndSet(true, false)) return
        runCatching { captureThread?.interrupt() }
        runCatching { drainThread?.interrupt() }
        runCatching { captureThread?.join(150) }
        runCatching { drainThread?.join(150) }
        runCatching {
            recorder?.stop()
            recorder?.release()
        }
        runCatching {
            codec?.stop()
            codec?.release()
        }
        recorder = null
        codec = null
        captureThread = null
        drainThread = null
        silenceResumePtsUs.set(-1L)
        Log.i(TAG, "Internal audio capture stopped")
    }

    @SuppressLint("MissingPermission")
    private fun createRemoteSubmixRecorder(): Pair<AudioRecord?, String?> {
        val minBuf = AudioRecord.getMinBufferSize(
            SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_STEREO,
            AudioFormat.ENCODING_PCM_16BIT,
        )
        val bufSize = maxOf(minBuf, AUDIO_RECORD_BUFFER_BYTES)
        val audioFormat = AudioFormat.Builder()
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(SAMPLE_RATE)
            .setChannelMask(AudioFormat.CHANNEL_IN_STEREO)
            .build()

        var lastError: String? = null
        for (attempt in defaultBuilderAttempts()) {
            val (rec, err) = tryBuildAudioRecord(audioFormat, bufSize, attempt)
            if (rec != null) return Pair(rec, null)
            if (err != null) lastError = err
        }

        // Final fallback: legacy constructor
        return try {
            val legacy = AudioRecord(
                MediaRecorder.AudioSource.REMOTE_SUBMIX,
                SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_STEREO,
                AudioFormat.ENCODING_PCM_16BIT,
                bufSize,
            )
            if (legacy.state == AudioRecord.STATE_INITIALIZED) {
                Log.i(TAG, "AudioRecord created via legacy constructor")
                Pair(legacy, null)
            } else {
                val state = legacy.state
                legacy.release()
                Pair(null, lastError ?: "legacy state=$state")
            }
        } catch (t: Throwable) {
            val msg = t.cause?.message ?: t.message ?: t.javaClass.simpleName
            Log.e(TAG, "Legacy AudioRecord failed: $msg")
            Pair(null, lastError ?: msg)
        }
    }

    @SuppressLint("MissingPermission")
    private fun tryBuildAudioRecord(
        audioFormat: AudioFormat,
        bufSize: Int,
        attempt: BuilderAttempt,
    ): Pair<AudioRecord?, String?> {
        return try {
            val builder = AudioRecord.Builder()
                .setAudioFormat(audioFormat)
                .setBufferSizeInBytes(bufSize)

            if (attempt.useShellContext && Build.VERSION.SDK_INT >= 31) {
                HiddenApi.getShellContext(attempt.shellPackageName)?.let { builder.setContext(it) }
            }

            var presetApplied = false
            if (attempt.useInternalPreset) {
                runCatching {
                    val ab = AudioAttributes.Builder()
                    ab.javaClass.getMethod("setInternalCapturePreset", Int::class.javaPrimitiveType)
                        .invoke(ab, MediaRecorder.AudioSource.REMOTE_SUBMIX)
                    builder.javaClass.getMethod("setAudioAttributes", AudioAttributes::class.java)
                        .invoke(builder, ab.build())
                    presetApplied = true
                }
            }

            if (!presetApplied) {
                builder.setAudioSource(MediaRecorder.AudioSource.REMOTE_SUBMIX)
            }

            val rec = builder.build()
            if (rec.state == AudioRecord.STATE_INITIALIZED) {
                Log.i(
                    TAG,
                    "AudioRecord initialized (shellCtx=${attempt.useShellContext}, pkg=${attempt.shellPackageName}, internalPreset=$presetApplied, buf=$bufSize)",
                )
                return Pair(rec, null)
            }
            val state = rec.state
            rec.release()
            Pair(null, "state=$state")
        } catch (t: Throwable) {
            val err = t.cause?.message ?: t.message ?: t.javaClass.simpleName
            Log.w(
                TAG,
                "AudioRecord.Builder attempt (shellCtx=${attempt.useShellContext}, pkg=${attempt.shellPackageName}, preset=${attempt.useInternalPreset}) failed: $err",
            )
            Pair(null, err)
        }
    }

    private fun feedLoop(rec: AudioRecord, mc: MediaCodec) {
        runCatching { Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO) }
        val pcm = ByteArray(PCM_FRAME_BYTES)
        val audioTs = AudioTimestamp()
        val bytesPerFrame = CHANNELS * 2
        var totalFramesRead = 0L
        var pllPtsUs = -1L
        var consecutiveSilentFrames = 0
        var inSilenceGate = false

        while (running.get()) {
            try {
                val n = rec.read(pcm, 0, pcm.size)
                if (n <= 0) continue

                val framesInChunk = (n / bytesPerFrame).toLong()
                val chunkStartFrame = totalFramesRead
                // Always advance sample counter even on silence gating or encoder timeout
                totalFramesRead += framesInChunk

                val ptsUs = resolveMonotonicPtsUs(
                    rec = rec,
                    audioTs = audioTs,
                    chunkStartFrame = chunkStartFrame,
                    framesInChunk = framesInChunk,
                    prevPllPtsUs = pllPtsUs,
                )
                pllPtsUs = ptsUs

                if (isAllZeroPcm(pcm, n)) {
                    consecutiveSilentFrames++
                    if (consecutiveSilentFrames > SILENCE_GATE_HOLD_FRAMES) {
                        inSilenceGate = true
                        silenceSkippedFrames.incrementAndGet()
                        continue
                    }
                } else {
                    consecutiveSilentFrames = 0
                }

                val inIdx = mc.dequeueInputBuffer(DEQUEUE_TIMEOUT_US)
                if (inIdx >= 0) {
                    val inBuf = mc.getInputBuffer(inIdx)
                    if (inBuf != null) {
                        inBuf.clear()
                        inBuf.put(pcm, 0, n)
                        if (inSilenceGate) {
                            silenceResumePtsUs.compareAndSet(-1L, ptsUs)
                            inSilenceGate = false
                        }
                        mc.queueInputBuffer(inIdx, 0, n, ptsUs, 0)
                    }
                } else {
                    droppedFrames.incrementAndGet()
                }
            } catch (_: InterruptedException) {
                break
            } catch (t: Throwable) {
                if (running.get()) Log.w(TAG, "feedLoop error: ${t.message}")
                break
            }
        }
    }

    /**
     * Resolves a unified `CLOCK_MONOTONIC` capture timestamp in microseconds matching
     * SurfaceFlinger/MediaCodec video PTS. Uses `AudioTimestamp.TIMEBASE_MONOTONIC` first,
     * with a gentle sample-clock PLL anchored to `System.nanoTime() / 1_000L` as fallback
     * (never `elapsedRealtimeNanos`).
     */
    private fun resolveMonotonicPtsUs(
        rec: AudioRecord,
        audioTs: AudioTimestamp,
        chunkStartFrame: Long,
        framesInChunk: Long,
        prevPllPtsUs: Long,
    ): Long {
        val nowMonotonicUs = System.nanoTime() / 1_000L
        val chunkDurationUs = (framesInChunk * 1_000_000L) / SAMPLE_RATE

        val status = runCatching {
            rec.getTimestamp(audioTs, AudioTimestamp.TIMEBASE_MONOTONIC)
        }.getOrDefault(AudioRecord.ERROR_INVALID_OPERATION)

        if (status == AudioRecord.SUCCESS && audioTs.nanoTime > 0L) {
            val frameDelta = chunkStartFrame - audioTs.framePosition
            val tsUs = (audioTs.nanoTime / 1_000L) + (frameDelta * 1_000_000L) / SAMPLE_RATE
            if (tsUs > 0L && abs(nowMonotonicUs - tsUs) < 5_000_000L) {
                return tsUs
            }
        }

        // Gentle sample-clock PLL fallback anchored strictly to CLOCK_MONOTONIC (System.nanoTime)
        val anchorUs = (nowMonotonicUs - chunkDurationUs).coerceAtLeast(0L)
        if (prevPllPtsUs < 0L) return anchorUs
        val expectedUs = prevPllPtsUs + chunkDurationUs
        val driftUs = anchorUs - expectedUs
        return if (abs(driftUs) > 50_000L) {
            anchorUs
        } else {
            expectedUs + (driftUs / 20L)
        }
    }

    private fun drainLoop(mc: MediaCodec) {
        runCatching { Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO) }
        val info = MediaCodec.BufferInfo()
        while (running.get()) {
            try {
                val outIdx = mc.dequeueOutputBuffer(info, DEQUEUE_TIMEOUT_US)
                if (outIdx >= 0) {
                    val outBuf = mc.getOutputBuffer(outIdx)
                    val isConfig = (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0
                    if (outBuf != null && info.size > 0 && !isConfig) {
                        outBuf.position(info.offset)
                        outBuf.limit(info.offset + info.size)
                        val opus = ByteArray(info.size)
                        outBuf.get(opus)
                        val resumePts = silenceResumePtsUs.get()
                        val flags = if (resumePts >= 0 && info.presentationTimeUs >= resumePts &&
                            silenceResumePtsUs.compareAndSet(resumePts, -1L)
                        ) {
                            LoopbackFlags.SILENCE_RESUME
                        } else {
                            LoopbackFlags.NONE
                        }
                        capturedPackets.incrementAndGet()
                        onOpusPacket(opus, info.presentationTimeUs, flags)
                    }
                    mc.releaseOutputBuffer(outIdx, false)
                }
            } catch (_: InterruptedException) {
                break
            } catch (t: Throwable) {
                if (running.get()) Log.w(TAG, "drainLoop error: ${t.message}")
                break
            }
        }
    }
}
