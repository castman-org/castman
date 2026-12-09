package com.niocast.protocol

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test

class PacketProtocolTest {

    @Test
    fun encodeAndStreamParseRoundTrip() {
        val payload = byteArrayOf(0, 0, 0, 1, 0x65, 0x11, 0x22, 0x33)
        val encoded = PacketProtocol.encodeInnerPacket(PacketType.VIDEO_0, payload)
        val parser = PacketProtocol.StreamParser()
        val parsed = parser.push(encoded)
        assertEquals(1, parsed.size)
        assertEquals(PacketType.VIDEO_0, parsed[0].type)
        assertArrayEquals(payload, parsed[0].data)
    }

    @Test
    fun fragmentFrameProducesExpectedHeaderAndChunkCount() {
        val payload = ByteArray(30_000) { (it and 0xFF).toByte() }
        val inner = PacketProtocol.encodeInnerPacket(PacketType.VIDEO_1, payload)
        val frags = PacketProtocol.fragmentFrame(inner, frameId = 42, ptsUs = 123_456_789L, maxPayloadSize = 14_000)
        assertEquals(3, frags.size)
        assertEquals(PacketProtocol.FRAG_MAGIC, frags[0][0])
        assertEquals(0, frags[0][1].toInt())
        assertEquals(42, frags[0][2].toInt())
        assertEquals(3, frags[0][3].toInt())
        assertEquals(0, frags[0][4].toInt())
        assertEquals(2, frags[2][4].toInt())
    }
}
