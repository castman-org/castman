package org.castman.dlna

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress

class DlnaMediaTest {
    @Test
    fun `transport controls declare their own argument types`() {
        val xml = DlnaRendererServer.scpdXml("/AVTransport.xml")
        for ((argument, variable) in mapOf(
            "CurrentURI" to "AVTransportURI",
            "Speed" to "TransportPlaySpeed",
            "Unit" to "A_ARG_TYPE_SeekMode",
            "Target" to "A_ARG_TYPE_SeekTarget",
        )) {
            assertTrue(xml.contains("<name>$argument</name><direction>in</direction>" +
                "<relatedStateVariable>$variable</relatedStateVariable>"))
        }
    }

    @Test
    fun `polling responses declare SOAP encoding and service namespace`() {
        for (action in listOf("GetTransportInfo", "GetPositionInfo")) {
            val body = DlnaRendererServer.soapResponse("AVTransport", action, "")
            assertTrue(body.contains("s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\""))
            assertTrue(body.contains("<u:${action}Response xmlns:u=\"urn:schemas-upnp-org:service:AVTransport:1\">"))
        }
    }

    @Test
    fun `master playlist prefers AVC variant over higher-bitrate HEVC`() {
        val master = """
            #EXTM3U
            #EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="hvc1.1.6.L120,mp4a.40.2"
            1080p_hevc/index.m3u8
            #EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2"
            720p_avc/index.m3u8
            #EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=854x480,CODECS="avc1.4d401f,mp4a.40.2"
            480p_avc/index.m3u8
        """.trimIndent()

        val variants = HlsPlaylist.parseMasterPlaylist(master, "https://cdn.example.com/live/master.m3u8?token=abc")
        assertEquals(3, variants.size)
        val picked = HlsPlaylist.pickBestVariant(variants)
        assertNotNull(picked)
        assertEquals("https://cdn.example.com/live/720p_avc/index.m3u8", picked!!.url)
    }

    @Test
    fun `media playlist parses segments, byteranges, map, and encryption`() {
        val vod = """
            #EXTM3U
            #EXT-X-TARGETDURATION:4
            #EXT-X-MAP:URI="init.mp4",BYTERANGE="720@0"
            #EXTINF:3.5,
            #EXT-X-BYTERANGE:1024@720
            seg.m4s
            #EXTINF:4.0,
            #EXT-X-BYTERANGE:2048
            seg.m4s
            #EXT-X-ENDLIST
        """.trimIndent()

        val parsed = HlsPlaylist.parseMediaPlaylist(vod, "https://cdn.example.com/v1/stream.m3u8")
        assertFalse(parsed.isLive)
        assertFalse(parsed.encrypted)
        assertEquals("https://cdn.example.com/v1/init.mp4", parsed.initUrl)
        assertEquals(0L, parsed.initByteOffset)
        assertEquals(720L, parsed.initByteLength)
        assertEquals(2, parsed.segments.size)
        assertEquals(720L, parsed.segments[0].byteOffset)
        assertEquals(1024L, parsed.segments[0].byteLength)
        assertEquals(1744L, parsed.segments[1].byteOffset)
        assertEquals(2048L, parsed.segments[1].byteLength)
        assertEquals(7.5, parsed.totalDuration, 0.001)

        val drm = """
            #EXTM3U
            #EXT-X-KEY:METHOD=AES-128,URI="https://cdn.example.com/key"
            #EXTINF:5.0,
            0.ts
            #EXT-X-ENDLIST
        """.trimIndent()
        assertTrue(HlsPlaylist.parseMediaPlaylist(drm, "https://cdn.example.com/drm.m3u8").encrypted)
    }

    @Test
    fun `SSRF guard blocks private, link-local, CGNAT, and multicast addresses`() {
        val phone = InetAddress.getByName("10.205.128.197")
        assertTrue(isAllowedMediaAddress(InetAddress.getByName("1.1.1.1"), phone))
        assertTrue(isAllowedMediaAddress(InetAddress.getByName("198.18.0.200"), phone))
        assertTrue(isAllowedMediaAddress(phone, phone))
        for (host in listOf("127.0.0.1", "::1", "169.254.1.1", "fe80::1")) {
            val address = InetAddress.getByName(host)
            assertFalse(isAllowedMediaAddress(address, phone))
            assertFalse(isAllowedMediaAddress(address, address))
        }

        assertFalse(isAllowedMediaAddress(InetAddress.getByName("127.0.0.1"), null))
        assertFalse(isAllowedMediaAddress(InetAddress.getByName("192.168.1.1"), phone))
        assertFalse(isAllowedMediaAddress(InetAddress.getByName("10.0.0.5"), phone))
        assertFalse(isAllowedMediaAddress(InetAddress.getByName("172.16.0.10"), phone))
        assertFalse(isAllowedMediaAddress(InetAddress.getByName("169.254.169.254"), phone))
        assertFalse(isAllowedMediaAddress(InetAddress.getByName("100.64.0.1"), phone))
        assertFalse(isAllowedMediaAddress(InetAddress.getByName("239.255.255.250"), phone))
    }

    @Test
    fun `DlnaRendererServer extracts DIDL title and serves SCPD XMLs`() {
        val encodedMeta = "&lt;DIDL-Lite xmlns:dc=&quot;http://purl.org/dc/elements/1.1/&quot;&gt;" +
            "&lt;item&gt;&lt;dc:title&gt;测试 &amp;amp; 电影\u0007&lt;/dc:title&gt;&lt;/item&gt;&lt;/DIDL-Lite&gt;"
        assertEquals("测试 & 电影", DlnaRendererServer.extractDidlTitle(encodedMeta))

        assertTrue(DlnaRendererServer.scpdXml("/AVTransport.xml").contains("SetAVTransportURI"))
        assertTrue(DlnaRendererServer.scpdXml("/ConnectionManager.xml").contains("GetProtocolInfo"))
        assertTrue(DlnaRendererServer.scpdXml("/RenderingControl.xml").contains("SetVolume"))
    }

    @Test
    fun `parseContentRange accepts standard and unprefixed headers`() {
        assertEquals(Triple(0L, 4095L, 43658034L), parseContentRange("bytes 0-4095/43658034"))
        assertEquals(Triple(0L, 4095L, 406329L), parseContentRange("0-4095/406329"))
        assertEquals(Triple(512L, 1023L, 2048L), parseContentRange("BYTES 512-1023/2048"))
        assertEquals(null, parseContentRange("bytes */1000"))
        assertEquals(null, parseContentRange("bytes 10-5/100"))
        assertEquals(null, parseContentRange("bytes 0-100/100"))
    }

    @Test
    fun `large HLS manifest encodes as bounded chunks without org_json`() {
        val segments = (0 until 3000).map { i ->
            HlsSegment(index = i, url = "https://cdn.example.com/$i.ts", duration = 2.5, startTime = i * 2.5)
        }
        val playlist = HlsMediaPlaylist(
            initUrl = null,
            initByteOffset = null,
            initByteLength = null,
            segments = segments,
            totalDuration = 7500.0,
            isLive = false,
            encrypted = false,
        )
        val json = buildHlsManifestJson("DLNA", "电影测试", playlist)
        val frames = encodeHlsManifestFrames(json)
        assertTrue(frames.size > 2)
        assertTrue(frames.dropLast(1).all { it.startsWith("hls-part ") })
        assertEquals("hls-end ${json.length}", frames.last())
        assertTrue(frames.all { it.toByteArray(Charsets.UTF_8).size <= 16384 })
        val rebuilt = frames.dropLast(1).joinToString("") { it.removePrefix("hls-part ") }
        assertEquals(json, rebuilt)
    }
}
