package com.niocast.privilege

import android.content.Context
import android.util.Base64
import android.util.Log
import org.conscrypt.Conscrypt
import java.io.ByteArrayInputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.math.BigInteger
import java.net.InetSocketAddress
import java.net.Socket
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.security.KeyFactory
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.Principal
import java.security.PrivateKey
import java.security.SecureRandom
import java.security.cert.CertificateFactory
import java.security.cert.X509Certificate
import java.security.interfaces.RSAPublicKey
import java.security.spec.PKCS8EncodedKeySpec
import java.security.spec.X509EncodedKeySpec
import javax.crypto.Cipher
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocket
import javax.net.ssl.X509ExtendedKeyManager
import javax.net.ssl.X509TrustManager

/**
 * Pure-Kotlin ADB client supporting BOTH:
 *   1) Android 11+ Wireless Debugging over TLSv1.3 (`A_STLS` mutual-TLS with paired X.509 cert)
 *   2) Classic local ADB TCP/IP (`127.0.0.1:5555`, RSA-2048 `A_AUTH`)
 */
class LocalAdbClient(private val context: Context) {

    companion object {
        private const val TAG = "LocalAdbClient"
        private const val A_CNXN = 0x4E584E43
        private const val A_AUTH = 0x48545541
        private const val A_STLS = 0x534C5453
        private const val A_OPEN = 0x4E45504F
        private const val A_OKAY = 0x59414B4F
        private const val A_CLSE = 0x45534C43
        private const val A_WRTE = 0x45545257

        private const val ADB_VERSION_TLS = 0x01000001
        private const val ADB_STLS_VERSION = 0x01000000
        private const val MAX_PAYLOAD = 1024 * 1024
        private const val AUTH_TOKEN = 1
        private const val AUTH_SIGNATURE = 2
        private const val AUTH_RSAPUBLICKEY = 3

        private val conscryptProvider by lazy { Conscrypt.newProvider() }
    }

    fun isTcpip5555Listening(timeoutMs: Int = 500): Boolean = isPortListening("127.0.0.1", 5555, timeoutMs)

    fun isPortListening(host: String, port: Int, timeoutMs: Int = 500): Boolean {
        if (port <= 0) return false
        return try {
            Socket().use { s ->
                s.connect(InetSocketAddress(host, port), timeoutMs)
                true
            }
        } catch (_: Throwable) {
            false
        }
    }

    /**
     * Executes a shell command on `host:port` (automatically handles `A_STLS` TLSv1.3 for
     * Android 11+ Wireless Debugging as well as classic `A_AUTH` for port 5555).
     */
    fun execShellAsync(command: String, host: String = "127.0.0.1", port: Int = 5555): Boolean {
        return try {
            val rawSocket = Socket()
            rawSocket.tcpNoDelay = true
            rawSocket.connect(InetSocketAddress(host, port), 3500)

            var activeSocket: Socket = rawSocket
            var input = DataInputStream(rawSocket.getInputStream())
            var output = DataOutputStream(rawSocket.getOutputStream())
            val keyPair = loadOrCreateKeyPair()

            writePacket(output, A_CNXN, ADB_VERSION_TLS, MAX_PAYLOAD, "host::niocast\u0000".toByteArray())

            var sentSig = false
            while (true) {
                val pkt = readPacket(input)
                when (pkt.command) {
                    A_CNXN -> break
                    A_STLS -> {
                        // Android 11+ Wireless Debugging TLS upgrade
                        writePacket(output, A_STLS, ADB_STLS_VERSION, 0, ByteArray(0))
                        val sslCtx = createTlsSslContext()
                        val tlsSocket = sslCtx.socketFactory.createSocket(
                            rawSocket,
                            host,
                            port,
                            true,
                        ) as SSLSocket
                        tlsSocket.enabledProtocols = arrayOf("TLSv1.3")
                        tlsSocket.startHandshake()
                        Log.i(TAG, "ADB TLS handshake succeeded on $host:$port")
                        activeSocket = tlsSocket
                        input = DataInputStream(tlsSocket.inputStream)
                        output = DataOutputStream(tlsSocket.outputStream)
                    }
                    A_AUTH -> {
                        if (pkt.arg0 == AUTH_TOKEN) {
                            if (!sentSig) {
                                sentSig = true
                                val sig = signToken(keyPair.private, pkt.payload)
                                writePacket(output, A_AUTH, AUTH_SIGNATURE, 0, sig)
                            } else {
                                val pubBytes = getAdbPublicKeyBytes()
                                writePacket(output, A_AUTH, AUTH_RSAPUBLICKEY, 0, pubBytes)
                            }
                        }
                    }
                    else -> throw IllegalStateException("Unexpected ADB packet: 0x${pkt.command.toString(16)}")
                }
            }

            // Detach DisplayHostDaemon into its own session via setsid + sh -c so CLASSPATH=... is parsed
            // properly and DisplayHostDaemon stays alive even if Wireless Debugging is turned off later.
            val escaped = command.replace("'", "'\\''")
            val detached = "(setsid sh -c '$escaped' </dev/null >/dev/null 2>&1 &); sleep 1"
            val dest = "shell:$detached\u0000".toByteArray(Charsets.UTF_8)
            writePacket(output, A_OPEN, 1, 0, dest)

            val ack = readPacket(input)
            if (ack.command != A_OKAY) {
                activeSocket.close()
                return false
            }

            val drainSocket = activeSocket
            val drainIn = input
            val drainOut = output
            Thread({
                try {
                    while (true) {
                        val p = readPacket(drainIn)
                        if (p.command == A_WRTE) {
                            writePacket(drainOut, A_OKAY, p.arg1, p.arg0, ByteArray(0))
                        } else if (p.command == A_CLSE) {
                            break
                        }
                    }
                } catch (_: Throwable) {
                } finally {
                    try {
                        drainSocket.close()
                    } catch (_: Throwable) {
                    }
                }
            }, "local-adb-shell").apply {
                isDaemon = true
                start()
            }
            true
        } catch (t: Throwable) {
            Log.e(TAG, "execShellAsync($host:$port) failed: ${t.message}", t)
            false
        }
    }

    fun loadOrCreateKeyPair(): KeyPair {
        val privFile = File(context.filesDir, "local_adb_rsa.pkcs8")
        val pubFile = File(context.filesDir, "local_adb_rsa.x509")
        if (privFile.exists() && pubFile.exists()) {
            val kf = KeyFactory.getInstance("RSA")
            val priv = kf.generatePrivate(PKCS8EncodedKeySpec(privFile.readBytes()))
            val pub = kf.generatePublic(X509EncodedKeySpec(pubFile.readBytes()))
            return KeyPair(pub, priv)
        }
        val gen = KeyPairGenerator.getInstance("RSA")
        gen.initialize(2048)
        val pair = gen.generateKeyPair()
        privFile.writeBytes(pair.private.encoded)
        pubFile.writeBytes(pair.public.encoded)
        return pair
    }

    fun loadOrCreateCertificate(): X509Certificate {
        val certFile = File(context.filesDir, "local_adb_cert.der")
        val kp = loadOrCreateKeyPair()
        if (certFile.exists()) {
            try {
                val cf = CertificateFactory.getInstance("X.509")
                val cert = cf.generateCertificate(ByteArrayInputStream(certFile.readBytes())) as X509Certificate
                cert.verify(kp.public)
                return cert
            } catch (_: Throwable) {
                // Regenerate if keypair changed or file corrupted
            }
        }
        val cert = AdbX509Cert.generateSelfSigned(kp, "NIO Cast")
        certFile.writeBytes(cert.encoded)
        return cert
    }

    fun createTlsSslContext(): SSLContext {
        val kp = loadOrCreateKeyPair()
        val cert = loadOrCreateCertificate()
        val keyManager = object : X509ExtendedKeyManager() {
            private val alias = "niocast-adb"
            override fun getClientAliases(keyType: String?, issuers: Array<out Principal>?): Array<String> =
                if (keyType == "RSA") arrayOf(alias) else emptyArray()

            override fun chooseClientAlias(
                keyType: Array<out String>?,
                issuers: Array<out Principal>?,
                socket: Socket?,
            ): String? = if (keyType?.contains("RSA") == true) alias else null

            override fun getServerAliases(keyType: String?, issuers: Array<out Principal>?): Array<String>? = null

            override fun chooseServerAlias(
                keyType: String?,
                issuers: Array<out Principal>?,
                socket: Socket?,
            ): String? = null

            override fun getCertificateChain(alias: String?): Array<X509Certificate>? =
                if (alias == this.alias) arrayOf(cert) else null

            override fun getPrivateKey(alias: String?): PrivateKey? =
                if (alias == this.alias) kp.private else null
        }

        val trustAll = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {}
            override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {}
            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }

        return SSLContext.getInstance("TLSv1.3", conscryptProvider).apply {
            init(arrayOf(keyManager), arrayOf(trustAll), SecureRandom())
        }
    }

    /**
     * Encodes our RSA-2048 public key in AOSP `RSAPublicKey` 524-byte Montgomery wire format:
     *   uint32 len (64), uint32 n0inv, uint32 n[64] LE, uint32 rr[64] LE, uint32 exponent
     */
    fun getAdbPublicKeyBytes(): ByteArray {
        val pub = loadOrCreateKeyPair().public as RSAPublicKey
        val keyWords = 64 // 2048 / 32
        val r32 = BigInteger.ZERO.setBit(32)
        val n = pub.modulus
        val r = BigInteger.ZERO.setBit(2048)
        val rr = r.modPow(BigInteger.valueOf(2), n)
        val n0inv = r32.subtract(n.modInverse(r32)).mod(r32).toLong().toInt()

        val buf = ByteBuffer.allocate(524).order(ByteOrder.LITTLE_ENDIAN)
        buf.putInt(keyWords)
        buf.putInt(n0inv)

        var remN = n
        for (i in 0 until keyWords) {
            buf.putInt(remN.and(r32.subtract(BigInteger.ONE)).toLong().toInt())
            remN = remN.shiftRight(32)
        }
        var remRR = rr
        for (i in 0 until keyWords) {
            buf.putInt(remRR.and(r32.subtract(BigInteger.ONE)).toLong().toInt())
            remRR = remRR.shiftRight(32)
        }
        buf.putInt(pub.publicExponent.toInt())

        val b64 = Base64.encodeToString(buf.array(), Base64.NO_WRAP)
        return "$b64 niocast@android\u0000".toByteArray(Charsets.UTF_8)
    }

    private data class AdbPacket(
        val command: Int,
        val arg0: Int,
        val arg1: Int,
        val payload: ByteArray,
    )

    private fun writePacket(out: DataOutputStream, cmd: Int, arg0: Int, arg1: Int, data: ByteArray) {
        var checksum = 0
        for (b in data) checksum += (b.toInt() and 0xFF)
        val header = ByteBuffer.allocate(24).order(ByteOrder.LITTLE_ENDIAN)
            .putInt(cmd)
            .putInt(arg0)
            .putInt(arg1)
            .putInt(data.size)
            .putInt(checksum)
            .putInt(cmd xor -1)
            .array()
        out.write(header)
        if (data.isNotEmpty()) out.write(data)
        out.flush()
    }

    private fun readPacket(input: DataInputStream): AdbPacket {
        val header = ByteArray(24)
        input.readFully(header)
        val bb = ByteBuffer.wrap(header).order(ByteOrder.LITTLE_ENDIAN)
        val cmd = bb.int
        val arg0 = bb.int
        val arg1 = bb.int
        val len = bb.int
        bb.int // checksum
        bb.int // magic
        val payload = ByteArray(len.coerceAtLeast(0))
        if (len > 0) input.readFully(payload)
        return AdbPacket(cmd, arg0, arg1, payload)
    }

    private fun signToken(privateKey: PrivateKey, token: ByteArray): ByteArray {
        // AOSP adbd calls RSA_verify(NID_sha1, token, 20, sig, ...), which expects
        // PKCS#1 v1.5 padding over ASN.1 SHA-1 DigestInfo + raw 20-byte token (no re-hashing).
        val sha1DigestInfoPrefix = byteArrayOf(
            0x30, 0x21, 0x30, 0x09, 0x06, 0x05, 0x2b, 0x0e,
            0x03, 0x02, 0x1a, 0x05, 0x00, 0x04, 0x14,
        )
        val digestInfo = ByteArray(sha1DigestInfoPrefix.size + token.size)
        System.arraycopy(sha1DigestInfoPrefix, 0, digestInfo, 0, sha1DigestInfoPrefix.size)
        System.arraycopy(token, 0, digestInfo, sha1DigestInfoPrefix.size, token.size)

        val cipher = Cipher.getInstance("RSA/ECB/PKCS1Padding")
        cipher.init(Cipher.ENCRYPT_MODE, privateKey)
        return cipher.doFinal(digestInfo)
    }
}
