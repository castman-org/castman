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
import org.webrtc.RTCStatsCollectorCallback
import org.webrtc.RtpReceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import org.webrtc.audio.JavaAudioDeviceModule
import java.nio.ByteBuffer
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

interface WebRtcCastListener {
    fun onConnectionState(state: String)
    fun onTransportPathChanged(path: String)
    fun onDataPlaneFailed(reason: String)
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
    private val sessionGen = AtomicLong(0)
    private val controlParser = PacketProtocol.StreamParser()
    private val candidateLock = Any()
    private val pendingRemoteCandidates = mutableListOf<IceCandidate>()
    private val watchdogLock = Any()
    private val watchdogExecutor = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "webrtc-watchdog").apply { isDaemon = true }
    }
    private var watchdogTask: ScheduledFuture<*>? = null
    private var watchdogDeadlineMs: Long = 0L

    @Volatile
    private var remoteDescriptionSet = false

    @Volatile
    private var peerConnState = PeerConnection.PeerConnectionState.NEW

    @Volatile
    private var iceConnState = PeerConnection.IceConnectionState.NEW

    @Volatile
    private var hasEverConnected = false

    @Volatile
    private var transportPath: String = "unknown"

    @Volatile
    private var lastTurnHasRelay: Boolean = false

    @Volatile
    private var lastTurnProvider: String = ""

    fun hasPeerConnection(): Boolean = peerConnection != null

    fun getTransportPath(): String = transportPath

    fun isLanDirect(): Boolean = transportPath == "host"

    fun currentDisplayState(): String {
        if (peerConnection == null) return "IDLE"
        return WebRtcSessionPolicy.resolveEffectiveState(peerConnState.name, iceConnState.name)
    }

    /**
     * Returns true ONLY when the WebRTC transport itself is genuinely healthy (`CONNECTED`)
     * and the reliable control DataChannel has not closed.
     * Note: during ICE `DISCONNECTED`, DataChannels remain `OPEN`, so this returns `false`
     * to ensure the unrecoverable watchdog triggers properly if ICE never recovers.
     */
    fun isTransportHealthy(): Boolean {
        if (peerConnection == null) return false
        val effective = WebRtcSessionPolicy.resolveEffectiveState(peerConnState.name, iceConnState.name)
        if (effective != "CONNECTED") return false
        if (controlChannel?.state() == DataChannel.State.CLOSED) return false
        return true
    }

    /**
     * Returns true while the WebRTC data plane is connected (or transiently recovering on LAN),
     * independent of whether the public signaling WebSocket is currently online.
     */
    fun isDataPlaneActive(): Boolean {
        if (peerConnection == null) return false
        val effective = WebRtcSessionPolicy.resolveEffectiveState(peerConnState.name, iceConnState.name)
        return effective == "CONNECTED"
    }

    /**
     * Accepts transport path hint from Web's `BITRATE_CONTROL` stats so Android knows
     * immediately when LAN direct (`host`) is active even before its own getStats finishes.
     */
    fun updateTransportPath(path: String) {
        val clean = path.trim().lowercase()
        if (clean.isBlank() || clean == "unknown") return
        if (transportPath != clean) {
            transportPath = clean
            listener.onTransportPathChanged(clean)
        }
    }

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

        val gen = sessionGen.incrementAndGet()
        peerConnState = PeerConnection.PeerConnectionState.NEW
        iceConnState = PeerConnection.IceConnectionState.NEW
        hasEverConnected = false
        transportPath = "unknown"
        listener.onTransportPathChanged("unknown")

        val forceIceRefresh = !lastTurnHasRelay && lastTurnProvider == "stun-only"
        val iceResult = signaling.fetchIceServers(forceRefresh = forceIceRefresh)
        if (sessionGen.get() != gen) return
        lastTurnHasRelay = iceResult.hasTurn
        lastTurnProvider = iceResult.provider
        listener.onTurnProviderResolved(iceResult.provider, iceResult.hasTurn)

        val rtcConfig = PeerConnection.RTCConfiguration(iceResult.iceServers).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
            rtcpMuxPolicy = PeerConnection.RtcpMuxPolicy.REQUIRE
            iceTransportsType = PeerConnection.IceTransportsType.ALL
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
            iceCandidatePoolSize = 4
        }

        val pc = factory!!.createPeerConnection(rtcConfig, object : PeerConnection.Observer {
            override fun onSignalingChange(state: PeerConnection.SignalingState?) {}
            override fun onIceConnectionChange(state: PeerConnection.IceConnectionState?) {
                if (sessionGen.get() != gen) return
                Log.i(TAG, "onIceConnectionChange: $state")
                if (state != null) iceConnState = state
                handleStateTransition(gen)
            }
            override fun onIceConnectionReceivingChange(receiving: Boolean) {}
            override fun onIceGatheringChange(state: PeerConnection.IceGatheringState?) {}
            override fun onIceCandidate(candidate: IceCandidate) {
                if (sessionGen.get() != gen) return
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
                if (sessionGen.get() != gen) return
                Log.i(TAG, "onConnectionChange: $newState")
                if (newState != null) peerConnState = newState
                handleStateTransition(gen)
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
                override fun onStateChange() {
                    if (sessionGen.get() != gen) return
                    val st = dc.state()
                    Log.i(TAG, "controlChannel state=$st")
                    if (st == DataChannel.State.OPEN) {
                        hasEverConnected = true
                        cancelFailureWatchdog()
                    } else if (st == DataChannel.State.CLOSED && hasEverConnected) {
                        val delayMs = WebRtcSessionPolicy.computeFailureWatchdogDelayMs(
                            WebRtcSessionPolicy.DataPlaneSeverity.CHANNEL_CLOSED,
                            signaling.isConnected(),
                        )
                        scheduleFailureWatchdog(gen, delayMs, "投屏数据通道已关闭且无法恢复")
                    }
                }
                override fun onMessage(buffer: DataChannel.Buffer) {
                    if (sessionGen.get() != gen) return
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

    fun sendControlJson(json: JSONObject): Boolean {
        val dc = controlChannel ?: return false
        return try {
            if (dc.state() != DataChannel.State.OPEN) return false
            val bytes = PacketProtocol.encodeInnerPacket(
                PacketType.CONTROL,
                json.toString().toByteArray(Charsets.UTF_8),
            )
            dc.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), true))
        } catch (_: Throwable) {
            false
        }
    }

    fun close() {
        sessionGen.incrementAndGet()
        cancelFailureWatchdog()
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
        peerConnState = PeerConnection.PeerConnectionState.NEW
        iceConnState = PeerConnection.IceConnectionState.NEW
        hasEverConnected = false
        transportPath = "unknown"
    }

    fun shutdown() {
        close()
        watchdogExecutor.shutdownNow()
    }

    private fun handleStateTransition(gen: Long) {
        if (sessionGen.get() != gen) return
        val effective = WebRtcSessionPolicy.resolveEffectiveState(
            peerConnState.name,
            iceConnState.name,
        )
        listener.onConnectionState(effective)

        when (effective) {
            "CONNECTED" -> {
                hasEverConnected = true
                cancelFailureWatchdog()
                val pc = peerConnection ?: return
                probeTransportPath(pc, gen)
                try {
                    watchdogExecutor.schedule({
                        if (sessionGen.get() == gen) {
                            peerConnection?.let { probeTransportPath(it, gen) }
                        }
                    }, 1500, TimeUnit.MILLISECONDS)
                } catch (_: Throwable) {
                }
            }
            "DISCONNECTED" -> {
                if (hasEverConnected) {
                    val delayMs = WebRtcSessionPolicy.computeFailureWatchdogDelayMs(
                        WebRtcSessionPolicy.DataPlaneSeverity.DISCONNECTED,
                        signaling.isConnected(),
                    )
                    scheduleFailureWatchdog(gen, delayMs, "投屏数据连接长时间断开且无法恢复")
                }
            }
            "FAILED" -> {
                val delayMs = WebRtcSessionPolicy.computeFailureWatchdogDelayMs(
                    WebRtcSessionPolicy.DataPlaneSeverity.FAILED,
                    signaling.isConnected(),
                )
                scheduleFailureWatchdog(gen, delayMs, "投屏数据连接失败且无法恢复")
            }
            "CLOSED" -> {
                if (hasEverConnected) {
                    val delayMs = WebRtcSessionPolicy.computeFailureWatchdogDelayMs(
                        WebRtcSessionPolicy.DataPlaneSeverity.FAILED,
                        signaling.isConnected(),
                    )
                    scheduleFailureWatchdog(gen, delayMs, "投屏数据连接已关闭且无法恢复")
                }
            }
        }
    }

    private fun scheduleFailureWatchdog(gen: Long, delayMs: Long, reason: String) {
        synchronized(watchdogLock) {
            if (sessionGen.get() != gen) return
            val newDeadline = System.currentTimeMillis() + delayMs
            if (watchdogTask != null && watchdogDeadlineMs > 0L && watchdogDeadlineMs <= newDeadline) {
                return
            }
            watchdogTask?.cancel(false)
            watchdogDeadlineMs = newDeadline
            watchdogTask = try {
                watchdogExecutor.schedule({
                    if (sessionGen.get() != gen) return@schedule
                    synchronized(watchdogLock) {
                        watchdogTask = null
                        watchdogDeadlineMs = 0L
                    }
                    if (isTransportHealthy()) return@schedule
                    Log.w(TAG, "Data plane unrecoverable: $reason")
                    listener.onDataPlaneFailed(reason)
                }, delayMs, TimeUnit.MILLISECONDS)
            } catch (_: Throwable) {
                watchdogDeadlineMs = 0L
                null
            }
        }
    }

    private fun cancelFailureWatchdog() {
        synchronized(watchdogLock) {
            watchdogTask?.cancel(false)
            watchdogTask = null
            watchdogDeadlineMs = 0L
        }
    }

    private fun probeTransportPath(pc: PeerConnection, gen: Long) {
        try {
            pc.getStats(RTCStatsCollectorCallback { report ->
                if (sessionGen.get() != gen || report == null) return@RTCStatsCollectorCallback
                val statsMap = report.statsMap ?: return@RTCStatsCollectorCallback
                var selectedPairId: String? = null
                var fallbackPair: Map<String, Any>? = null

                for (stat in statsMap.values) {
                    if (stat.type == "transport") {
                        val id = stat.members["selectedCandidatePairId"]?.toString()
                        if (!id.isNullOrBlank()) selectedPairId = id
                    } else if (stat.type == "candidate-pair") {
                        val st = stat.members["state"]?.toString()
                        if (st == "succeeded") {
                            val nominated = stat.members["nominated"] == true
                            val selected = stat.members["selected"] == true
                            if (nominated || selected || fallbackPair == null) {
                                fallbackPair = stat.members
                            }
                        }
                    }
                }

                val pairMembers = selectedPairId?.let { statsMap[it]?.members } ?: fallbackPair
                    ?: return@RTCStatsCollectorCallback
                val localId = pairMembers["localCandidateId"]?.toString()
                val remoteId = pairMembers["remoteCandidateId"]?.toString()
                val localMembers = localId?.let { statsMap[it]?.members }
                val remoteMembers = remoteId?.let { statsMap[it]?.members }

                val localType = localMembers?.get("candidateType")?.toString() ?: "unknown"
                val remoteType = remoteMembers?.get("candidateType")?.toString() ?: "unknown"
                val localIp = (localMembers?.get("address") ?: localMembers?.get("ip"))?.toString() ?: ""
                val remoteIp = (remoteMembers?.get("address") ?: remoteMembers?.get("ip"))?.toString() ?: ""

                val path = WebRtcSessionPolicy.classifyTransportPath(
                    localType = localType,
                    remoteType = remoteType,
                    localIp = localIp,
                    remoteIp = remoteIp,
                )
                if (path != "unknown") {
                    updateTransportPath(path)
                }
            })
        } catch (_: Throwable) {
        }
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
