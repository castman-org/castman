package com.niocast.daemon

import android.annotation.SuppressLint
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaCodec
import android.media.MediaFormat
import android.media.MediaRecorder
import android.os.Build
import android.util.Log
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Captures internal Android app/system audio via AudioSource.REMOTE_SUBMIX under shell UID (2000)
 * and encodes 48kHz stereo PCM to raw RFC-6716 Opus packets (~96kbps) via Android's built-in
 * `c2.android.opus.encoder`, suitable for direct WebCodecs `AudioDecoder({ codec: "opus" })`.
 */
class AudioCaptureSession(
    private val onOpusPacket: (opusBytes: ByteArray, ptsUs: Long) -> Unit,
) {
    companion object {
        private const val TAG = "NioAudioCap"
        private const val SAMPLE_RATE = 48_000
        private const val CHANNELS = 2
        private const val BITRATE_BPS = 96_000
        private const val PCM_FRAME_BYTES = 3840 // 20ms @ 48kHz stereo 16-bit PCM
    }

    private val running = AtomicBoolean(false)
    private var recorder: AudioRecord? = null
    private var codec: MediaCodec? = null
    private var captureThread: Thread? = null
    private var drainThread: Thread? = null

    @SuppressLint("MissingPermission")
    fun start(): Boolean {
        if (!running.compareAndSet(false, true)) return true

        val rec = createRemoteSubmixRecorder()
        if (rec == null || rec.state != AudioRecord.STATE_INITIALIZED) {
            Log.e(TAG, "AudioRecord REMOTE_SUBMIX init failed")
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
            Log.e(TAG, "Opus MediaCodec init failed: ${t.message}")
            rec.release()
            running.set(false)
            return false
        }

        recorder = rec
        codec = mc

        try {
            rec.startRecording()
            Log.i(TAG, "Internal audio capture started (REMOTE_SUBMIX 48kHz stereo -> Opus 96kbps)")
        } catch (t: Throwable) {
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
        try { captureThread?.interrupt() } catch (_: Throwable) {}
        try { drainThread?.interrupt() } catch (_: Throwable) {}
        try {
            recorder?.stop()
            recorder?.release()
        } catch (_: Throwable) {
        }
        try {
            codec?.stop()
            codec?.release()
        } catch (_: Throwable) {
        }
        recorder = null
        codec = null
        Log.i(TAG, "Internal audio capture stopped")
    }

    @SuppressLint("MissingPermission")
    private fun createRemoteSubmixRecorder(): AudioRecord? {
        val minBuf = AudioRecord.getMinBufferSize(
            SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_STEREO,
            AudioFormat.ENCODING_PCM_16BIT,
        )
        val bufSize = maxOf(minBuf, PCM_FRAME_BYTES * 6)
        val audioFormat = AudioFormat.Builder()
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(SAMPLE_RATE)
            .setChannelMask(AudioFormat.CHANNEL_IN_STEREO)
            .build()

        // Path 1: Android 12+ AudioRecord.Builder with com.android.shell AttributionSource Context
        try {
            val builder = AudioRecord.Builder()
                .setAudioFormat(audioFormat)
                .setBufferSizeInBytes(bufSize)

            if (Build.VERSION.SDK_INT >= 31) {
                HiddenApi.getShellContext()?.let { builder.setContext(it) }
            }

            // Try hidden AudioAttributes.Builder.setInternalCapturePreset(REMOTE_SUBMIX) first (scrcpy path)
            var setPreset = false
            try {
                val ab = AudioAttributes.Builder()
                val m = AudioAttributes.Builder::class.java.getMethod(
                    "setInternalCapturePreset",
                    Int::class.javaPrimitiveType,
                )
                m.invoke(ab, MediaRecorder.AudioSource.REMOTE_SUBMIX)
                val setAttr = AudioRecord.Builder::class.java.getMethod(
                    "setAudioAttributes",
                    AudioAttributes::class.java,
                )
                setAttr.invoke(builder, ab.build())
                setPreset = true
            } catch (_: Throwable) {
            }

            if (!setPreset) {
                builder.setAudioSource(MediaRecorder.AudioSource.REMOTE_SUBMIX)
            }

            val rec = builder.build()
            if (rec.state == AudioRecord.STATE_INITIALIZED) {
                Log.i(TAG, "AudioRecord created via Builder(REMOTE_SUBMIX, setPreset=$setPreset)")
                return rec
            }
            rec.release()
        } catch (t: Throwable) {
            Log.w(TAG, "AudioRecord.Builder failed: ${t.cause?.message ?: t.message}")
        }

        // Path 2: Legacy constructor fallback
        return try {
            AudioRecord(
                MediaRecorder.AudioSource.REMOTE_SUBMIX,
                SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_STEREO,
                AudioFormat.ENCODING_PCM_16BIT,
                bufSize,
            )
        } catch (t: Throwable) {
            Log.e(TAG, "Legacy AudioRecord failed: ${t.message}")
            null
        }
    }

    private fun feedLoop(rec: AudioRecord, mc: MediaCodec) {
        val pcm = ByteArray(PCM_FRAME_BYTES)
        var totalSamples = 0L
        while (running.get()) {
            try {
                val n = rec.read(pcm, 0, pcm.size)
                if (n <= 0) continue
                val inIdx = mc.dequeueInputBuffer(20_000)
                if (inIdx >= 0) {
                    val inBuf = mc.getInputBuffer(inIdx)
                    if (inBuf != null) {
                        inBuf.clear()
                        inBuf.put(pcm, 0, n)
                        val ptsUs = (totalSamples * 1_000_000L) / SAMPLE_RATE
                        totalSamples += (n / (CHANNELS * 2))
                        mc.queueInputBuffer(inIdx, 0, n, ptsUs, 0)
                    }
                }
            } catch (_: InterruptedException) {
                break
            } catch (t: Throwable) {
                if (running.get()) Log.w(TAG, "feedLoop error: ${t.message}")
                break
            }
        }
    }

    private fun drainLoop(mc: MediaCodec) {
        val info = MediaCodec.BufferInfo()
        while (running.get()) {
            try {
                val outIdx = mc.dequeueOutputBuffer(info, 20_000)
                if (outIdx >= 0) {
                    val outBuf = mc.getOutputBuffer(outIdx)
                    val isConfig = (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0
                    if (outBuf != null && info.size > 0 && !isConfig) {
                        outBuf.position(info.offset)
                        outBuf.limit(info.offset + info.size)
                        val opus = ByteArray(info.size)
                        outBuf.get(opus)
                        onOpusPacket(opus, info.presentationTimeUs)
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
