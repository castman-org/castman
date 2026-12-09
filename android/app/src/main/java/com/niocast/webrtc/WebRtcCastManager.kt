package com.niocast.webrtc

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.util.Log
import androidx.core.content.ContextCompat
import com.niocast.protocol.PacketProtocol
import com.niocast.protocol.PacketType
import com.niocast.signaling.EdgeSignalingClient
import org.json.JSONObject
import org.webrtc.AudioSource
import org.webrtc.AudioTrack
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RtpReceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.audio.JavaAudioDeviceModule
import java.nio.ByteBuffer
import java.util.concurrent.atomic.AtomicInteger

interface WebRtcCastListener {
    fun onConnectionState(state: String)
    fun onControlMessage(json: JSONObject)
    fun onTurnProviderResolved(provider: String, hasTurn: Boolean)
}

/**
 * Public-network Android WebRTC peer:
 *  - Uses dynamic Cloudflare Realtime TURN (UDP 3478/443 + TLS TCP 443) + STUN
 *  - Sends ALL ICE candidates (host / srflx / relay) so AP-isolated car hotspots work reliably
 *  - Streams multi-display H.264 frames over unordered DataChannel with 0xFB 14KB fragmentation
 *    and bufferedAmount backpressure protection
 *  - Streams Opus audio over native WebRTC AudioTrack
 */
class WebRtcCastManager(
    private val context: Context,
    private val signaling: EdgeSignalingClient,
    private val listener: WebRtcCastListener,
) {
    companion object {
        private const val TAG = "WebRtcCastManager"
        private const val MAX_VIDEO_BUFFERED_BYTES = 128 * 1024L
        private const val MAX_FRAG_BYTES = 8_192
        @Volatile
        private var factoryInitialized = false
    }

    private var factory: PeerConnectionFactory? = null
    private var peerConnection: PeerConnection? = null
    private var controlChannel: DataChannel? = null
    private var videoChannel: DataChannel? = null
    private var audioChannel: DataChannel? = null
    private var audioSource: AudioSource? = null
    private var audioTrack: AudioTrack? = null

    private val frameSeq = AtomicInteger(0)
    private val controlParser = PacketProtocol.StreamParser()
    private val candidateLock = Any()
    private val pendingRemoteCandidates = mutableListOf<IceCandidate>()

    @Volatile
    private var remoteDescriptionSet = false

    fun startOffer(iceRestart: Boolean = false) {
        ensureFactory()

        if (iceRestart && peerConnection != null) {
            val constraints = MediaConstraints().apply {
                mandatory.add(MediaConstraints.KeyValuePair("IceRestart", "true"))
            }
            createAndSendOffer(peerConnection!!, constraints)
            return
        }

        close()

        val iceResult = signaling.fetchIceServers()
        listener.onTurnProviderResolved(iceResult.provider, iceResult.hasTurn)

        val rtcConfig = PeerConnection.RTCConfiguration(iceResult.iceServers).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
            rtcpMuxPolicy = PeerConnection.RtcpMuxPolicy.REQUIRE
            iceTransportsType = PeerConnection.IceTransportsType.ALL
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
        }

        val pc = factory!!.createPeerConnection(rtcConfig, object : PeerConnection.Observer {
            override fun onSignalingChange(state: PeerConnection.SignalingState?) {}
            override fun onIceConnectionChange(state: PeerConnection.IceConnectionState?) {
                Log.i(TAG, "onIceConnectionChange: $state")
                listener.onConnectionState(state?.name ?: "UNKNOWN")
            }
            override fun onIceConnectionReceivingChange(receiving: Boolean) {}
            override fun onIceGatheringChange(state: PeerConnection.IceGatheringState?) {}
            override fun onIceCandidate(candidate: IceCandidate) {
                // Relay ALL candidates (host, srflx, relay) for public-network & TURN traversal
                signaling.sendSignal("candidate") {
                    put("candidate", candidate.sdp)
                    put("sdpMid", candidate.sdpMid)
                    put("sdpMLineIndex", candidate.sdpMLineIndex)
                }
            }
            override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>?) {}
            override fun onAddStream(stream: MediaStream?) {}
            override fun onRemoveStream(stream: MediaStream?) {}
            override fun onDataChannel(dc: DataChannel?) {}
            override fun onRenegotiationNeeded() {}
            override fun onAddTrack(receiver: RtpReceiver?, streams: Array<out MediaStream>?) {}
            override fun onConnectionChange(newState: PeerConnection.PeerConnectionState?) {
                Log.i(TAG, "onConnectionChange: $newState")
                listener.onConnectionState(newState?.name ?: "UNKNOWN")
            }
        }) ?: return

        peerConnection = pc

        // Attach Opus audio track ONLY when RECORD_AUDIO permission is actually granted
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            try {
                val audioConstraints = MediaConstraints().apply {
                    mandatory.add(MediaConstraints.KeyValuePair("googEchoCancellation", "false"))
                    mandatory.add(MediaConstraints.KeyValuePair("googNoiseSuppression", "false"))
                    mandatory.add(MediaConstraints.KeyValuePair("googAutoGainControl", "false"))
                }
                audioSource = factory!!.createAudioSource(audioConstraints)
                audioTrack = factory!!.createAudioTrack("phone_audio_0", audioSource)
                pc.addTrack(audioTrack, listOf("phone_stream"))
            } catch (t: Throwable) {
                Log.w(TAG, "AudioTrack init skipped: ${t.message}")
            }
        } else {
            Log.i(TAG, "Skipping AudioTrack (RECORD_AUDIO not granted)")
        }

        // Ordered reliable controlChannel
        val ctrlInit = DataChannel.Init().apply { ordered = true }
        controlChannel = pc.createDataChannel("controlChannel", ctrlInit).also { dc ->
            dc.registerObserver(object : DataChannel.Observer {
                override fun onBufferedAmountChange(previousAmount: Long) {}
                override fun onStateChange() {}
                override fun onMessage(buffer: DataChannel.Buffer) {
                    val data = ByteArray(buffer.data.remaining())
                    buffer.data.get(data)
                    val packets = controlParser.push(data)
                    for (pkt in packets) {
                        if (pkt.type == PacketType.CONTROL) {
                            try {
                                val json = JSONObject(String(pkt.data, Charsets.UTF_8))
                                listener.onControlMessage(json)
                            } catch (_: Throwable) {
                            }
                        }
                    }
                }
            })
        }

        // Unordered unreliable videoChannel (UDP-like low latency for H.264)
        val vidInit = DataChannel.Init().apply {
            ordered = false
            maxRetransmits = 0
        }
        videoChannel = pc.createDataChannel("videoChannel", vidInit)

        // Dedicated unordered low-latency audioChannel for internal Opus (~96kbps) packets
        val audInit = DataChannel.Init().apply {
            ordered = false
            maxRetransmits = 0
        }
        audioChannel = pc.createDataChannel("audioChannel", audInit)

        createAndSendOffer(pc, MediaConstraints())
    }

    fun handleRemoteAnswer(sdp: String) {
        val pc = peerConnection ?: return
        pc.setRemoteDescription(
            object : SimpleSdpObserver() {
                override fun onSetSuccess() {
                    val toFlush: List<IceCandidate>
                    synchronized(candidateLock) {
                        remoteDescriptionSet = true
                        toFlush = pendingRemoteCandidates.toList()
                        pendingRemoteCandidates.clear()
                    }
                    for (cand in toFlush) {
                        pc?.addIceCandidate(cand)
                    }
                }
            },
            SessionDescription(SessionDescription.Type.ANSWER, sdp),
        )
    }

    fun addRemoteCandidate(sdpMid: String?, sdpMLineIndex: Int, candidateSdp: String) {
        val cand = IceCandidate(sdpMid, sdpMLineIndex, candidateSdp)
        val pc = peerConnection
        synchronized(candidateLock) {
            if (pc == null || !remoteDescriptionSet) {
                pendingRemoteCandidates.add(cand)
                return
            }
        }
        pc?.addIceCandidate(cand)
    }

    /**
     * Wraps an H.264 NALU buffer from slot 0/1/2 into 0xAA55 + 0xFB fragments
     * and pushes over `videoChannel` with public-network backpressure shedding.
     */
    fun sendVideoFrame(packetType: Int, h264: ByteArray, ptsUs: Long) {
        val dc = videoChannel ?: return
        try {
            if (dc.state() != DataChannel.State.OPEN) return

            val isKeyOrConfig = isIdrOrParamSet(h264)
            // Keep SCTP send queue tight so video bursts NEVER starve ICE STUN keepalives
            val buffered = dc.bufferedAmount()
            if (!isKeyOrConfig && buffered > MAX_VIDEO_BUFFERED_BYTES) {
                return
            }
            if (isKeyOrConfig && buffered > MAX_VIDEO_BUFFERED_BYTES * 4) {
                return
            }

            val inner = PacketProtocol.encodeInnerPacket(packetType, h264)
            val seq = frameSeq.getAndIncrement() and 0xFFFF
            val fragments = PacketProtocol.fragmentFrame(inner, seq, ptsUs, MAX_FRAG_BYTES)
            for (frag in fragments) {
                if (dc.state() != DataChannel.State.OPEN) break
                dc.send(DataChannel.Buffer(ByteBuffer.wrap(frag), true))
            }
        } catch (_: Throwable) {
            // Ignore transient channel disposal races during ICE restart/reconnect
        }
    }

    /**
     * Sends a single internal-audio Opus packet (`[8B ptsUs][raw Opus payload]`) over audioChannel.
     */
    fun sendAudioOpusPacket(ptsAndOpus: ByteArray) {
        val dc = audioChannel ?: return
        try {
            if (dc.state() != DataChannel.State.OPEN) return
            if (dc.bufferedAmount() > 64 * 1024L) return
            val packet = PacketProtocol.encodeInnerPacket(PacketType.AUDIO_OPUS, ptsAndOpus)
            dc.send(DataChannel.Buffer(ByteBuffer.wrap(packet), true))
        } catch (_: Throwable) {
        }
    }

    fun sendControlJson(json: JSONObject) {
        val dc = controlChannel ?: return
        if (dc.state() != DataChannel.State.OPEN) return
        val bytes = PacketProtocol.encodeInnerPacket(
            PacketType.CONTROL,
            json.toString().toByteArray(Charsets.UTF_8),
        )
        dc.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), true))
    }

    fun close() {
        synchronized(candidateLock) {
            remoteDescriptionSet = false
            pendingRemoteCandidates.clear()
        }
        try { controlChannel?.close() } catch (_: Throwable) {}
        try { videoChannel?.close() } catch (_: Throwable) {}
        try { audioChannel?.close() } catch (_: Throwable) {}
        try { audioTrack?.dispose() } catch (_: Throwable) {}
        try { audioSource?.dispose() } catch (_: Throwable) {}
        try { peerConnection?.close() } catch (_: Throwable) {}
        controlChannel = null
        videoChannel = null
        audioChannel = null
        audioTrack = null
        audioSource = null
        peerConnection = null
    }

    private fun createAndSendOffer(pc: PeerConnection, constraints: MediaConstraints) {
        pc.createOffer(object : SimpleSdpObserver() {
            override fun onCreateSuccess(sdp: SessionDescription) {
                pc.setLocalDescription(object : SimpleSdpObserver() {
                    override fun onSetSuccess() {
                        signaling.sendSignal("offer") {
                            put("sdp", sdp.description)
                        }
                    }
                }, sdp)
            }
        }, constraints)
    }

    private fun ensureFactory() {
        if (!factoryInitialized) {
            PeerConnectionFactory.initialize(
                PeerConnectionFactory.InitializationOptions.builder(context.applicationContext)
                    .createInitializationOptions(),
            )
            factoryInitialized = true
        }
        if (factory == null) {
            val adm = JavaAudioDeviceModule.builder(context.applicationContext)
                .setUseHardwareAcousticEchoCanceler(false)
                .setUseHardwareNoiseSuppressor(false)
                .createAudioDeviceModule()
            factory = PeerConnectionFactory.builder()
                .setAudioDeviceModule(adm)
                .createPeerConnectionFactory()
        }
    }

    private fun isIdrOrParamSet(data: ByteArray): Boolean {
        var i = 0
        while (i + 4 < data.size) {
            val startLen = when {
                data[i] == 0.toByte() && data[i + 1] == 0.toByte() && data[i + 2] == 1.toByte() -> 3
                data[i] == 0.toByte() && data[i + 1] == 0.toByte() && data[i + 2] == 0.toByte() && data[i + 3] == 1.toByte() -> 4
                else -> 0
            }
            if (startLen > 0) {
                val nal = data[i + startLen].toInt() and 0x1F
                if (nal == 5 || nal == 7 || nal == 8) return true
                i += startLen
            } else {
                i++
            }
        }
        return false
    }

    private open class SimpleSdpObserver : SdpObserver {
        override fun onCreateSuccess(sdp: SessionDescription) {}
        override fun onSetSuccess() {}
        override fun onCreateFailure(err: String?) {}
        override fun onSetFailure(err: String?) {}
    }
}
