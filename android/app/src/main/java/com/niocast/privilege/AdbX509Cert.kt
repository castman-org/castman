package com.niocast.privilege

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.math.BigInteger
import java.security.KeyPair
import java.security.Signature
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * Pure-Kotlin self-signed X.509v3 certificate builder (SHA256withRSA) with zero BouncyCastle
 * dependency. Used for Android 11+ Wireless Debugging TLSv1.3 pairing & mutual-TLS connect.
 */
object AdbX509Cert {

    // OIDs in DER value form
    private val OID_SHA256_WITH_RSA = byteArrayOf(
        0x2A, 0x86.toByte(), 0x48, 0x86.toByte(), 0xF7.toByte(), 0x0D, 0x01, 0x01, 0x0B,
    )
    private val OID_COMMON_NAME = byteArrayOf(0x55, 0x04, 0x03)

    fun generateSelfSigned(keyPair: KeyPair, commonName: String = "NIO Cast"): X509Certificate {
        val now = System.currentTimeMillis()
        val notBefore = Date(now - 24L * 3600L * 1000L)
        val notAfter = Date(now + 10L * 365L * 24L * 3600L * 1000L)

        val version = derExplicit(0, derInteger(BigInteger.valueOf(2))) // v3
        val serial = derInteger(BigInteger.valueOf(now and 0x7FFFFFFFFFFFFFFFL))
        val sigAlg = derSequence(derOid(OID_SHA256_WITH_RSA), derNull())
        val name = derName(commonName)
        val validity = derSequence(derUtcTime(notBefore), derUtcTime(notAfter))
        val spki = keyPair.public.encoded // Already DER SubjectPublicKeyInfo

        val tbsCertificate = derSequence(
            version,
            serial,
            sigAlg,
            name, // issuer
            validity,
            name, // subject
            spki,
        )

        val signer = Signature.getInstance("SHA256withRSA")
        signer.initSign(keyPair.private)
        signer.update(tbsCertificate)
        val sigBytes = signer.sign()

        val certDer = derSequence(
            tbsCertificate,
            sigAlg,
            derBitString(sigBytes),
        )

        val cf = CertificateFactory.getInstance("X.509")
        return cf.generateCertificate(ByteArrayInputStream(certDer)) as X509Certificate
    }

    private fun derName(cn: String): ByteArray {
        val atv = derSequence(derOid(OID_COMMON_NAME), derUtf8String(cn))
        val rdn = derTag(0x31, atv)
        return derSequence(rdn)
    }

    private fun derSequence(vararg parts: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        for (p in parts) out.write(p)
        return derTag(0x30, out.toByteArray())
    }

    private fun derExplicit(tagNum: Int, content: ByteArray): ByteArray =
        derTag(0xA0 or tagNum, content)

    private fun derInteger(v: BigInteger): ByteArray = derTag(0x02, v.toByteArray())

    private fun derOid(oidBytes: ByteArray): ByteArray = derTag(0x06, oidBytes)

    private fun derNull(): ByteArray = byteArrayOf(0x05, 0x00)

    private fun derUtf8String(s: String): ByteArray = derTag(0x0C, s.toByteArray(Charsets.UTF_8))

    private fun derBitString(bytes: ByteArray): ByteArray {
        val content = ByteArray(1 + bytes.size)
        content[0] = 0x00 // 0 unused bits
        System.arraycopy(bytes, 0, content, 1, bytes.size)
        return derTag(0x03, content)
    }

    private fun derUtcTime(date: Date): ByteArray {
        val fmt = SimpleDateFormat("yyMMddHHmmss'Z'", Locale.US).apply {
            timeZone = TimeZone.getTimeZone("UTC")
        }
        return derTag(0x17, fmt.format(date).toByteArray(Charsets.US_ASCII))
    }

    private fun derTag(tag: Int, content: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        out.write(tag)
        val len = content.size
        when {
            len < 0x80 -> out.write(len)
            len < 0x100 -> {
                out.write(0x81)
                out.write(len)
            }
            len < 0x10000 -> {
                out.write(0x82)
                out.write((len ushr 8) and 0xFF)
                out.write(len and 0xFF)
            }
            else -> {
                out.write(0x83)
                out.write((len ushr 16) and 0xFF)
                out.write((len ushr 8) and 0xFF)
                out.write(len and 0xFF)
            }
        }
        out.write(content)
        return out.toByteArray()
    }
}
