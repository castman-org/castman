package com.niocast.privilege

import android.util.Log
import org.conscrypt.Conscrypt
import java.io.DataInputStream
import java.io.DataOutputStream
import java.net.InetSocketAddress
import java.net.Socket
import java.nio.ByteBuffer
import java.nio.ByteOrder
import javax.net.ssl.SSLSocket

/**
 * Android 11+ Wireless Debugging Pairing Client (`_adb-tls-pairing._tcp`).
 *
 * Performs TLSv1.3 handshake -> Conscrypt `exportKeyingMaterial("adb-label\0", 64)` ->
 * SPAKE2-Ed25519 exchange -> AES-128-GCM encrypted `PeerInfo` exchange carrying our
 * RSA-2048 ADB public key.
 */
class WirelessAdbPairingClient(private val adbClient: LocalAdbClient) {

    companion object {
        private const val TAG = "WirelessAdbPair"
        private const val HEADER_VERSION: Byte = 1
        private const val TYPE_SPAKE2_MSG: Byte = 0
        private const val TYPE_PEER_INFO: Byte = 1
        private const val PEER_INFO_TYPE_RSA_PUB_KEY: Byte = 0
        private const val HEADER_SIZE = 6
        private const val PEER_INFO_SIZE = 8192
        private const val MAX_PAYLOAD_SIZE = PEER_INFO_SIZE * 2
        private const val EXPORTED_KEY_LABEL = "adb-label\u0000"
        private const val EXPORTED_KEY_SIZE = 64
    }

    sealed class PairResult {
        data object Success : PairResult()
        data class Failure(val reason: String) : PairResult()
    }

    fun pair(host: String, port: Int, pairingCode: String): PairResult {
        val trimmedCode = pairingCode.trim()
        if (trimmedCode.length != 6 || !trimmedCode.all { it.isDigit() }) {
            return PairResult.Failure("配对码必须是 6 位数字")
        }
        if (port <= 0 || port > 65535) {
            return PairResult.Failure("配对端口无效: $port")
        }

        var rawSocket: Socket? = null
        var sslSocket: SSLSocket? = null
        return try {
            rawSocket = Socket()
            rawSocket.tcpNoDelay = true
            rawSocket.soTimeout = 10_000
            rawSocket.connect(InetSocketAddress(host, port), 4000)

            val sslCtx = adbClient.createTlsSslContext()
            sslSocket = sslCtx.socketFactory.createSocket(rawSocket, host, port, true) as SSLSocket
            sslSocket.enabledProtocols = arrayOf("TLSv1.3")
            sslSocket.startHandshake()
            Log.i(TAG, "Pairing TLSv1.3 handshake succeeded on $host:$port")

            val keyMaterial = Conscrypt.exportKeyingMaterial(
                sslSocket,
                EXPORTED_KEY_LABEL,
                null,
                EXPORTED_KEY_SIZE,
            ) ?: return PairResult.Failure("无法导出 TLS 密钥材料")

            val codeBytes = trimmedCode.toByteArray(Charsets.UTF_8)
            val passwordBytes = ByteArray(codeBytes.size + keyMaterial.size)
            System.arraycopy(codeBytes, 0, passwordBytes, 0, codeBytes.size)
            System.arraycopy(keyMaterial, 0, passwordBytes, codeBytes.size, keyMaterial.size)

            val spake2 = AdbSpake2Context(isClient = true, password = passwordBytes)
            val input = DataInputStream(sslSocket.inputStream)
            val output = DataOutputStream(sslSocket.outputStream)

            // 1. Exchange SPAKE2 public messages
            writePacket(output, TYPE_SPAKE2_MSG, spake2.ourMsg)
            val theirSpake = readPacket(input)
                ?: return PairResult.Failure("读取设备 SPAKE2 响应失败")
            if (theirSpake.first != TYPE_SPAKE2_MSG) {
                return PairResult.Failure("协议包类型异常: ${theirSpake.first}")
            }
            if (!spake2.initCipher(theirSpake.second)) {
                return PairResult.Failure("SPAKE2 密钥协商失败")
            }

            // 2. Exchange AES-128-GCM encrypted PeerInfo (8192 bytes)
            val pubKeyBytes = adbClient.getAdbPublicKeyBytes()
            val peerInfoPlain = ByteArray(PEER_INFO_SIZE)
            peerInfoPlain[0] = PEER_INFO_TYPE_RSA_PUB_KEY
            val copyLen = minOf(pubKeyBytes.size, PEER_INFO_SIZE - 1)
            System.arraycopy(pubKeyBytes, 0, peerInfoPlain, 1, copyLen)

            val encryptedPeerInfo = spake2.encrypt(peerInfoPlain)
                ?: return PairResult.Failure("加密设备公钥失败")
            writePacket(output, TYPE_PEER_INFO, encryptedPeerInfo)

            val theirPeerPacket = readPacket(input)
                ?: return PairResult.Failure("配对码错误或设备拒绝配对")
            if (theirPeerPacket.first != TYPE_PEER_INFO) {
                return PairResult.Failure("设备未返回 PeerInfo")
            }
            val decrypted = spake2.decrypt(theirPeerPacket.second)
                ?: return PairResult.Failure("配对码不正确，请核对后重试")
            if (decrypted.size != PEER_INFO_SIZE) {
                return PairResult.Failure("PeerInfo 长度异常: ${decrypted.size}")
            }

            Log.i(TAG, "Android Wireless Debugging pairing succeeded!")
            PairResult.Success
        } catch (t: Throwable) {
            Log.e(TAG, "Pairing failed: ${t.message}", t)
            PairResult.Failure("配对失败: ${t.message ?: t.javaClass.simpleName}")
        } finally {
            try {
                sslSocket?.close()
            } catch (_: Throwable) {
            }
            try {
                rawSocket?.close()
            } catch (_: Throwable) {
            }
        }
    }

    private fun writePacket(out: DataOutputStream, type: Byte, payload: ByteArray) {
        val header = ByteBuffer.allocate(HEADER_SIZE).order(ByteOrder.BIG_ENDIAN)
            .put(HEADER_VERSION)
            .put(type)
            .putInt(payload.size)
            .array()
        out.write(header)
        out.write(payload)
        out.flush()
    }

    private fun readPacket(input: DataInputStream): Pair<Byte, ByteArray>? {
        val header = ByteArray(HEADER_SIZE)
        input.readFully(header)
        val bb = ByteBuffer.wrap(header).order(ByteOrder.BIG_ENDIAN)
        val version = bb.get()
        val type = bb.get()
        val size = bb.int
        if (version != HEADER_VERSION || size <= 0 || size > MAX_PAYLOAD_SIZE) {
            Log.w(TAG, "Invalid pairing header version=$version type=$type size=$size")
            return null
        }
        val payload = ByteArray(size)
        input.readFully(payload)
        return Pair(type, payload)
    }
}
