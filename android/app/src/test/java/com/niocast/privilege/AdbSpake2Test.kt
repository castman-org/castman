package com.niocast.privilege

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.KeyPairGenerator
import java.security.SecureRandom

class AdbSpake2Test {

    @Test
    fun `BoringSSL M and N encodings match specification`() {
        val mHex = "5ada7e4bf6ddd9adb6626d32131c6b5c51a1e347a3478f53cfcf441b88eed12e"
        val nHex = "10e3df0ae37d8e7a99b5fe74b44672103dbddcbd06af680d71329a11693bc778"

        val mPoint = AdbSpake2Context.decodePoint(hexToBytes(mHex))
        val nPoint = AdbSpake2Context.decodePoint(hexToBytes(nHex))
        assertNotNull(mPoint)
        assertNotNull(nPoint)
        assertEquals(mHex, bytesToHex(AdbSpake2Context.encodePoint(mPoint!!)))
        assertEquals(nHex, bytesToHex(AdbSpake2Context.encodePoint(nPoint!!)))
    }

    @Test
    fun `client and server derive identical AES-128-GCM session key with matching password`() {
        val password = ("123456" + "A".repeat(64)).toByteArray()
        val client = AdbSpake2Context(isClient = true, password = password, random = SecureRandom())
        val server = AdbSpake2Context(isClient = false, password = password, random = SecureRandom())

        assertEquals(32, client.ourMsg.size)
        assertEquals(32, server.ourMsg.size)

        assertTrue(client.initCipher(server.ourMsg))
        assertTrue(server.initCipher(client.ourMsg))

        val payload = "hello-niocast-peer-info".toByteArray()
        val ct1 = client.encrypt(payload)
        assertNotNull(ct1)
        val pt1 = server.decrypt(ct1!!)
        assertArrayEquals(payload, pt1)

        val reply = "adbd-peer-guid-reply".toByteArray()
        val ct2 = server.encrypt(reply)
        assertNotNull(ct2)
        val pt2 = client.decrypt(ct2!!)
        assertArrayEquals(reply, pt2)
    }

    @Test
    fun `mismatched pairing code fails AES-GCM decryption cleanly`() {
        val client = AdbSpake2Context(isClient = true, password = "123456secret".toByteArray())
        val server = AdbSpake2Context(isClient = false, password = "654321secret".toByteArray())

        assertTrue(client.initCipher(server.ourMsg))
        assertTrue(server.initCipher(client.ourMsg))

        val ct = client.encrypt("peer-info".toByteArray())!!
        assertNull(server.decrypt(ct))
    }

    @Test
    fun `self-signed X509 certificate verifies against RSA-2048 public key`() {
        val gen = KeyPairGenerator.getInstance("RSA").apply { initialize(2048) }
        val kp = gen.generateKeyPair()
        val cert = AdbX509Cert.generateSelfSigned(kp, "NIO Cast")
        cert.verify(kp.public)
        assertTrue(cert.subjectX500Principal.name.contains("CN=NIO Cast"))
    }

    private fun hexToBytes(hex: String): ByteArray {
        return ByteArray(hex.length / 2) { i ->
            hex.substring(i * 2, i * 2 + 2).toInt(16).toByte()
        }
    }

    private fun bytesToHex(bytes: ByteArray): String =
        bytes.joinToString("") { "%02x".format(it) }
}
