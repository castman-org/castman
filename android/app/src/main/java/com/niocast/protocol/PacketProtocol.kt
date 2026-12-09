package com.niocast.protocol

import java.nio.ByteBuffer
import java.nio.ByteOrder

object PacketType {
    const val VIDEO_0: Int = 0
    const val VIDEO_1: Int = 1
    const val VIDEO_2: Int = 2
    const val AUDIO_OPUS: Int = 10
    const val CONTROL: Int = 20
    const val AUDIO_PCM: Int = 30 // Internal daemon -> app Unix socket only
}

object CtrlCmd {
    const val EVENT_DATA = "event_data"
    const val REQUEST_ALL_APPS = "cmd_request_allapp"
    const val RESPONSE_ALL_APPS = "cmd_response_allapp"
    const val GET_APP_ICON = "cmd_get_appicon"
    const val RESPONSE_APP_ICON = "cmd_response_appicon"
    const val OPEN_APP = "scrcpy_open_app"
    const val CLOSE_APP = "scrcpy_close_app"
    const val RESTART_APP = "scrcpy_restart_app"
    const val DOUBLE_APP = "scrcpy_double_app"
    const val KEY_CODE = "scrcpy_key_code"
    const val INJECT_TEXT = "scrcpy_inject_text"
    const val SCREEN_SWITCH = "scrcpy_screen_switch"
    const val DISPLAY_CHANGE = "scrcpy_display_change"
    const val DISPLAY_FULL = "cmd_display_full"
    const val AV_BACKPRESSURE_STATS = "av_backpressure_stats"
    const val BITRATE_CONTROL = "bitrate_control"
    const val AUDIO_ROUTE = "audio_route"
    const val STOP_CASTING = "stop_casting"
}

/**
 * Exact binary framing + 0xFB fragmentation mirror of `shared/src/framing.ts`.
 */
object PacketProtocol {
    const val MAGIC_0: Byte = 0xAA.toByte()
    const val MAGIC_1: Byte = 0x55.toByte()
    const val HEADER_SIZE = 10
    const val VERSION = 1

    const val FRAG_MAGIC: Byte = 0xFB.toByte()
    const val FRAG_HEADER_SIZE = 11
    const val DEFAULT_MAX_FRAG_PAYLOAD = 14_000

    data class InnerPacket(val version: Int, val type: Int, val data: ByteArray)

    fun computeChecksum(version: Int, type: Int, length: Int, data: ByteArray): Int {
        var sum = version + type +
            ((length ushr 24) and 0xFF) +
            ((length ushr 16) and 0xFF) +
            ((length ushr 8) and 0xFF) +
            (length and 0xFF)
        for (b in data) {
            sum += (b.toInt() and 0xFF)
        }
        return sum and 0xFFFF
    }

    fun encodeInnerPacket(type: Int, data: ByteArray, version: Int = VERSION): ByteArray {
        val out = ByteArray(HEADER_SIZE + data.size)
        val checksum = computeChecksum(version, type, data.size, data)
        val bb = ByteBuffer.wrap(out).order(ByteOrder.BIG_ENDIAN)
        bb.put(MAGIC_0)
        bb.put(MAGIC_1)
        bb.putShort(checksum.toShort())
        bb.put(version.toByte())
        bb.put(type.toByte())
        bb.putInt(data.size)
        bb.put(data)
        return out
    }

    fun fragmentFrame(
        innerPacket: ByteArray,
        frameId: Int,
        ptsUs: Long,
        maxPayloadSize: Int = DEFAULT_MAX_FRAG_PAYLOAD,
    ): List<ByteArray> {
        val safePts = ptsUs.coerceAtLeast(0L)
        val total = maxOf(1, (innerPacket.size + maxPayloadSize - 1) / maxPayloadSize)
        require(total <= 255) { "Frame too large to fragment: $total chunks" }
        val id = frameId and 0xFFFF
        val result = ArrayList<ByteArray>(total)

        for (idx in 0 until total) {
            val start = idx * maxPayloadSize
            val end = minOf(innerPacket.size, start + maxPayloadSize)
            val sliceLen = end - start
            val out = ByteArray(FRAG_HEADER_SIZE + sliceLen)
            out[0] = FRAG_MAGIC
            out[1] = ((id ushr 8) and 0xFF).toByte()
            out[2] = (id and 0xFF).toByte()
            out[3] = total.toByte()
            out[4] = idx.toByte()
            // 48-bit big-endian ptsUs
            out[5] = ((safePts ushr 40) and 0xFF).toByte()
            out[6] = ((safePts ushr 32) and 0xFF).toByte()
            out[7] = ((safePts ushr 24) and 0xFF).toByte()
            out[8] = ((safePts ushr 16) and 0xFF).toByte()
            out[9] = ((safePts ushr 8) and 0xFF).toByte()
            out[10] = (safePts and 0xFF).toByte()
            System.arraycopy(innerPacket, start, out, FRAG_HEADER_SIZE, sliceLen)
            result.add(out)
        }
        return result
    }

    class StreamParser {
        private var buffer = ByteArray(0)

        fun push(chunk: ByteArray): List<InnerPacket> {
            if (chunk.isEmpty()) return emptyList()
            val merged = ByteArray(buffer.size + chunk.size)
            System.arraycopy(buffer, 0, merged, 0, buffer.size)
            System.arraycopy(chunk, 0, merged, buffer.size, chunk.size)
            buffer = merged

            val packets = mutableListOf<InnerPacket>()
            while (buffer.size >= HEADER_SIZE) {
                val idx = findMagic(buffer)
                if (idx == -1) {
                    buffer = ByteArray(0)
                    break
                }
                if (buffer.size < idx + HEADER_SIZE) {
                    if (idx > 0) buffer = buffer.copyOfRange(idx, buffer.size)
                    break
                }
                val bb = ByteBuffer.wrap(buffer, idx, HEADER_SIZE).order(ByteOrder.BIG_ENDIAN)
                bb.position(idx + 2)
                val checksum = bb.short.toInt() and 0xFFFF
                val version = buffer[idx + 4].toInt() and 0xFF
                val type = buffer[idx + 5].toInt() and 0xFF
                val length = ByteBuffer.wrap(buffer, idx + 6, 4).order(ByteOrder.BIG_ENDIAN).int
                val end = idx + HEADER_SIZE + length
                if (length < 0 || buffer.size < end) {
                    if (idx > 0) buffer = buffer.copyOfRange(idx, buffer.size)
                    break
                }
                val payload = buffer.copyOfRange(idx + HEADER_SIZE, end)
                if (computeChecksum(version, type, length, payload) != checksum) {
                    buffer = buffer.copyOfRange(idx + 2, buffer.size)
                    continue
                }
                packets.add(InnerPacket(version, type, payload))
                buffer = buffer.copyOfRange(end, buffer.size)
            }
            return packets
        }

        private fun findMagic(buf: ByteArray): Int {
            for (i in 0 until buf.size - 1) {
                if (buf[i] == MAGIC_0 && buf[i + 1] == MAGIC_1) return i
            }
            return -1
        }
    }
}
