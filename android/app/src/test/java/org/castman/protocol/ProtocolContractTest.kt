package org.castman.protocol

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test
import java.io.File

class ProtocolContractTest {

    private fun assertTrueChannelIsolation() {
        assertEquals(true, org.castman.Channel.acceptsDeclaration(org.castman.BuildConfig.CHANNEL))
        assertEquals(false, org.castman.Channel.acceptsDeclaration(org.castman.Channel.other))
        assertEquals(false, org.castman.Channel.acceptsDeclaration("unknown"))
        assertEquals(!org.castman.Channel.PREVIEW, org.castman.Channel.acceptsDeclaration(null))
        assertEquals(org.castman.Channel.PREVIEW, org.castman.Channel.accepts("https://preview.castman.org"))
        assertEquals(!org.castman.Channel.PREVIEW, org.castman.Channel.accepts("https://go.castman.org"))
    }

    private class MiniJsonParser(private val src: String) {
        private var pos = 0

        fun parse(): Any? {
            skipWs()
            val value = parseValue()
            skipWs()
            require(pos == src.length) { "Unexpected trailing char at $pos" }
            return value
        }

        private fun skipWs() {
            while (pos < src.length && src[pos].isWhitespace()) pos++
        }

        private fun parseValue(): Any? {
            skipWs()
            require(pos < src.length) { "Unexpected EOF" }
            return when (src[pos]) {
                '{' -> parseObject()
                '[' -> parseArray()
                '"' -> parseString()
                't' -> { expect("true"); true }
                'f' -> { expect("false"); false }
                'n' -> { expect("null"); null }
                '-', in '0'..'9' -> parseNumber()
                else -> error("Unexpected char '${src[pos]}' at $pos")
            }
        }

        private fun expect(lit: String) {
            require(src.startsWith(lit, pos)) { "Expected '$lit' at $pos" }
            pos += lit.length
        }

        private fun parseObject(): Map<String, Any?> {
            pos++ // '{'
            skipWs()
            val map = linkedMapOf<String, Any?>()
            if (pos < src.length && src[pos] == '}') {
                pos++
                return map
            }
            while (true) {
                skipWs()
                val key = parseString()
                skipWs()
                require(pos < src.length && src[pos] == ':') { "Expected ':' at $pos" }
                pos++
                map[key] = parseValue()
                skipWs()
                when (src.getOrNull(pos)) {
                    ',' -> pos++
                    '}' -> { pos++; return map }
                    else -> error("Expected ',' or '}' at $pos")
                }
            }
        }

        private fun parseArray(): List<Any?> {
            pos++ // '['
            skipWs()
            val list = mutableListOf<Any?>()
            if (pos < src.length && src[pos] == ']') {
                pos++
                return list
            }
            while (true) {
                list.add(parseValue())
                skipWs()
                when (src.getOrNull(pos)) {
                    ',' -> pos++
                    ']' -> { pos++; return list }
                    else -> error("Expected ',' or ']' at $pos")
                }
            }
        }

        private fun parseString(): String {
            require(src[pos] == '"') { "Expected '\"' at $pos" }
            pos++
            val sb = StringBuilder()
            while (pos < src.length) {
                val c = src[pos++]
                when (c) {
                    '"' -> return sb.toString()
                    '\\' -> {
                        require(pos < src.length) { "Unterminated escape" }
                        when (val esc = src[pos++]) {
                            '"', '\\', '/' -> sb.append(esc)
                            'b' -> sb.append('\b')
                            'f' -> sb.append('\u000C')
                            'n' -> sb.append('\n')
                            'r' -> sb.append('\r')
                            't' -> sb.append('\t')
                            'u' -> {
                                val hex = src.substring(pos, pos + 4)
                                sb.append(hex.toInt(16).toChar())
                                pos += 4
                            }
                            else -> error("Invalid escape '\\$esc'")
                        }
                    }
                    else -> sb.append(c)
                }
            }
            error("Unterminated string")
        }

        private fun parseNumber(): Number {
            val start = pos
            if (src[pos] == '-') pos++
            while (pos < src.length && src[pos] in '0'..'9') pos++
            val raw = src.substring(start, pos)
            val v = raw.toLong()
            return if (v in Int.MIN_VALUE..Int.MAX_VALUE) v.toInt() else v
        }
    }

    private fun loadContract(): Map<String, Any?> {
        var dir: File? = File(System.getProperty("user.dir") ?: ".").canonicalFile
        while (dir != null) {
            val candidate = File(dir, "shared/protocol-contract.json")
            if (candidate.isFile) {
                @Suppress("UNCHECKED_CAST")
                return MiniJsonParser(candidate.readText(Charsets.UTF_8)).parse() as Map<String, Any?>
            }
            dir = dir.parentFile
        }
        error("Could not locate shared/protocol-contract.json from ${System.getProperty("user.dir")}")
    }

    private fun hexToBytes(hex: String): ByteArray =
        ByteArray(hex.length / 2) { i -> hex.substring(i * 2, i * 2 + 2).toInt(16).toByte() }

    private fun bytesToHex(bytes: ByteArray): String =
        bytes.joinToString("") { "%02x".format(it.toInt() and 0xFF) }

    @Test
    @Suppress("UNCHECKED_CAST")
    fun androidProtocolMatchesSharedContract() {
        val contract = loadContract()

        assertEquals(listOf("stable", "preview"), contract["releaseChannels"])
        assertTrueChannelIsolation()
        assertEquals(contract["labelAt"], CastmanProtocol.LABEL_AT)
        assertEquals(contract["wakeSocketPrefix"], CastmanProtocol.WAKE_SOCKET_PREFIX)
        assertEquals((contract["wireVersion"] as Number).toInt(), CastmanProtocol.PROTOCOL_VERSION)
        assertEquals(contract["stageIds"] as List<String>, CastmanProtocol.STAGE_IDS)
        assertEquals(contract["homeScreenTarget"] as String, CastmanProtocol.HOME_SCREEN_TARGET)
        assertEquals(
            (contract["defaultVideoChunkBytes"] as Number).toInt(),
            CastmanProtocol.DEFAULT_VIDEO_CHUNK_BYTES,
        )

        val channels = contract["dataChannels"] as Map<String, Any?>
        assertEquals(channels["control"] as String, DataChannels.CONTROL)
        assertArrayEquals((channels["video"] as List<String>).toTypedArray(), DataChannels.VIDEO)
        assertEquals(channels["audio"] as String, DataChannels.AUDIO)

        assertEquals(listOf((contract["wireVersion"] as Number).toInt()), WireNegotiation.versions)
        assertEquals(contract["capabilities"] as List<String>, WireNegotiation.capabilities)

        val contractCmds = contract["commands"] as Map<String, String>
        val androidCmds = mapOf(
            "INPUT_POINTER" to NcCmd.INPUT_POINTER,
            "INPUT_KEY" to NcCmd.INPUT_KEY,
            "INPUT_TEXT" to NcCmd.INPUT_TEXT,
            "APPS_LIST_REQ" to NcCmd.APPS_LIST_REQ,
            "APPS_LIST_RES" to NcCmd.APPS_LIST_RES,
            "APPS_ICON_REQ" to NcCmd.APPS_ICON_REQ,
            "APPS_ICON_RES" to NcCmd.APPS_ICON_RES,
            "SLOT_VISIBILITY" to NcCmd.SLOT_VISIBILITY,
            "LAN_SIGNAL" to NcCmd.LAN_SIGNAL,
            "SURFACE_OPEN" to NcCmd.SURFACE_OPEN,
            "SURFACE_CLOSE" to NcCmd.SURFACE_CLOSE,
            "SURFACE_RELAUNCH" to NcCmd.SURFACE_RELAUNCH,
            "SURFACE_UI_FALLBACK" to NcCmd.SURFACE_UI_FALLBACK,
            "SURFACE_LAYOUT" to NcCmd.SURFACE_LAYOUT,
            "SURFACE_FULLSCREEN" to NcCmd.SURFACE_FULLSCREEN,
            "SURFACE_ORIENTATION" to NcCmd.SURFACE_ORIENTATION,
            "SURFACE_ORIENTATION_CHANGED" to NcCmd.SURFACE_ORIENTATION_CHANGED,
            "NOTIFICATION_POST" to NcCmd.NOTIFICATION_POST,
            "NOTIFICATION_REMOVE" to NcCmd.NOTIFICATION_REMOVE,
            "NOTIFICATION_DISMISS" to NcCmd.NOTIFICATION_DISMISS,
            "NOTIFICATION_LIST_REQ" to NcCmd.NOTIFICATION_LIST_REQ,
            "NOTIFICATION_LIST_RES" to NcCmd.NOTIFICATION_LIST_RES,
            "DEVICE_SCREEN_POWER" to NcCmd.DEVICE_SCREEN_POWER,
            "DEVICE_SCREEN_POWER_ACK" to NcCmd.DEVICE_SCREEN_POWER_ACK,
            "STREAM_QUALITY" to NcCmd.STREAM_QUALITY,
            "STREAM_TELEMETRY" to NcCmd.STREAM_TELEMETRY,
            "AUDIO_OUTPUT" to NcCmd.AUDIO_OUTPUT,
            "SESSION_TERMINATE" to NcCmd.SESSION_TERMINATE,
        )
        assertEquals(contractCmds, androidCmds)

        val frames = contract["frames"] as Map<String, Any?>
        val nv = frames["nv"] as Map<String, Any?>
        val nvPayload = hexToBytes(nv["payloadHex"] as String)
        val nvChunks = CastmanProtocol.encodeVideoChunks(
            slotIndex = (nv["slotIndex"] as Number).toInt(),
            frameSeq = (nv["frameSeq"] as Number).toInt(),
            ptsUs = (nv["ptsUs"] as Number).toLong(),
            flags = (nv["flags"] as Number).toInt(),
            h264 = nvPayload,
        )
        assertEquals(1, nvChunks.size)
        assertEquals(nv["expectedHex"] as String, bytesToHex(nvChunks[0]))
        val parsedNv = CastmanProtocol.parseVideoChunk(nvChunks[0])
        assertNotNull(parsedNv)
        assertEquals((contract["wireVersion"] as Number).toInt(), parsedNv!!.version)
        assertEquals((nv["slotIndex"] as Number).toInt(), parsedNv.slotIndex)
        assertEquals((nv["frameSeq"] as Number).toInt(), parsedNv.frameSeq)
        assertEquals((nv["ptsUs"] as Number).toLong(), parsedNv.ptsUs)
        assertEquals((nv["flags"] as Number).toInt(), parsedNv.flags)
        assertArrayEquals(nvPayload, parsedNv.payload)

        val na = frames["na"] as Map<String, Any?>
        val naPayload = hexToBytes(na["payloadHex"] as String)
        val naPacket = CastmanProtocol.encodeAudioPacket(
            audioSeq = (na["audioSeq"] as Number).toInt(),
            ptsUs = (na["ptsUs"] as Number).toLong(),
            flags = (na["flags"] as Number).toInt(),
            opusBytes = naPayload,
        )
        assertEquals(na["expectedHex"] as String, bytesToHex(naPacket))
        val parsedNa = CastmanProtocol.parseAudioPacket(naPacket)
        assertNotNull(parsedNa)
        assertEquals((contract["wireVersion"] as Number).toInt(), parsedNa!!.version)
        assertEquals((na["audioSeq"] as Number).toInt(), parsedNa.audioSeq)
        assertEquals((na["ptsUs"] as Number).toLong(), parsedNa.ptsUs)
        assertEquals((na["flags"] as Number).toInt(), parsedNa.flags)
        assertArrayEquals(naPayload, parsedNa.payload)

        val neg = contract["negotiation"] as Map<String, Any?>
        val cases = neg["highestCommonCases"] as List<Map<String, Any?>>
        for (c in cases) {
            val local = (c["local"] as List<Number>).map { it.toInt() }
            val remote = (c["remote"] as List<Number>).map { it.toInt() }
            val expected = (c["expected"] as Number?)?.toInt()
            assertEquals(expected, WireNegotiation.highestCommon(local, remote))
        }
    }
}
