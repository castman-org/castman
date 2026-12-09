package com.niocast.privilege

import java.math.BigInteger
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Pure-Kotlin implementation of BoringSSL's SPAKE2-Ed25519 + AOSP ADB pairing cipher
 * (HKDF-SHA256 -> AES-128-GCM with 12-byte little-endian sequence nonce).
 *
 * Matches BoringSSL `crypto/curve25519/spake25519.cc` and AOSP `pairing_auth.cpp`
 * byte-for-byte with zero native JNI dependencies.
 */
class AdbSpake2Context(
    private val isClient: Boolean,
    password: ByteArray,
    random: SecureRandom = SecureRandom(),
) {
    companion object {
        // Ed25519 prime field p = 2^255 - 19
        private val P = BigInteger.ONE.shiftLeft(255).subtract(BigInteger.valueOf(19))

        // Prime-order subgroup order L = 2^252 + 27742317777372353535851937790883648493
        private val L = BigInteger.ONE.shiftLeft(252)
            .add(BigInteger("27742317777372353535851937790883648493"))

        // Curve constant d = -121665 / 121666 mod p
        private val D = BigInteger.valueOf(-121665)
            .multiply(BigInteger.valueOf(121666).modInverse(P))
            .mod(P)

        // sqrt(-1) mod p = 2^((p-1)/4) mod p
        private val SQRT_M1 = BigInteger.valueOf(2)
            .modPow(P.subtract(BigInteger.ONE).shiftRight(2), P)

        // Ed25519 base point B
        private val B_Y = BigInteger.valueOf(4)
            .multiply(BigInteger.valueOf(5).modInverse(P))
            .mod(P)
        private val B_X = recoverX(B_Y, 0)!!
        private val BASE_POINT = Point(B_X, B_Y)

        // BoringSSL fixed SPAKE2-Ed25519 points M (Alice/client) and N (Bob/server)
        private val POINT_M = Point(
            BigInteger("31406539342727633121250288103050113562375374900226415211311216773867585644232"),
            BigInteger("21177308356423958466833845032658859666296341766942662650232962324899758529114"),
        )
        private val POINT_N = Point(
            BigInteger("49918732221787544735331783592030787422991506689877079631459872391322455579424"),
            BigInteger("54629554431565467720832445949441049581317094546788069926228343916274969994000"),
        )

        private val IDENTITY = Point(BigInteger.ZERO, BigInteger.ONE)

        // C string literals in AOSP pairing_auth.cpp include the trailing NUL byte!
        private val CLIENT_NAME = "adb pair client\u0000".toByteArray(Charsets.US_ASCII)
        private val SERVER_NAME = "adb pair server\u0000".toByteArray(Charsets.US_ASCII)

        // HKDF info in AOSP pairing_auth.cpp uses sizeof(info) - 1 (NO trailing NUL)
        private val HKDF_INFO = "adb pairing_auth aes-128-gcm key".toByteArray(Charsets.US_ASCII)

        private fun recoverX(y: BigInteger, sign: Int): BigInteger? {
            if (y >= P) return null
            val y2 = y.multiply(y).mod(P)
            val u = y2.subtract(BigInteger.ONE).mod(P)
            val v = D.multiply(y2).add(BigInteger.ONE).mod(P)
            // x^2 = u / v mod p; since p = 5 mod 8, candidate x = u * v^3 * (u * v^7)^((p-5)/8) mod p
            val v3 = v.multiply(v).mod(P).multiply(v).mod(P)
            val v7 = v3.multiply(v3).mod(P).multiply(v).mod(P)
            val exp = P.subtract(BigInteger.valueOf(5)).shiftRight(3)
            var x = u.multiply(v3).mod(P)
                .multiply(u.multiply(v7).mod(P).modPow(exp, P))
                .mod(P)

            val check = v.multiply(x).mod(P).multiply(x).mod(P)
            if (check != u) {
                if (check == P.subtract(u).mod(P)) {
                    x = x.multiply(SQRT_M1).mod(P)
                } else {
                    return null
                }
            }
            if (x == BigInteger.ZERO && sign != 0) return null
            if ((x.testBit(0) && sign == 0) || (!x.testBit(0) && sign == 1)) {
                x = P.subtract(x).mod(P)
            }
            return x
        }

        internal fun encodePoint(pt: Point): ByteArray {
            val out = toLittleEndian32(pt.y)
            if (pt.x.testBit(0)) {
                out[31] = (out[31].toInt() or 0x80).toByte()
            }
            return out
        }

        internal fun decodePoint(bytes: ByteArray): Point? {
            if (bytes.size != 32) return null
            val sign = (bytes[31].toInt() ushr 7) and 1
            val yBytes = bytes.copyOf()
            yBytes[31] = (yBytes[31].toInt() and 0x7F).toByte()
            val y = fromLittleEndian(yBytes)
            val x = recoverX(y, sign) ?: return null
            return Point(x, y)
        }

        private fun fromLittleEndian(bytes: ByteArray): BigInteger {
            val be = ByteArray(bytes.size)
            for (i in bytes.indices) {
                be[i] = bytes[bytes.size - 1 - i]
            }
            return BigInteger(1, be)
        }

        private fun toLittleEndian32(v: BigInteger): ByteArray {
            val be = v.toByteArray()
            val out = ByteArray(32)
            var outIdx = 0
            for (i in be.size - 1 downTo 0) {
                if (outIdx >= 32) break
                out[outIdx++] = be[i]
            }
            return out
        }

        private fun updateWithLengthPrefix(md: MessageDigest, data: ByteArray) {
            val lenBuf = ByteBuffer.allocate(8).order(ByteOrder.LITTLE_ENDIAN)
                .putLong(data.size.toLong())
                .array()
            md.update(lenBuf)
            md.update(data)
        }

        private fun hkdfSha256(ikm: ByteArray, info: ByteArray, length: Int): ByteArray {
            // HKDF-Extract with zero-length salt (= 32 zero bytes for SHA-256)
            val extractMac = Mac.getInstance("HmacSHA256")
            extractMac.init(SecretKeySpec(ByteArray(32), "HmacSHA256"))
            val prk = extractMac.doFinal(ikm)

            // HKDF-Expand (single block sufficient for 16 bytes)
            val expandMac = Mac.getInstance("HmacSHA256")
            expandMac.init(SecretKeySpec(prk, "HmacSHA256"))
            expandMac.update(info)
            expandMac.update(1.toByte())
            return expandMac.doFinal().copyOf(length)
        }
    }

    internal data class Point(val x: BigInteger, val y: BigInteger) {
        fun negate(): Point = Point(if (x == BigInteger.ZERO) BigInteger.ZERO else P.subtract(x), y)

        fun add(other: Point): Point {
            val x1y2 = x.multiply(other.y).mod(P)
            val y1x2 = y.multiply(other.x).mod(P)
            val y1y2 = y.multiply(other.y).mod(P)
            val x1x2 = x.multiply(other.x).mod(P)
            val dxxyy = D.multiply(x1x2).mod(P).multiply(y1y2).mod(P)

            val x3 = x1y2.add(y1x2).mod(P)
                .multiply(BigInteger.ONE.add(dxxyy).mod(P).modInverse(P))
                .mod(P)
            val y3 = y1y2.add(x1x2).mod(P)
                .multiply(BigInteger.ONE.subtract(dxxyy).mod(P).modInverse(P))
                .mod(P)
            return Point(x3, y3)
        }

        fun sub(other: Point): Point = add(other.negate())

        fun scalarMul(k: BigInteger): Point {
            var acc = IDENTITY
            var addend = this
            val bits = k.bitLength()
            for (i in 0 until bits) {
                if (k.testBit(i)) {
                    acc = acc.add(addend)
                }
                addend = addend.add(addend)
            }
            return acc
        }
    }

    private val privateKey: BigInteger
    private val passwordHash: ByteArray
    private val passwordScalar: BigInteger
    private val myName: ByteArray = if (isClient) CLIENT_NAME else SERVER_NAME
    private val theirName: ByteArray = if (isClient) SERVER_NAME else CLIENT_NAME

    val ourMsg: ByteArray

    private var aesKey: SecretKeySpec? = null
    private var encSequence: Long = 0L
    private var decSequence: Long = 0L

    init {
        // 1. Ephemeral private scalar: (random_64bytes mod L) * 8 (clears cofactor)
        val rand64 = ByteArray(64)
        random.nextBytes(rand64)
        val reducedPriv = fromLittleEndian(rand64).mod(L)
        privateKey = reducedPriv.shiftLeft(3)

        // 2. Password scalar: SHA-512(password) mod L, then BoringSSL 3-bit cofactor hack
        val sha512 = MessageDigest.getInstance("SHA-512")
        passwordHash = sha512.digest(password)
        var pwScalar = fromLittleEndian(passwordHash).mod(L)
        if (pwScalar.testBit(0)) pwScalar = pwScalar.add(L)
        if (pwScalar.testBit(1)) pwScalar = pwScalar.add(L.shiftLeft(1))
        if (pwScalar.testBit(2)) pwScalar = pwScalar.add(L.shiftLeft(2))
        passwordScalar = pwScalar

        // 3. P* = privateKey * B + passwordScalar * (M if Alice else N)
        val maskPoint = (if (isClient) POINT_M else POINT_N).scalarMul(passwordScalar)
        val pStar = BASE_POINT.scalarMul(privateKey).add(maskPoint)
        ourMsg = encodePoint(pStar)
    }

    /**
     * Processes the peer's 32-byte SPAKE2 message and initializes the AES-128-GCM cipher.
     */
    fun initCipher(theirMsg: ByteArray): Boolean {
        if (theirMsg.size != 32) return false
        val qStar = decodePoint(theirMsg) ?: return false

        // Unmask peer's message: Q = Q* - passwordScalar * (N if Alice else M)
        val peerMask = (if (isClient) POINT_N else POINT_M).scalarMul(passwordScalar)
        val q = qStar.sub(peerMask)
        val dhShared = encodePoint(q.scalarMul(privateKey))

        // BoringSSL SPAKE2 transcript hash (SHA-512 with 64-bit LE length prefixes)
        val md = MessageDigest.getInstance("SHA-512")
        if (isClient) {
            updateWithLengthPrefix(md, myName)
            updateWithLengthPrefix(md, theirName)
            updateWithLengthPrefix(md, ourMsg)
            updateWithLengthPrefix(md, theirMsg)
        } else {
            updateWithLengthPrefix(md, theirName)
            updateWithLengthPrefix(md, myName)
            updateWithLengthPrefix(md, theirMsg)
            updateWithLengthPrefix(md, ourMsg)
        }
        updateWithLengthPrefix(md, dhShared)
        updateWithLengthPrefix(md, passwordHash)
        val sharedKeyMaterial = md.digest()

        // Derive 16-byte AES-128-GCM key via HKDF-SHA256
        val key16 = hkdfSha256(sharedKeyMaterial, HKDF_INFO, 16)
        aesKey = SecretKeySpec(key16, "AES")
        return true
    }

    fun encrypt(plaintext: ByteArray): ByteArray? {
        val key = aesKey ?: return null
        return try {
            val nonce = ByteBuffer.allocate(12).order(ByteOrder.LITTLE_ENDIAN)
                .putLong(encSequence)
                .putInt(0)
                .array()
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(128, nonce))
            val out = cipher.doFinal(plaintext)
            encSequence++
            out
        } catch (_: Throwable) {
            null
        }
    }

    fun decrypt(ciphertext: ByteArray): ByteArray? {
        val key = aesKey ?: return null
        return try {
            val nonce = ByteBuffer.allocate(12).order(ByteOrder.LITTLE_ENDIAN)
                .putLong(decSequence)
                .putInt(0)
                .array()
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, nonce))
            val out = cipher.doFinal(ciphertext)
            decSequence++
            out
        } catch (_: Throwable) {
            null
        }
    }
}
