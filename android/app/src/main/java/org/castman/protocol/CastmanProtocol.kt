package org.castman.protocol

import java.io.DataInputStream
import java.io.EOFException
import java.io.IOException

/**
 * Unified castman wire framing, DataChannel topology, stage IDs, and control commands.
 * Mirrors `shared/src/protocol.ts` and `shared/src/framing.ts`.
 *
 * Wire formats:
 * - Loopback IPC (`DisplayHostDaemon` <-> `CastmanSessionService`, 20 B fixed `"NC"` header):
 *     [0..1]   0x4E 0x43 ("NC")
 *     [2]      u8  version = 1
 *     [3]      u8  streamType (0..2 video slots, 16 audio Opus, 32 control JSON, 33 daemon telemetry JSON)
 *     [4]      u8  flags (0x01 KEYFRAME, 0x02 CODEC_CONFIG, 0x04 SILENCE_RESUME)
 *     [5]      u8  slotId (0..2, else 0)
 *     [6..7]   u16 BE seq
 *     [8..15]  i64 BE ptsUs (CLOCK_MONOTONIC microseconds)
 *     [16..19] u32 BE payloadLen
 *     [20..]   raw payload bytes
 *
 * - Over-the-Air Video Chunk (16 B fixed `"NV"` header):
 *     [0..1]   0x4E 0x56 ("NV")
 *     [2]      u8  ((version << 4) | (flags & 0x0F)) (0x01 KEYFRAME, 0x02 CODEC_CONFIG)
 *     [3]      u8  slotIndex (0..2)
 *     [4..5]   u16 BE frameSeq
 *     [6..7]   u16 BE chunkIdx
 *     [8..9]   u16 BE chunkCount (u16)
 *     [10..15] u48 BE ptsUs (CLOCK_MONOTONIC microseconds)
 *     [16..]   raw Annex-B H.264 slice
 *
 * - Over-the-Air Audio Packet (12 B fixed `"NA"` header):
 *     [0..1]   0x4E 0x41 ("NA")
 *     [2]      u8  ((version << 4) | (flags & 0x0F)) (0x01 SILENCE_RESUME)
 *     [3]      u8  formatId (0x01 = Opus 48kHz stereo 20ms)
 *     [4..5]   u16 BE audioSeq
 *     [6..11]  u48 BE ptsUs (CLOCK_MONOTONIC microseconds)
 *     [12..]   raw RFC-6716 Opus bytes
 */
object DataChannels {
    const val CONTROL = "nc.control"
    val VIDEO = arrayOf("nc.video.0", "nc.video.1", "nc.video.2")
    const val AUDIO = "nc.audio"
    const val DLNA = "nc.dlna"
}

object LoopbackStreamType {
    const val VIDEO_0 = 0
    const val VIDEO_1 = 1
    const val VIDEO_2 = 2
    const val AUDIO_OPUS = 16
    const val CONTROL_JSON = 32
    const val DAEMON_TELEMETRY = 33
    const val DAEMON_DIAGNOSTIC = 34
}

object LoopbackFlags {
    const val NONE = 0
    const val KEYFRAME = 0x01
    const val CODEC_CONFIG = 0x02
    const val SILENCE_RESUME = 0x04
}

object VideoFlags {
    const val NONE = 0
    const val KEYFRAME = 0x01
    const val CODEC_CONFIG = 0x02
}

object AudioFlags {
    const val NONE = 0
    const val SILENCE_RESUME = 0x01
}

object NcCmd {
    const val INPUT_POINTER = "input.pointer"
    const val INPUT_KEY = "input.key"
    const val INPUT_TEXT = "input.text"
    const val APPS_LIST_REQ = "apps.list.req"
    const val APPS_LIST_RES = "apps.list.res"
    const val APPS_ICON_REQ = "apps.icon.req"
    const val APPS_ICON_RES = "apps.icon.res"
    const val SLOT_VISIBILITY = "slot.visibility"
    const val LAN_SIGNAL = "session.lanSignal"
    const val SURFACE_OPEN = "surface.open"
    const val SURFACE_CLOSE = "surface.close"
    const val SURFACE_RELAUNCH = "surface.relaunch"
    const val SURFACE_UI_FALLBACK = "surface.uiFallback"
    const val SURFACE_LAYOUT = "surface.layout"
    const val SURFACE_FULLSCREEN = "surface.fullscreen"
    const val SURFACE_ORIENTATION = "surface.orientation"
    const val SURFACE_ORIENTATION_CHANGED = "surface.orientationChanged"
    const val NOTIFICATION_POST = "notification.post"
    const val NOTIFICATION_REMOVE = "notification.remove"
    const val NOTIFICATION_DISMISS = "notification.dismiss"
    const val NOTIFICATION_LIST_REQ = "notification.list.req"
    const val NOTIFICATION_LIST_RES = "notification.list.res"
    const val DEVICE_SCREEN_POWER = "device.screenPower"
    const val DAEMON_PANEL_RENEW = "daemon.panelRenew"
    const val DEVICE_SCREEN_POWER_ACK = "device.screenPowerAck"
    const val STREAM_QUALITY = "stream.quality"
    const val STREAM_TELEMETRY = "stream.telemetry"
    const val AUDIO_OUTPUT = "audio.output"
    const val SESSION_TERMINATE = "session.terminate"
    const val DAEMON_SHUTDOWN = "daemon.shutdown"
}

object CastmanProtocol {
    val STAGE_IDS: List<String> = listOf("stage-0", "stage-1", "stage-2")
    const val HOME_SCREEN_TARGET = "@castman/home"

    const val PROTOCOL_VERSION = 1
    const val BROWSER_KIND = "browserKind"
    const val LABEL_AT = "browserLabelAt"
    const val WAKE_SOCKET_PREFIX = "/ws/wake/"

    const val LOOPBACK_MAGIC_0: Byte = 0x4E // 'N'
    const val LOOPBACK_MAGIC_1: Byte = 0x43 // 'C'
    const val LOOPBACK_HEADER_SIZE = 20
    const val MAX_LOOPBACK_PAYLOAD_BYTES = 16 * 1024 * 1024

    const val VIDEO_MAGIC_0: Byte = 0x4E // 'N'
    const val VIDEO_MAGIC_1: Byte = 0x56 // 'V'
    const val VIDEO_HEADER_SIZE = 16
    const val DEFAULT_VIDEO_CHUNK_BYTES = 4_096

    const val AUDIO_MAGIC_0: Byte = 0x4E // 'N'
    const val AUDIO_MAGIC_1: Byte = 0x41 // 'A'
    const val AUDIO_HEADER_SIZE = 12
    const val AUDIO_FORMAT_OPUS_48K_STEREO_20MS = 0x01

    private const val U48_MASK = 0x0000_FFFF_FFFF_FFFFL

    data class LoopbackHeader(
        val version: Int,
        val streamType: Int,
        val flags: Int,
        val slotId: Int,
        val seq: Int,
        val ptsUs: Long,
        val payloadLen: Int,
    )

    data class LoopbackFrame(
        val header: LoopbackHeader,
        val payload: ByteArray,
    )

    data class VideoChunk(
        val version: Int,
        val flags: Int,
        val slotIndex: Int,
        val frameSeq: Int,
        val chunkIdx: Int,
        val chunkCount: Int,
        val ptsUs: Long,
        val payload: ByteArray,
    )

    data class AudioPacket(
        val version: Int,
        val flags: Int,
        val formatId: Int,
        val audioSeq: Int,
        val ptsUs: Long,
        val payload: ByteArray,
    )

    fun stageIdToSlotIndex(stageId: String): Int = when (stageId) {
        "stage-0" -> 0
        "stage-1" -> 1
        "stage-2" -> 2
        else -> 0
    }

    fun slotIndexToStageId(slotIndex: Int): String = STAGE_IDS.getOrElse(slotIndex) { STAGE_IDS[0] }

    fun loopbackToVideoFlags(loopbackFlags: Int): Int {
        return loopbackFlags and (VideoFlags.KEYFRAME or VideoFlags.CODEC_CONFIG)
    }

    fun loopbackToAudioFlags(loopbackFlags: Int): Int {
        return if ((loopbackFlags and LoopbackFlags.SILENCE_RESUME) != 0) {
            AudioFlags.SILENCE_RESUME
        } else {
            AudioFlags.NONE
        }
    }

    /**
     * Writes the 20-byte `"NC"` loopback header into [out] starting at index 0.
     */
    fun writeLoopbackHeader(
        out: ByteArray,
        streamType: Int,
        flags: Int,
        slotId: Int,
        seq: Int,
        ptsUs: Long,
        payloadLen: Int,
        version: Int = PROTOCOL_VERSION,
    ) {
        require(out.size >= LOOPBACK_HEADER_SIZE) { "Header buffer too small: ${out.size}" }
        require(payloadLen >= 0) { "Negative payloadLen: $payloadLen" }
        val u16Seq = seq and 0xFFFF
        out[0] = LOOPBACK_MAGIC_0
        out[1] = LOOPBACK_MAGIC_1
        out[2] = (version and 0xFF).toByte()
        out[3] = (streamType and 0xFF).toByte()
        out[4] = (flags and 0xFF).toByte()
        out[5] = (slotId and 0xFF).toByte()
        out[6] = ((u16Seq ushr 8) and 0xFF).toByte()
        out[7] = (u16Seq and 0xFF).toByte()
        writeInt64BE(out, 8, ptsUs)
        writeInt32BE(out, 16, payloadLen)
    }

    fun encodeLoopbackFrame(
        streamType: Int,
        payload: ByteArray,
        flags: Int = LoopbackFlags.NONE,
        slotId: Int = 0,
        seq: Int = 0,
        ptsUs: Long = 0L,
        version: Int = PROTOCOL_VERSION,
    ): ByteArray {
        val out = ByteArray(LOOPBACK_HEADER_SIZE + payload.size)
        writeLoopbackHeader(out, streamType, flags, slotId, seq, ptsUs, payload.size, version)
        System.arraycopy(payload, 0, out, LOOPBACK_HEADER_SIZE, payload.size)
        return out
    }

    fun parseLoopbackHeader(buf: ByteArray, offset: Int = 0): LoopbackHeader? {
        if (buf.size - offset < LOOPBACK_HEADER_SIZE) return null
        if (buf[offset] != LOOPBACK_MAGIC_0 || buf[offset + 1] != LOOPBACK_MAGIC_1) return null
        val version = buf[offset + 2].toInt() and 0xFF
        if (version != PROTOCOL_VERSION) return null
        val streamType = buf[offset + 3].toInt() and 0xFF
        val flags = buf[offset + 4].toInt() and 0xFF
        val slotId = buf[offset + 5].toInt() and 0xFF
        val seq = ((buf[offset + 6].toInt() and 0xFF) shl 8) or (buf[offset + 7].toInt() and 0xFF)
        val ptsUs = readInt64BE(buf, offset + 8)
        val payloadLen = readInt32BE(buf, offset + 16)
        if (payloadLen < 0 || payloadLen > MAX_LOOPBACK_PAYLOAD_BYTES) return null
        return LoopbackHeader(
            version = version,
            streamType = streamType,
            flags = flags,
            slotId = slotId,
            seq = seq,
            ptsUs = ptsUs,
            payloadLen = payloadLen,
        )
    }

    /**
     * Reads one complete `"NC"` loopback frame from [input] using a reusable 20-byte [headerBuf].
     * Returns null on clean EOF; throws [IOException] on framing corruption.
     */
    @Throws(IOException::class)
    fun readLoopbackFrame(
        input: DataInputStream,
        headerBuf: ByteArray = ByteArray(LOOPBACK_HEADER_SIZE),
    ): LoopbackFrame? {
        val first = input.read()
        if (first == -1) return null
        headerBuf[0] = first.toByte()
        try {
            input.readFully(headerBuf, 1, LOOPBACK_HEADER_SIZE - 1)
        } catch (_: EOFException) {
            return null
        }
        val header = parseLoopbackHeader(headerBuf)
            ?: throw IOException(
                "Invalid loopback NC header: magic=0x${(headerBuf[0].toInt() and 0xFF).toString(16)}" +
                    "${(headerBuf[1].toInt() and 0xFF).toString(16)} ver=${headerBuf[2].toInt() and 0xFF}",
            )
        val payload = ByteArray(header.payloadLen)
        if (header.payloadLen > 0) {
            input.readFully(payload)
        }
        return LoopbackFrame(header, payload)
    }

    /**
     * Splits raw Annex-B H.264 bytes into `"NV"` 16-byte-header chunks for per-slot DataChannel transport.
     */
    fun encodeVideoChunks(
        slotIndex: Int,
        frameSeq: Int,
        ptsUs: Long,
        flags: Int,
        h264: ByteArray,
        maxChunkBytes: Int = DEFAULT_VIDEO_CHUNK_BYTES,
    ): List<ByteArray> {
        require(slotIndex in 0..2) { "Invalid slotIndex: $slotIndex" }
        require(maxChunkBytes > 0) { "maxChunkBytes must be > 0" }
        val total = maxOf(1, (h264.size + maxChunkBytes - 1) / maxChunkBytes)
        require(total <= 0xFFFF) { "Frame too large to chunk: $total > 65535" }

        val verAndFlags = (((PROTOCOL_VERSION and 0x0F) shl 4) or (flags and 0x0F)).toByte()
        val u16Seq = frameSeq and 0xFFFF
        val safePts = ptsUs.coerceAtLeast(0L) and U48_MASK
        val chunks = ArrayList<ByteArray>(total)

        for (idx in 0 until total) {
            val start = idx * maxChunkBytes
            val end = minOf(h264.size, start + maxChunkBytes)
            val sliceLen = maxOf(0, end - start)
            val out = ByteArray(VIDEO_HEADER_SIZE + sliceLen)
            out[0] = VIDEO_MAGIC_0
            out[1] = VIDEO_MAGIC_1
            out[2] = verAndFlags
            out[3] = (slotIndex and 0xFF).toByte()
            out[4] = ((u16Seq ushr 8) and 0xFF).toByte()
            out[5] = (u16Seq and 0xFF).toByte()
            out[6] = ((idx ushr 8) and 0xFF).toByte()
            out[7] = (idx and 0xFF).toByte()
            out[8] = ((total ushr 8) and 0xFF).toByte()
            out[9] = (total and 0xFF).toByte()
            writeUint48BE(out, 10, safePts)
            if (sliceLen > 0) {
                System.arraycopy(h264, start, out, VIDEO_HEADER_SIZE, sliceLen)
            }
            chunks.add(out)
        }
        return chunks
    }

    fun parseVideoChunk(bytes: ByteArray): VideoChunk? {
        if (bytes.size < VIDEO_HEADER_SIZE) return null
        if (bytes[0] != VIDEO_MAGIC_0 || bytes[1] != VIDEO_MAGIC_1) return null
        val verFlags = bytes[2].toInt() and 0xFF
        val version = (verFlags ushr 4) and 0x0F
        if (version != PROTOCOL_VERSION) return null
        val flags = verFlags and 0x0F
        val slotIndex = bytes[3].toInt() and 0xFF
        val frameSeq = ((bytes[4].toInt() and 0xFF) shl 8) or (bytes[5].toInt() and 0xFF)
        val chunkIdx = ((bytes[6].toInt() and 0xFF) shl 8) or (bytes[7].toInt() and 0xFF)
        val chunkCount = ((bytes[8].toInt() and 0xFF) shl 8) or (bytes[9].toInt() and 0xFF)
        if (chunkCount <= 0 || chunkIdx >= chunkCount) return null
        val ptsUs = readUint48BE(bytes, 10)
        val payload = bytes.copyOfRange(VIDEO_HEADER_SIZE, bytes.size)
        return VideoChunk(
            version = version,
            flags = flags,
            slotIndex = slotIndex,
            frameSeq = frameSeq,
            chunkIdx = chunkIdx,
            chunkCount = chunkCount,
            ptsUs = ptsUs,
            payload = payload,
        )
    }

    /**
     * Encodes one raw RFC-6716 Opus frame with the 12-byte `"NA"` header for `nc.audio`.
     */
    fun encodeAudioPacket(
        audioSeq: Int,
        ptsUs: Long,
        flags: Int,
        opusBytes: ByteArray,
        formatId: Int = AUDIO_FORMAT_OPUS_48K_STEREO_20MS,
    ): ByteArray {
        val out = ByteArray(AUDIO_HEADER_SIZE + opusBytes.size)
        val u16Seq = audioSeq and 0xFFFF
        val safePts = ptsUs.coerceAtLeast(0L) and U48_MASK
        out[0] = AUDIO_MAGIC_0
        out[1] = AUDIO_MAGIC_1
        out[2] = (((PROTOCOL_VERSION and 0x0F) shl 4) or (flags and 0x0F)).toByte()
        out[3] = (formatId and 0xFF).toByte()
        out[4] = ((u16Seq ushr 8) and 0xFF).toByte()
        out[5] = (u16Seq and 0xFF).toByte()
        writeUint48BE(out, 6, safePts)
        if (opusBytes.isNotEmpty()) {
            System.arraycopy(opusBytes, 0, out, AUDIO_HEADER_SIZE, opusBytes.size)
        }
        return out
    }

    fun parseAudioPacket(bytes: ByteArray): AudioPacket? {
        if (bytes.size < AUDIO_HEADER_SIZE) return null
        if (bytes[0] != AUDIO_MAGIC_0 || bytes[1] != AUDIO_MAGIC_1) return null
        val verFlags = bytes[2].toInt() and 0xFF
        val version = (verFlags ushr 4) and 0x0F
        if (version != PROTOCOL_VERSION) return null
        val flags = verFlags and 0x0F
        val formatId = bytes[3].toInt() and 0xFF
        val audioSeq = ((bytes[4].toInt() and 0xFF) shl 8) or (bytes[5].toInt() and 0xFF)
        val ptsUs = readUint48BE(bytes, 6)
        val payload = bytes.copyOfRange(AUDIO_HEADER_SIZE, bytes.size)
        return AudioPacket(
            version = version,
            flags = flags,
            formatId = formatId,
            audioSeq = audioSeq,
            ptsUs = ptsUs,
            payload = payload,
        )
    }

    private fun writeInt32BE(buf: ByteArray, off: Int, v: Int) {
        buf[off] = ((v ushr 24) and 0xFF).toByte()
        buf[off + 1] = ((v ushr 16) and 0xFF).toByte()
        buf[off + 2] = ((v ushr 8) and 0xFF).toByte()
        buf[off + 3] = (v and 0xFF).toByte()
    }

    private fun readInt32BE(buf: ByteArray, off: Int): Int {
        return ((buf[off].toInt() and 0xFF) shl 24) or
            ((buf[off + 1].toInt() and 0xFF) shl 16) or
            ((buf[off + 2].toInt() and 0xFF) shl 8) or
            (buf[off + 3].toInt() and 0xFF)
    }

    private fun writeInt64BE(buf: ByteArray, off: Int, v: Long) {
        buf[off] = ((v ushr 56) and 0xFF).toByte()
        buf[off + 1] = ((v ushr 48) and 0xFF).toByte()
        buf[off + 2] = ((v ushr 40) and 0xFF).toByte()
        buf[off + 3] = ((v ushr 32) and 0xFF).toByte()
        buf[off + 4] = ((v ushr 24) and 0xFF).toByte()
        buf[off + 5] = ((v ushr 16) and 0xFF).toByte()
        buf[off + 6] = ((v ushr 8) and 0xFF).toByte()
        buf[off + 7] = (v and 0xFF).toByte()
    }

    private fun readInt64BE(buf: ByteArray, off: Int): Long {
        return ((buf[off].toLong() and 0xFF) shl 56) or
            ((buf[off + 1].toLong() and 0xFF) shl 48) or
            ((buf[off + 2].toLong() and 0xFF) shl 40) or
            ((buf[off + 3].toLong() and 0xFF) shl 32) or
            ((buf[off + 4].toLong() and 0xFF) shl 24) or
            ((buf[off + 5].toLong() and 0xFF) shl 16) or
            ((buf[off + 6].toLong() and 0xFF) shl 8) or
            (buf[off + 7].toLong() and 0xFF)
    }

    private fun writeUint48BE(buf: ByteArray, off: Int, v: Long) {
        buf[off] = ((v ushr 40) and 0xFF).toByte()
        buf[off + 1] = ((v ushr 32) and 0xFF).toByte()
        buf[off + 2] = ((v ushr 24) and 0xFF).toByte()
        buf[off + 3] = ((v ushr 16) and 0xFF).toByte()
        buf[off + 4] = ((v ushr 8) and 0xFF).toByte()
        buf[off + 5] = (v and 0xFF).toByte()
    }

    private fun readUint48BE(buf: ByteArray, off: Int): Long {
        return ((buf[off].toLong() and 0xFF) shl 40) or
            ((buf[off + 1].toLong() and 0xFF) shl 32) or
            ((buf[off + 2].toLong() and 0xFF) shl 24) or
            ((buf[off + 3].toLong() and 0xFF) shl 16) or
            ((buf[off + 4].toLong() and 0xFF) shl 8) or
            (buf[off + 5].toLong() and 0xFF)
    }
}
