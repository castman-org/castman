package org.castman.protocol

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.IOException

class CastmanProtocolTest {

    @Test
    fun loopbackNcFrameRoundTripsBackToBackAndDetectsEof() {
        val videoPayload = byteArrayOf(0, 0, 0, 1, 0x65, 0x11, 0x22, 0x33)
        val audioPayload = byteArrayOf(0x48, 0x55, 0x66, 0x77, 0x12)
        val pts1 = 0x0000_0123_4567_89ABL
        val pts2 = 0x0000_0F00_0000_0001L

        val out = ByteArrayOutputStream()
        out.write(
            CastmanProtocol.encodeLoopbackFrame(
                streamType = LoopbackStreamType.VIDEO_1,
                payload = videoPayload,
                flags = LoopbackFlags.KEYFRAME or LoopbackFlags.CODEC_CONFIG,
                slotId = 1,
                seq = 0xFFFF,
                ptsUs = pts1,
            ),
        )
        out.write(
            CastmanProtocol.encodeLoopbackFrame(
                streamType = LoopbackStreamType.AUDIO_OPUS,
                payload = audioPayload,
                flags = LoopbackFlags.SILENCE_RESUME,
                slotId = 0,
                seq = 42,
                ptsUs = pts2,
            ),
        )

        val raw = out.toByteArray()
        // Verify exact 20-byte header bytes for first frame
        assertEquals(0x4E.toByte(), raw[0])
        assertEquals(0x43.toByte(), raw[1])
        assertEquals(1.toByte(), raw[2])
        assertEquals(LoopbackStreamType.VIDEO_1.toByte(), raw[3])
        assertEquals((LoopbackFlags.KEYFRAME or LoopbackFlags.CODEC_CONFIG).toByte(), raw[4])
        assertEquals(1.toByte(), raw[5])
        assertEquals(0xFF.toByte(), raw[6])
        assertEquals(0xFF.toByte(), raw[7])

        val input = DataInputStream(ByteArrayInputStream(raw))
        val headerBuf = ByteArray(CastmanProtocol.LOOPBACK_HEADER_SIZE)

        val f1 = CastmanProtocol.readLoopbackFrame(input, headerBuf)
        assertNotNull(f1)
        assertEquals(LoopbackStreamType.VIDEO_1, f1!!.header.streamType)
        assertEquals(LoopbackFlags.KEYFRAME or LoopbackFlags.CODEC_CONFIG, f1.header.flags)
        assertEquals(1, f1.header.slotId)
        assertEquals(0xFFFF, f1.header.seq)
        assertEquals(pts1, f1.header.ptsUs)
        assertArrayEquals(videoPayload, f1.payload)

        val f2 = CastmanProtocol.readLoopbackFrame(input, headerBuf)
        assertNotNull(f2)
        assertEquals(LoopbackStreamType.AUDIO_OPUS, f2!!.header.streamType)
        assertEquals(LoopbackFlags.SILENCE_RESUME, f2.header.flags)
        assertEquals(0, f2.header.slotId)
        assertEquals(42, f2.header.seq)
        assertEquals(pts2, f2.header.ptsUs)
        assertArrayEquals(audioPayload, f2.payload)

        assertNull(CastmanProtocol.readLoopbackFrame(input, headerBuf))
    }

    @Test(expected = IOException::class)
    fun loopbackReaderRejectsInvalidMagic() {
        val bad = ByteArray(20)
        bad[0] = 0x00
        bad[1] = 0x00
        CastmanProtocol.readLoopbackFrame(DataInputStream(ByteArrayInputStream(bad)))
    }

    @Test
    fun videoChunkNvHeaderMatchesFrozenSpecAndSupportsOver255Chunks() {
        assertEquals(4_096, CastmanProtocol.DEFAULT_VIDEO_CHUNK_BYTES)

        val payload = ByteArray(30_000) { (it and 0xFF).toByte() }
        // 30_000 / 100 = 300 chunks (> 255 ceiling!)
        val largePts = 0x0000_1234_5678_9ABCL
        val chunks = CastmanProtocol.encodeVideoChunks(
            slotIndex = 2,
            frameSeq = 0xCAFE,
            ptsUs = largePts,
            flags = VideoFlags.KEYFRAME or VideoFlags.CODEC_CONFIG,
            h264 = payload,
            maxChunkBytes = 100,
        )

        assertEquals(300, chunks.size)

        val first = chunks[0]
        assertEquals(116, first.size) // 16 B header + 100 B payload
        assertEquals(0x4E.toByte(), first[0])
        assertEquals(0x56.toByte(), first[1])
        assertEquals(((1 shl 4) or 0x03).toByte(), first[2])
        assertEquals(2.toByte(), first[3])
        assertEquals(0xCA.toByte(), first[4])
        assertEquals(0xFE.toByte(), first[5])
        assertEquals(0x00.toByte(), first[6])
        assertEquals(0x00.toByte(), first[7])
        assertEquals(0x01.toByte(), first[8]) // 300 = 0x012C
        assertEquals(0x2C.toByte(), first[9])
        assertEquals(0x12.toByte(), first[10])
        assertEquals(0x34.toByte(), first[11])
        assertEquals(0x56.toByte(), first[12])
        assertEquals(0x78.toByte(), first[13])
        assertEquals(0x9A.toByte(), first[14])
        assertEquals(0xBC.toByte(), first[15])

        val parsedLast = CastmanProtocol.parseVideoChunk(chunks[299])
        assertNotNull(parsedLast)
        assertEquals(1, parsedLast!!.version)
        assertEquals(VideoFlags.KEYFRAME or VideoFlags.CODEC_CONFIG, parsedLast.flags)
        assertEquals(2, parsedLast.slotIndex)
        assertEquals(0xCAFE, parsedLast.frameSeq)
        assertEquals(299, parsedLast.chunkIdx)
        assertEquals(300, parsedLast.chunkCount)
        assertEquals(largePts, parsedLast.ptsUs)
        assertEquals(100, parsedLast.payload.size)

        // Reassemble all 300 chunks and verify byte-exact equality
        val merged = ByteArray(payload.size)
        var offset = 0
        for (c in chunks) {
            val parsed = CastmanProtocol.parseVideoChunk(c)!!
            System.arraycopy(parsed.payload, 0, merged, offset, parsed.payload.size)
            offset += parsed.payload.size
        }
        assertArrayEquals(payload, merged)
    }

    @Test
    fun audioPacketNaHeaderMatchesFrozenSpecAndMapsLoopbackSilenceFlag() {
        val opus = byteArrayOf(0xFC.toByte(), 0x11, 0x22, 0x33, 0x44)
        val ptsUs = 0x0000_00AA_BBCC_DDEEL
        val audioFlags = CastmanProtocol.loopbackToAudioFlags(LoopbackFlags.SILENCE_RESUME)
        assertEquals(AudioFlags.SILENCE_RESUME, audioFlags)
        assertEquals(AudioFlags.NONE, CastmanProtocol.loopbackToAudioFlags(LoopbackFlags.NONE))

        val encoded = CastmanProtocol.encodeAudioPacket(
            audioSeq = 0x1234,
            ptsUs = ptsUs,
            flags = audioFlags,
            opusBytes = opus,
        )
        assertEquals(12 + opus.size, encoded.size)
        assertEquals(0x4E.toByte(), encoded[0])
        assertEquals(0x41.toByte(), encoded[1])
        assertEquals(((1 shl 4) or AudioFlags.SILENCE_RESUME).toByte(), encoded[2])
        assertEquals(0x01.toByte(), encoded[3])
        assertEquals(0x12.toByte(), encoded[4])
        assertEquals(0x34.toByte(), encoded[5])
        assertEquals(0x00.toByte(), encoded[6])
        assertEquals(0xAA.toByte(), encoded[7])
        assertEquals(0xBB.toByte(), encoded[8])
        assertEquals(0xCC.toByte(), encoded[9])
        assertEquals(0xDD.toByte(), encoded[10])
        assertEquals(0xEE.toByte(), encoded[11])

        val parsed = CastmanProtocol.parseAudioPacket(encoded)
        assertNotNull(parsed)
        assertEquals(1, parsed!!.version)
        assertEquals(AudioFlags.SILENCE_RESUME, parsed.flags)
        assertEquals(CastmanProtocol.AUDIO_FORMAT_OPUS_48K_STEREO_20MS, parsed.formatId)
        assertEquals(0x1234, parsed.audioSeq)
        assertEquals(ptsUs, parsed.ptsUs)
        assertArrayEquals(opus, parsed.payload)
    }

    @Test
    fun stageIdsChannelsAndCommandsMatchContract() {
        assertEquals(listOf("stage-0", "stage-1", "stage-2"), CastmanProtocol.STAGE_IDS)
        assertEquals("@castman/home", CastmanProtocol.HOME_SCREEN_TARGET)
        assertEquals("nc.control", DataChannels.CONTROL)
        assertArrayEquals(arrayOf("nc.video.0", "nc.video.1", "nc.video.2"), DataChannels.VIDEO)
        assertEquals("nc.audio", DataChannels.AUDIO)
        assertEquals(0, CastmanProtocol.stageIdToSlotIndex("stage-0"))
        assertEquals(1, CastmanProtocol.stageIdToSlotIndex("stage-1"))
        assertEquals(2, CastmanProtocol.stageIdToSlotIndex("stage-2"))
        assertEquals("stage-2", CastmanProtocol.slotIndexToStageId(2))
        assertTrue(NcCmd.STREAM_TELEMETRY == "stream.telemetry")
        assertTrue(NcCmd.DEVICE_SCREEN_POWER_ACK == "device.screenPowerAck")
        assertEquals("surface.orientationChanged", NcCmd.SURFACE_ORIENTATION_CHANGED)
        assertEquals("notification.post", NcCmd.NOTIFICATION_POST)
        assertEquals("notification.remove", NcCmd.NOTIFICATION_REMOVE)
        assertEquals("notification.dismiss", NcCmd.NOTIFICATION_DISMISS)
        assertEquals("notification.list.req", NcCmd.NOTIFICATION_LIST_REQ)
        assertEquals("notification.list.res", NcCmd.NOTIFICATION_LIST_RES)
    }
}
