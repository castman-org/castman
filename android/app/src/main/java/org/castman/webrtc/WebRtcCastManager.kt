package org.castman.webrtc

import android.content.Context
import android.os.SystemClock
import android.util.Log
import org.castman.network.DiagnosticLogStore
import org.castman.network.HotspotNetworkGuard
import org.castman.network.NetworkMismatchDiagnosis
import org.castman.protocol.NcCmd
import org.castman.protocol.DataChannels
import org.castman.protocol.WireNegotiation
import org.castman.protocol.CastmanProtocol
import org.castman.protocol.VideoFlags
import org.castman.signaling.EdgeSignalingClient
import org.json.JSONObject
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.NetworkMonitor
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.RTCStatsCollectorCallback
import org.webrtc.RtpReceiver
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import java.nio.ByteBuffer
import java.util.Collections
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicLongArray
import java.util.concurrent.locks.LockSupport

data class WebRtcChannelStats(
    val videoBufferedBytes: LongArray,
    val videoSendDrops: LongArray,
    val audioBufferedBytes: Long,
    val audioSendDrops: Long,
)

interface WebRtcCastListener {
    fun onConnectionState(state: String)
    fun onTransportPathChanged(path: String)
    fun onDataPlaneFailed(reason: String)
    fun onNetworkMismatch(diagnosis: NetworkMismatchDiagnosis)
    fun onNegotiationFailed(reason: String)
    fun onProtocolMismatch(id: String)
    fun onControlMessage(json: JSONObject)
    fun onRequestKeyFrame(slotIndex: Int)
}

/**
 * Car-hotspot direct LAN Android WebRTC peer (zero TURN / zero STUN):
 * - Constructs PeerConnection with `RTCConfiguration(emptyList())` and `tcpCandidatePolicy = ENABLED`
 * - Enforces strict Wi-Fi/LAN `typ host` filtering on both outbound and inbound ICE candidates
 * - Runs a 10 s LAN connect watchdog emitting `network.mismatch` with subnet/Wi-Fi diagnostics
 * - Streams video on per-slot PR-SCTP DataChannels (`nc.video.0..2`, `ordered=true, maxRetransmits=1`)
 *   with 16 B `"NV"` chunks (4 KB), per-slot bufferedAmount shedding, `dc.send()` verification,
 *   single-slot IDR recovery, and IDR micro-pacing on a dedicated video-send executor
 * - Streams Opus audio on `nc.audio` (`ordered=true, maxRetransmits=1`) with 12 B `"NA"` framing
 * - Exchanges raw UTF-8 JSON control messages on `nc.control` (`ordered=true`)
 */
class WebRtcCastManager(
    private val context: Context,
    private val signaling: EdgeSignalingClient,
    private val networkGuard: HotspotNetworkGuard,
    private val listener: WebRtcCastListener,
) {
    companion object {
        private const val TAG = "WebRtcCastManager"
        private val SDP_ICE_UFRAG = Regex("^a=ice-ufrag:([^\\s]+)", RegexOption.MULTILINE)
        private val CANDIDATE_UFRAG = Regex("(?:^|\\s)ufrag\\s+([^\\s]+)")
        private const val VIDEO_PFRAME_BUFFERED_LIMIT = 256 * 1024L
        private const val VIDEO_IDR_BUFFERED_LIMIT = 1024 * 1024L
        private const val IDR_DRAIN_GRACE_MS = 350L
        private const val AUDIO_BUFFERED_LIMIT = 4 * 1024L
        private const val IDR_PACING_CHUNK_THRESHOLD = 6
        private const val IDR_PACING_BURST_CHUNKS = 5
        private const val IDR_PACING_PAUSE_NANOS = 500_000L // 500 us
        private const val MAX_PENDING_VIDEO_TASKS_PER_SLOT = 8
        private const val SLOT_IDR_COOLDOWN_MS = 300L

        @Volatile
        private var factoryInitialized = false
    }

    private var factory: PeerConnectionFactory? = null
    private var peerConnection: PeerConnection? = null
    private var controlChannel: DataChannel? = null
    private val videoChannels = arrayOfNulls<DataChannel>(3)
    private var audioChannel: DataChannel? = null

    private val sessionGen = AtomicLong(0)
    private val candidateLock = Any()
    private class OfferAttempt(
        val id: String?,
        val protocol: WireNegotiation.Selection,
        var local: Boolean = false,
    ) {
        var offerSent = false
        var answerReceived = false
        var failed = false
        var localIceUfrags = emptySet<String>()
        val localCandidates = mutableListOf<IceCandidate>()
    }
    @Volatile
    private var negotiation: OfferAttempt? = null
    private val pendingRemoteCandidates = mutableListOf<IceCandidate>()
    private val observedRemoteHostIps = Collections.synchronizedSet(LinkedHashSet<String>())
    private val localUdpCandidateCount = AtomicInteger(0)
    @Volatile
    private var sawRemoteMdnsCandidate = false

    private val watchdogLock = Any()
    private val watchdogExecutor = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "webrtc-watchdog").apply { isDaemon = true }
    }
    private val videoSendExecutors = Array(3) { slot ->
        Executors.newSingleThreadExecutor { r ->
            Thread(r, "webrtc-video-$slot").apply { isDaemon = true }
        }
    }
    private var failureWatchdogTask: ScheduledFuture<*>? = null
    private var failureWatchdogDeadlineMs: Long = 0L
    private var lanConnectWatchdogTask: ScheduledFuture<*>? = null
    private val mismatchEmittedForGen = AtomicLong(-1L)

    private val slotAwaitingIdr = Array(3) { AtomicBoolean(false) }
    private val videoSendDrops = Array(3) { AtomicLong(0L) }
    private class VideoSendQueue {
        val pending = AtomicInteger()
        var lastSentSeq: Int? = null
        @Volatile
        var lastIdrSentElapsedMs: Long = 0L
        @Volatile
        var lastIdrBytes: Long = 0L
    }

    @Volatile
    private var videoSendQueues = Array(3) { VideoSendQueue() }
    private val lastSlotIdrReqMs = AtomicLongArray(3)
    private val lastSlotWarnMs = LongArray(3)
    private val audioSendDrops = AtomicLong(0L)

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

    fun hasPeerConnection(): Boolean = peerConnection != null

    fun getTransportPath(): String = transportPath

    fun isLanDirect(): Boolean = WebRtcSessionPolicy.isLanTransportPath(transportPath)

    fun currentDisplayState(): String {
        if (peerConnection == null) return "IDLE"
        return WebRtcSessionPolicy.resolveEffectiveState(peerConnState.name, iceConnState.name)
    }

    fun isTransportHealthy(): Boolean {
        if (peerConnection == null) return false
        val effective = WebRtcSessionPolicy.resolveEffectiveState(peerConnState.name, iceConnState.name)
        if (effective != "CONNECTED") return false
        return controlChannel?.state() == DataChannel.State.OPEN &&
            videoChannels[0]?.state() == DataChannel.State.OPEN
    }

    // Scope the debug channel factory to the negotiated peer that requested it.
    internal fun debugMediaChannel(): () -> DataChannel? {
        val gen = sessionGen.get()
        val pc = peerConnection
        return {
            if (org.castman.BuildConfig.DEBUG && gen == sessionGen.get() && isDataPlaneActive())
                pc?.createDataChannel("debug.dlna.av1", DataChannel.Init())
            else null
        }
    }

    fun dlnaMediaChannel(): () -> DataChannel? {
        val gen = sessionGen.get()
        val pc = peerConnection
        return {
            if (gen == sessionGen.get() && isDataPlaneActive()) {
                pc?.createDataChannel(DataChannels.DLNA, DataChannel.Init().apply { ordered = true })
            } else {
                null
            }
        }
    }

    fun isDataPlaneActive(): Boolean {
        if (peerConnection == null) return false
        val effective = WebRtcSessionPolicy.resolveEffectiveState(peerConnState.name, iceConnState.name)
        return effective == "CONNECTED"
    }

    fun updateTransportPath(path: String) {
        val clean = path.trim().lowercase()
        if (!WebRtcSessionPolicy.isLanTransportPath(clean)) return
        if (transportPath != clean) {
            transportPath = clean
            listener.onTransportPathChanged(clean)
        }
    }

    fun collectChannelStats(): WebRtcChannelStats {
        val buffered = LongArray(3) { idx ->
            runCatching { videoChannels[idx]?.bufferedAmount() ?: 0L }.getOrDefault(0L)
        }
        val drops = LongArray(3) { idx -> videoSendDrops[idx].get() }
        val audioBuf = runCatching { audioChannel?.bufferedAmount() ?: 0L }.getOrDefault(0L)
        return WebRtcChannelStats(
            videoBufferedBytes = buffered,
            videoSendDrops = drops,
            audioBufferedBytes = audioBuf,
            audioSendDrops = audioSendDrops.get(),
        )
    }

    fun hasNegotiation(id: String): Boolean = negotiation?.id == id

    private val sentFrames = AtomicLongArray(3)
    private val sentAt = AtomicLongArray(3)
    fun sentCount(slot: Int) = sentFrames.get(slot)
    fun lastSentMs(slot: Int) = sentAt.get(slot)
    @Volatile var diagnosticNegotiation = "-"
        private set

    fun sessionProtocol() = synchronized(candidateLock) {
        negotiation?.takeIf { remoteDescriptionSet && !it.failed }?.protocol
    }

    fun startOffer(iceRestart: Boolean, negotiationId: String?, local: Boolean, protocol: WireNegotiation.Selection) {
        ensureFactory()
        diagnosticNegotiation = negotiationId?.take(8) ?: "-"
        val attempt = OfferAttempt(negotiationId, protocol)
        val current = peerConnection
        val wifiSnap = networkGuard.refresh()
        DiagnosticLogStore.info(
            "RTC",
            "startOffer",
            mapOf(
                "iceRestart" to iceRestart,
                "negId" to (negotiationId?.take(8) ?: "-"),
                "wifi" to wifiSnap.wifiConnected,
                "vpn" to wifiSnap.vpnActive,
                "vpnBlocksBind" to wifiSnap.vpnBlocksWifiBind,
                "iface" to (wifiSnap.interfaceName ?: "-"),
                "ip" to (wifiSnap.wifiIp ?: "-"),
                "prefix" to wifiSnap.prefixLength,
                "links" to wifiSnap.links.joinToString(",") { "${it.address.hostAddress}/${it.prefix}" },
            ),
        )
        localUdpCandidateCount.set(0)

        if (iceRestart && current != null && current.signalingState() == PeerConnection.SignalingState.STABLE) {
            attempt.local = local
            synchronized(candidateLock) {
                negotiation = attempt
                remoteDescriptionSet = false
                pendingRemoteCandidates.clear()
            }
            val gen = sessionGen.get()
            mismatchEmittedForGen.set(-1L)
            scheduleLanConnectWatchdog(gen, attempt)
            val constraints = MediaConstraints().apply {
                mandatory.add(MediaConstraints.KeyValuePair("IceRestart", "true"))
            }
            createAndSendOffer(current, constraints, attempt)
            return
        }

        close()
        negotiation = attempt

        val gen = sessionGen.incrementAndGet()
        peerConnState = PeerConnection.PeerConnectionState.NEW
        iceConnState = PeerConnection.IceConnectionState.NEW
        hasEverConnected = false
        transportPath = "unknown"
        observedRemoteHostIps.clear()
        sawRemoteMdnsCandidate = false
        mismatchEmittedForGen.set(-1L)
        videoSendQueues = Array(3) { VideoSendQueue() }
        for (i in 0 until 3) {
            slotAwaitingIdr[i].set(false)
            videoSendDrops[i].set(0L)
            lastSlotIdrReqMs.set(i, 0L)
        }
        audioSendDrops.set(0L)
        listener.onTransportPathChanged("unknown")

        // Pure car-hotspot LAN WebRTC: empty iceServers (zero TURN, zero STUN), ICE-TCP passive enabled
        val rtcConfig = PeerConnection.RTCConfiguration(emptyList()).apply {
            sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN
            bundlePolicy = PeerConnection.BundlePolicy.MAXBUNDLE
            rtcpMuxPolicy = PeerConnection.RtcpMuxPolicy.REQUIRE
            iceTransportsType = PeerConnection.IceTransportsType.ALL
            tcpCandidatePolicy = PeerConnection.TcpCandidatePolicy.ENABLED
            continualGatheringPolicy = PeerConnection.ContinualGatheringPolicy.GATHER_CONTINUALLY
            iceCandidatePoolSize = 0
        }

        val pc = factory!!.createPeerConnection(rtcConfig, object : PeerConnection.Observer {
            override fun onSignalingChange(state: PeerConnection.SignalingState?) {}
            override fun onIceConnectionChange(state: PeerConnection.IceConnectionState?) {
                if (sessionGen.get() != gen) return
                Log.i(TAG, "onIceConnectionChange: $state")
                DiagnosticLogStore.info("ICE", "iceConnectionChange=$state", mapOf("pc" to peerConnState.name))
                if (state != null) iceConnState = state
                handleStateTransition(gen)
            }
            override fun onIceConnectionReceivingChange(receiving: Boolean) {}
            override fun onIceGatheringChange(state: PeerConnection.IceGatheringState?) {
                if (sessionGen.get() != gen) return
                DiagnosticLogStore.info("ICE", "iceGatheringChange=$state")
            }
            override fun onIceCandidate(candidate: IceCandidate) {
                if (sessionGen.get() != gen) return
                val parsed = WebRtcSessionPolicy.parseIceCandidate(candidate.sdp)
                if (parsed?.protocol == "udp") {
                    localUdpCandidateCount.incrementAndGet()
                }
                val wifi = networkGuard.snapshot.value.let { snap ->
                    if (snap.wifiConnected && snap.links.isNotEmpty()) snap else networkGuard.refresh()
                }
                if (!wifi.wifiConnected) {
                    Log.d(TAG, "Dropped outbound candidate while Wi-Fi is disconnected: ${candidate.sdp}")
                    DiagnosticLogStore.warn("ICE", "drop local cand (wifi=false)", mapOf("sdp" to candidate.sdp))
                    return
                }
                val allowed = wifi.allowsCandidate(candidate.sdp, local = true)
                if (!allowed) {
                    Log.d(TAG, "Filtered outbound non-Wi-Fi/non-host candidate: ${candidate.sdp}")
                    DiagnosticLogStore.info("ICE", "drop local cand (non-wifi)", mapOf("sdp" to candidate.sdp))
                    return
                }
                DiagnosticLogStore.info("ICE", "local cand ok", mapOf("sdp" to candidate.sdp))
                synchronized(candidateLock) {
                    if (sessionGen.get() != gen) return
                    val active = negotiation ?: return
                    if (active.failed) return
                    if (active.offerSent) {
                        sendLocalCandidate(candidate, active)
                    } else {
                        active.localCandidates.add(candidate)
                    }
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
                DiagnosticLogStore.info("RTC", "connectionChange=$newState", mapOf("ice" to iceConnState.name))
                if (newState != null) peerConnState = newState
                handleStateTransition(gen)
            }
        }) ?: run {
            failNegotiation(attempt, "无法创建手机端 WebRTC 连接，请重试")
            return
        }

        peerConnection = pc

        // 1. Ordered reliable control channel (`nc.control`), raw UTF-8 JSON per SCTP message
        val ctrlInit = DataChannel.Init().apply { ordered = true }
        controlChannel = pc.createDataChannel(DataChannels.CONTROL, ctrlInit).also { dc ->
            dc.registerObserver(object : DataChannel.Observer {
                override fun onBufferedAmountChange(previousAmount: Long) {}
                override fun onStateChange() {
                    if (sessionGen.get() != gen) return
                    val st = dc.state()
                    Log.i(TAG, "${DataChannels.CONTROL} state=$st")
                    DiagnosticLogStore.info("DC", "${DataChannels.CONTROL}=$st")
                    if (st == DataChannel.State.OPEN) {
                        checkChannelsReady()
                    } else if (st == DataChannel.State.CLOSED && hasEverConnected) {
                        val delayMs = WebRtcSessionPolicy.computeFailureWatchdogDelayMs(
                            WebRtcSessionPolicy.DataPlaneSeverity.CHANNEL_CLOSED,
                            signaling.isConnected(),
                        )
                        scheduleFailureWatchdog(gen, delayMs, "投屏控制通道已关闭且无法恢复")
                    }
                }

                override fun onMessage(buffer: DataChannel.Buffer) {
                    if (sessionGen.get() != gen) return
                    val bytes = ByteArray(buffer.data.remaining())
                    buffer.data.get(bytes)
                    try {
                        val json = JSONObject(String(bytes, Charsets.UTF_8))
                        listener.onControlMessage(json)
                    } catch (t: Throwable) {
                        Log.w(TAG, "Malformed JSON on ${DataChannels.CONTROL}: ${t.message}")
                    }
                }
            })
        }

        // 2. Per-slot ordered PR-SCTP video channels (`nc.video.0..2`, maxRetransmits = 1)
        for (slot in 0 until 3) {
            val vidInit = DataChannel.Init().apply {
                ordered = true
                maxRetransmits = 1
                maxRetransmitTimeMs = -1
            }
            videoChannels[slot] = pc.createDataChannel(DataChannels.VIDEO[slot], vidInit)
        }
        videoChannels[0]?.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previousAmount: Long) {}
            override fun onMessage(buffer: DataChannel.Buffer) {}
            override fun onStateChange() {
                if (sessionGen.get() == gen) checkChannelsReady()
            }
        })

        // 3. Ordered PR-SCTP audio channel (`nc.audio`, maxRetransmits = 1)
        val audInit = DataChannel.Init().apply {
            ordered = true
            maxRetransmits = 1
            maxRetransmitTimeMs = -1
        }
        audioChannel = pc.createDataChannel(DataChannels.AUDIO, audInit)

        scheduleLanConnectWatchdog(gen, attempt)
        createAndSendOffer(pc, MediaConstraints(), attempt)
    }

    fun handleRemoteAnswer(sdp: String, negotiationId: String?, wireVersion: Any?) {
        val pc = peerConnection ?: return
        val gen = sessionGen.get()
        val attempt = synchronized(candidateLock) {
            val current = negotiation ?: return
            if (current.id != negotiationId || !current.offerSent || current.failed || current.answerReceived) return
            current.answerReceived = true
            current
        }
        if (!attempt.protocol.acceptsAnswer(wireVersion)) {
            rejectProtocol(attempt.id, attempt.local)
            if (attempt.id != null) listener.onProtocolMismatch(attempt.id)
            else listener.onDataPlaneFailed(WireNegotiation.INCOMPATIBLE)
            return
        }
        val filteredAnswer = WebRtcSessionPolicy.filterSdpCandidates(sdp, ::isRemoteHotspotCandidate)
        val totalCands = sdp.lineSequence().count { it.startsWith("a=candidate:", ignoreCase = true) }
        val keptCands = filteredAnswer.lineSequence().count { it.startsWith("a=candidate:", ignoreCase = true) }
        DiagnosticLogStore.info(
            "RTC",
            "handleRemoteAnswer",
            mapOf("negId" to (negotiationId?.take(8) ?: "-"), "totalCands" to totalCands, "keptCands" to keptCands),
        )
        pc.setRemoteDescription(
            object : SimpleSdpObserver() {
                override fun onSetSuccess() {
                    val toFlush: List<IceCandidate>
                    synchronized(candidateLock) {
                        if (sessionGen.get() != gen || negotiation !== attempt || attempt.failed) return
                        remoteDescriptionSet = true
                        DiagnosticLogStore.info("PROTOCOL", "answer accepted",
                            attempt.protocol.diagnostics() + ("negId" to attempt.id?.take(8)))
                        toFlush = pendingRemoteCandidates.toList()
                        pendingRemoteCandidates.clear()
                    }
                    DiagnosticLogStore.info("RTC", "remoteAnswer applied", mapOf("flushRemoteCands" to toFlush.size))
                    for (cand in toFlush) {
                        pc.addIceCandidate(cand)
                    }
                    checkChannelsReady()
                }
                override fun onSetFailure(err: String?) {
                    Log.w(TAG, "Failed to apply Answer: $err")
                    DiagnosticLogStore.error("RTC", "setRemoteDescription failed", mapOf("err" to (err ?: "-")))
                    failNegotiation(attempt, "手机无法应用网页的连接应答，请重试")
                }
            },
            SessionDescription(
                SessionDescription.Type.ANSWER,
                filteredAnswer,
            ),
        )
    }

    fun addRemoteCandidate(sdpMid: String?, sdpMLineIndex: Int, candidateSdp: String, negotiationId: String? = null) {
        val attempt = negotiation ?: return
        if (attempt.id != negotiationId) return
        val hostAddr = WebRtcSessionPolicy.parseHostCandidateIp(candidateSdp) ?: return
        if (WebRtcSessionPolicy.isMdnsHostname(hostAddr)) {
            sawRemoteMdnsCandidate = true
        } else if (WebRtcSessionPolicy.parseIpv4ToInt(hostAddr) != null) {
            observedRemoteHostIps.add(hostAddr)
        }

        if (!isRemoteHotspotCandidate(candidateSdp)) {
            Log.d(TAG, "Filtered inbound non-LAN host candidate: $candidateSdp")
            DiagnosticLogStore.warn("ICE", "drop remote cand", mapOf("host" to hostAddr, "sdp" to candidateSdp))
            return
        }

        val cand = IceCandidate(sdpMid, sdpMLineIndex, candidateSdp)
        val pc = synchronized(candidateLock) {
            if (negotiation !== attempt || attempt.failed) return
            val current = peerConnection
            if (current == null || !remoteDescriptionSet) {
                pendingRemoteCandidates.add(cand)
                DiagnosticLogStore.info("ICE", "queue remote cand", mapOf("host" to hostAddr, "sdp" to candidateSdp))
                return
            }
            current
        }
        DiagnosticLogStore.info("ICE", "add remote cand", mapOf("host" to hostAddr, "sdp" to candidateSdp))
        pc.addIceCandidate(cand)
    }

    private fun isRemoteHotspotCandidate(candidateSdp: String): Boolean {
        return networkGuard.snapshot.value.allowsCandidate(candidateSdp, local = false)
    }

    /**
     * Chunks raw Annex-B H.264 bytes into 16 B `"NV"` chunks (4 KB) and transmits over
     * `nc.video.<slotIndex>` with per-slot bufferedAmount shedding, `dc.send()` verification,
     * single-slot IDR recovery, and IDR micro-pacing on a dedicated video-send executor.
     */
    fun sendVideoFrame(
        slotIndex: Int,
        frameSeq: Int,
        ptsUs: Long,
        videoFlags: Int,
        h264: ByteArray,
    ) {
        if (slotIndex !in 0..2) return
        val gen = sessionGen.get()
        val queue = videoSendQueues[slotIndex]
        val dc = videoChannels[slotIndex] ?: return
        if (dc.state() != DataChannel.State.OPEN) return

        val isKey = (videoFlags and VideoFlags.KEYFRAME) != 0
        val isConfig = (videoFlags and VideoFlags.CODEC_CONFIG) != 0
        val isKeyOrConfig = isKey || isConfig

        // Early drop P-frames while awaiting IDR (when no IDR is queued ahead or backlog is full)
        val queuedCount = queue.pending.getAndIncrement()
        if (queuedCount >= MAX_PENDING_VIDEO_TASKS_PER_SLOT) {
            queue.pending.decrementAndGet()
            triggerVideoSlotShed(slotIndex, "executor backlog ($queuedCount)")
            return
        }
        try {
            videoSendExecutors[slotIndex].execute {
                try {
                    if (sessionGen.get() != gen) return@execute
                    val activeDc = videoChannels[slotIndex] ?: return@execute
                    if (activeDc.state() != DataChannel.State.OPEN) return@execute

                    val previousSeq = queue.lastSentSeq
                    val gap = previousSeq != null && frameSeq != ((previousSeq + 1) and 0xFFFF)
                    if (!isKeyOrConfig && (previousSeq == null || gap || slotAwaitingIdr[slotIndex].get())) {
                        triggerVideoSlotShed(slotIndex, "waiting for keyframe after a sequence gap")
                        return@execute
                    }

                    val buffered = activeDc.bufferedAmount()
                    val limit = WebRtcSessionPolicy.computeEffectiveVideoBufferedLimit(
                        isKeyOrConfig = isKeyOrConfig,
                        nowElapsedMs = SystemClock.elapsedRealtime(),
                        lastIdrSentElapsedMs = queue.lastIdrSentElapsedMs,
                        lastIdrBytes = queue.lastIdrBytes,
                        basePFrameLimit = VIDEO_PFRAME_BUFFERED_LIMIT,
                        idrLimit = VIDEO_IDR_BUFFERED_LIMIT,
                        idrDrainGraceMs = IDR_DRAIN_GRACE_MS,
                    )
                    if (buffered > limit) {
                        triggerVideoSlotShed(
                            slotIndex,
                            "bufferedAmount=${buffered / 1024}KB > ${limit / 1024}KB",
                        )
                        return@execute
                    }

                    val chunks = CastmanProtocol.encodeVideoChunks(
                        slotIndex = slotIndex,
                        frameSeq = frameSeq,
                        ptsUs = ptsUs,
                        flags = videoFlags,
                        h264 = h264,
                        maxChunkBytes = CastmanProtocol.DEFAULT_VIDEO_CHUNK_BYTES,
                    )

                    val paceIdr = isKey && chunks.size > IDR_PACING_CHUNK_THRESHOLD
                    for (idx in chunks.indices) {
                        if (sessionGen.get() != gen || activeDc.state() != DataChannel.State.OPEN) return@execute
                        val sent = activeDc.send(DataChannel.Buffer(ByteBuffer.wrap(chunks[idx]), true))
                        if (!sent) {
                            triggerVideoSlotShed(slotIndex, "dc.send() returned false at chunk $idx/${chunks.size}")
                            return@execute
                        }
                        if (paceIdr && ((idx + 1) % IDR_PACING_BURST_CHUNKS == 0) && (idx + 1 < chunks.size)) {
                            LockSupport.parkNanos(IDR_PACING_PAUSE_NANOS)
                        }
                    }
                    if (!isConfig || isKey) {
                        val now = SystemClock.elapsedRealtime()
                        val previous = sentAt.getAndSet(slotIndex, now)
                        if (previousSeq != null && previous > 0 && now - previous >= 4000) {
                            DiagnosticLogStore.info("VIDEO", "first send after gap", mapOf(
                                "slot" to slotIndex, "negId" to diagnosticNegotiation,
                                "gapMs" to now - previous, "keyframe" to isKey,
                            ))
                        }
                        sentFrames.incrementAndGet(slotIndex)
                    }
                    queue.lastSentSeq = frameSeq
                    if (isKey) {
                        queue.lastIdrBytes = h264.size.toLong()
                        queue.lastIdrSentElapsedMs = SystemClock.elapsedRealtime()
                        slotAwaitingIdr[slotIndex].set(false)
                    }
                    if (isConfig && !isKey && (previousSeq == null || gap)) {
                        slotAwaitingIdr[slotIndex].set(true)
                    }
                } catch (t: Throwable) {
                    if (sessionGen.get() == gen) {
                        triggerVideoSlotShed(slotIndex, "send exception: ${t.message}")
                    }
                } finally {
                    queue.pending.decrementAndGet()
                }
            }
        } catch (_: Throwable) {
            queue.pending.decrementAndGet()
        }
    }

    /**
     * Wraps one RFC-6716 Opus frame in the 12 B `"NA"` header and sends immediately over `nc.audio`.
     */
    fun sendAudioPacket(
        audioSeq: Int,
        ptsUs: Long,
        audioFlags: Int,
        opusBytes: ByteArray,
    ) {
        val dc = audioChannel ?: return
        try {
            if (dc.state() != DataChannel.State.OPEN) return
            if (dc.bufferedAmount() > AUDIO_BUFFERED_LIMIT) {
                audioSendDrops.incrementAndGet()
                return
            }
            val packet = CastmanProtocol.encodeAudioPacket(
                audioSeq = audioSeq,
                ptsUs = ptsUs,
                flags = audioFlags,
                opusBytes = opusBytes,
            )
            val sent = dc.send(DataChannel.Buffer(ByteBuffer.wrap(packet), true))
            if (!sent) {
                audioSendDrops.incrementAndGet()
            }
        } catch (_: Throwable) {
            audioSendDrops.incrementAndGet()
        }
    }

    /**
     * Sends a raw UTF-8 JSON control message over `nc.control` (no binary envelope/checksum).
     */
    fun sendControlJson(json: JSONObject): Boolean {
        val dc = controlChannel ?: return false
        return try {
            if (dc.state() != DataChannel.State.OPEN) return false
            val bytes = json.toString().toByteArray(Charsets.UTF_8)
            dc.send(DataChannel.Buffer(ByteBuffer.wrap(bytes), false))
        } catch (_: Throwable) {
            false
        }
    }

    fun close() {
        sessionGen.incrementAndGet()
        cancelLanConnectWatchdog()
        cancelFailureWatchdog()
        synchronized(candidateLock) {
            negotiation = null
            remoteDescriptionSet = false
            pendingRemoteCandidates.clear()
        }
        observedRemoteHostIps.clear()
        sawRemoteMdnsCandidate = false
        try { controlChannel?.close() } catch (_: Throwable) {}
        for (i in 0 until 3) {
            try { videoChannels[i]?.close() } catch (_: Throwable) {}
            videoChannels[i] = null
            slotAwaitingIdr[i].set(false)
            lastSlotIdrReqMs.set(i, 0L)
        }
        try { audioChannel?.close() } catch (_: Throwable) {}
        try { peerConnection?.close() } catch (_: Throwable) {}
        controlChannel = null
        audioChannel = null
        peerConnection = null
        peerConnState = PeerConnection.PeerConnectionState.NEW
        iceConnState = PeerConnection.IceConnectionState.NEW
        hasEverConnected = false
        transportPath = "unknown"
    }

    fun shutdown() {
        close()
        watchdogExecutor.shutdownNow()
        videoSendExecutors.forEach { it.shutdownNow() }
    }

    private fun triggerVideoSlotShed(slotIndex: Int, reason: String) {
        val totalDrops = videoSendDrops[slotIndex].incrementAndGet()
        val firstTransition = slotAwaitingIdr[slotIndex].compareAndSet(false, true)
        val now = System.currentTimeMillis()
        if (now - lastSlotWarnMs[slotIndex] >= 2_000L) {
            lastSlotWarnMs[slotIndex] = now
            Log.w(TAG, "Slot $slotIndex shed frame ($reason); requesting single-slot IDR (sendDrops=$totalDrops)")
        }
        val prevIdrMs = lastSlotIdrReqMs.get(slotIndex)
        if ((firstTransition || now - prevIdrMs >= SLOT_IDR_COOLDOWN_MS) &&
            lastSlotIdrReqMs.compareAndSet(slotIndex, prevIdrMs, now)
        ) {
            listener.onRequestKeyFrame(slotIndex)
        }
    }

    private fun handleStateTransition(gen: Long) {
        if (sessionGen.get() != gen) return
        val effective = WebRtcSessionPolicy.resolveEffectiveState(
            peerConnState.name,
            iceConnState.name,
        )
        if (effective == "CONNECTED") {
            if (!checkChannelsReady() && !hasEverConnected) listener.onConnectionState("CONNECTING")
        } else {
            listener.onConnectionState(effective)
        }

        when (effective) {
            "CONNECTED" -> {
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
                    scheduleFailureWatchdog(gen, delayMs, "热点直连数据通道长时间断开且无法恢复")
                }
            }
            "FAILED" -> {
                captureIceStatsSnapshot("state_failed")
                if (!hasEverConnected) {
                    emitNetworkMismatchOnce(gen)
                }
                val delayMs = WebRtcSessionPolicy.computeFailureWatchdogDelayMs(
                    WebRtcSessionPolicy.DataPlaneSeverity.FAILED,
                    signaling.isConnected(),
                )
                scheduleFailureWatchdog(gen, delayMs, "热点局域网直连失败，请确认手机已连接车机 Wi-Fi 热点")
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

    private fun checkChannelsReady(): Boolean {
        if (!remoteDescriptionSet ||
            controlChannel?.state() != DataChannel.State.OPEN ||
            videoChannels[0]?.state() != DataChannel.State.OPEN ||
            currentDisplayState() != "CONNECTED"
        ) return false
        if (!hasEverConnected) {
            if (sessionProtocol()?.supports("lan_signal") == true) {
                sendControlJson(JSONObject().put("cmd", NcCmd.LAN_SIGNAL))
            }
            DiagnosticLogStore.info("RTC", "channels ready (CONNECTED)")
            captureIceStatsSnapshot("connected")
        }
        hasEverConnected = true
        cancelLanConnectWatchdog()
        cancelFailureWatchdog()
        listener.onConnectionState("CONNECTED")
        return true
    }

    private fun scheduleLanConnectWatchdog(gen: Long, attempt: OfferAttempt) {
        synchronized(watchdogLock) {
            lanConnectWatchdogTask?.cancel(false)
            lanConnectWatchdogTask = try {
                watchdogExecutor.schedule({
                    if (sessionGen.get() != gen || negotiation !== attempt) return@schedule
                    when (
                        WebRtcSessionPolicy.classifyLanWatchdogTimeout(
                            channelsReady = checkChannelsReady(),
                            effectiveState = currentDisplayState(),
                            remoteDescriptionSet = remoteDescriptionSet,
                        )
                    ) {
                        WebRtcSessionPolicy.LanWatchdogAction.ALREADY_CONNECTED -> return@schedule
                        WebRtcSessionPolicy.LanWatchdogAction.DATA_CHANNEL_TIMEOUT -> {
                            captureIceStatsSnapshot("lan_watchdog_10s")
                            DiagnosticLogStore.error("RTC", "watchdog: ICE connected but DataChannel not open")
                            failNegotiation(attempt, "热点已连通，但手机投屏数据通道没有打开")
                        }
                        WebRtcSessionPolicy.LanWatchdogAction.SIGNALING_ANSWER_TIMEOUT -> {
                            DiagnosticLogStore.warn(
                                "SIG",
                                "watchdog: no remote answer within 10s",
                                mapOf(
                                    "negId" to (attempt.id?.take(8) ?: "-"),
                                    "signalingConnected" to signaling.isConnected(),
                                ),
                            )
                            failNegotiation(
                                attempt,
                                "未收到车机连接应答，信令链路可能阻塞，正在刷新信令…",
                                notifyRemote = false,
                            )
                            close()
                            signaling.refreshStandbySocket()
                        }
                        WebRtcSessionPolicy.LanWatchdogAction.NETWORK_MISMATCH -> {
                            captureIceStatsSnapshot("lan_watchdog_10s")
                            emitNetworkMismatchOnce(gen)
                        }
                    }
                }, WebRtcSessionPolicy.LAN_CONNECT_WATCHDOG_MS, TimeUnit.MILLISECONDS)
            } catch (_: Throwable) {
                null
            }
        }
    }

    private fun cancelLanConnectWatchdog() {
        synchronized(watchdogLock) {
            lanConnectWatchdogTask?.cancel(false)
            lanConnectWatchdogTask = null
        }
    }

    private fun emitNetworkMismatchOnce(gen: Long) {
        val attempt = negotiation ?: return
        if (sessionGen.get() != gen) return
        if (mismatchEmittedForGen.getAndSet(gen) == gen) {
            return
        }
        val wifi = networkGuard.refresh()
        val remoteIps = synchronized(observedRemoteHostIps) { observedRemoteHostIps.toList() }
        val diagnosis = HotspotNetworkGuard.diagnoseNetworkMismatch(
            phoneSnapshot = wifi,
            remoteHostIps = remoteIps,
            sawMdnsCandidate = sawRemoteMdnsCandidate,
            localUdpCandidateCount = localUdpCandidateCount.get(),
        )
        if (sessionGen.get() != gen || negotiation !== attempt) return
        Log.w(TAG, "Hotspot LAN mismatch: reason=${diagnosis.reason} phoneIp=${diagnosis.phoneWifiIp} carIp=${diagnosis.carHostIp}")
        DiagnosticLogStore.warn(
            "RTC",
            "network.mismatch=${diagnosis.reason}",
            mapOf(
                "phoneIp" to (diagnosis.phoneWifiIp ?: "-"),
                "carIp" to (diagnosis.carHostIp ?: "-"),
                "remoteIps" to remoteIps.joinToString(","),
                "mdns" to sawRemoteMdnsCandidate,
            ),
        )
        signaling.sendCommand(
            "network.mismatch",
            JSONObject().apply {
                put("reason", diagnosis.reason)
                if (!diagnosis.phoneWifiIp.isNullOrBlank()) put("phoneWifiIp", diagnosis.phoneWifiIp)
                if (!diagnosis.carHostIp.isNullOrBlank()) put("carHostIp", diagnosis.carHostIp)
                put("detail", diagnosis.detail)
            }, attempt.id,
        )
        listener.onNetworkMismatch(diagnosis)
    }

    private fun scheduleFailureWatchdog(gen: Long, delayMs: Long, reason: String) {
        synchronized(watchdogLock) {
            if (sessionGen.get() != gen) return
            val newDeadline = System.currentTimeMillis() + delayMs
            if (failureWatchdogTask != null && failureWatchdogDeadlineMs > 0L && failureWatchdogDeadlineMs <= newDeadline) {
                return
            }
            failureWatchdogTask?.cancel(false)
            failureWatchdogDeadlineMs = newDeadline
            failureWatchdogTask = try {
                watchdogExecutor.schedule({
                    if (sessionGen.get() != gen) return@schedule
                    synchronized(watchdogLock) {
                        failureWatchdogTask = null
                        failureWatchdogDeadlineMs = 0L
                    }
                    if (isTransportHealthy()) return@schedule
                    Log.w(TAG, "Data plane unrecoverable: $reason")
                    listener.onDataPlaneFailed(reason)
                }, delayMs, TimeUnit.MILLISECONDS)
            } catch (_: Throwable) {
                failureWatchdogDeadlineMs = 0L
                null
            }
        }
    }

    private fun cancelFailureWatchdog() {
        synchronized(watchdogLock) {
            failureWatchdogTask?.cancel(false)
            failureWatchdogTask = null
            failureWatchdogDeadlineMs = 0L
        }
    }

    fun captureIceStatsSnapshot(reason: String) {
        val pc = peerConnection ?: return
        try {
            pc.getStats(RTCStatsCollectorCallback { report ->
                val statsMap = report?.statsMap ?: return@RTCStatsCollectorCallback
                val pairSummaries = mutableListOf<String>()
                for (stat in statsMap.values) {
                    if (stat.type != "candidate-pair") continue
                    val m = stat.members
                    val local = statsMap[m["localCandidateId"]?.toString()]?.members
                    val remote = statsMap[m["remoteCandidateId"]?.toString()]?.members
                    fun fmt(c: Map<String, Any>?): String {
                        if (c == null) return "?"
                        val t = c["candidateType"] ?: "?"
                        val p = c["protocol"] ?: "?"
                        val ip = c["address"] ?: c["ip"] ?: "?"
                        val port = c["port"] ?: "?"
                        return "$t:$p $ip:$port"
                    }
                    val st = m["state"] ?: "?"
                    val nom = m["nominated"] == true
                    val reqS = m["requestsSent"] ?: 0
                    val respR = m["responsesReceived"] ?: 0
                    val reqR = m["requestsReceived"] ?: 0
                    val respS = m["responsesSent"] ?: 0
                    pairSummaries.add(
                        "${fmt(local)} <-> ${fmt(remote)} [$st${if (nom) "*" else ""} tx=$reqS/$respR rx=$reqR/$respS]",
                    )
                }
                DiagnosticLogStore.info(
                    "ICE_STATS",
                    "pairs($reason) count=${pairSummaries.size}",
                    mapOf("pairs" to pairSummaries.take(25).joinToString(" ; ")),
                )
            })
        } catch (t: Throwable) {
            DiagnosticLogStore.warn("ICE_STATS", "getStats failed($reason)", mapOf("err" to (t.message ?: "-")))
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
                val protocol = (localMembers?.get("protocol") ?: remoteMembers?.get("protocol"))?.toString() ?: "udp"

                val path = WebRtcSessionPolicy.classifyTransportPath(
                    localType = localType,
                    remoteType = remoteType,
                    localIp = localIp,
                    remoteIp = remoteIp,
                    protocol = protocol,
                )
                if (path != "unknown") {
                    updateTransportPath(path)
                }
            })
        } catch (_: Throwable) {
        }
    }

    private fun sendLanSignal(attempt: OfferAttempt, signal: JSONObject): Boolean =
        attempt.local && sendControlJson(
            JSONObject().put("cmd", NcCmd.LAN_SIGNAL)
                .put("signal", signal.put("negotiationId", attempt.id)),
        )

    private fun sendLocalCandidate(candidate: IceCandidate, attempt: OfferAttempt) {
        val ufrag = CANDIDATE_UFRAG.find(candidate.sdp)?.groupValues?.get(1)
        if (ufrag != null && attempt.localIceUfrags.isNotEmpty() && ufrag !in attempt.localIceUfrags) return
        if (!sendLanSignal(attempt, JSONObject().put("type", "candidate")
                .put("candidate", candidate.sdp).put("sdpMid", candidate.sdpMid)
                .put("sdpMLineIndex", candidate.sdpMLineIndex))) {
            signaling.sendCandidate(candidate.sdp, candidate.sdpMid, candidate.sdpMLineIndex, attempt.id)
        }
    }

    fun rejectProtocol(id: String?, local: Boolean) {
        val payload = JSONObject().put("reason", "protocol_mismatch").put("detail", WireNegotiation.INCOMPATIBLE)
        if (local) {
            val signal = JSONObject().put("type", "command").put("cmdType", "session.unavailable")
                .put("negotiationId", id).put("payload", payload)
            sendControlJson(JSONObject().put("cmd", NcCmd.LAN_SIGNAL).put("signal", signal))
        }
        signaling.sendCommand("session.unavailable", payload, id)
    }

    private fun failNegotiation(attempt: OfferAttempt, detail: String, notifyRemote: Boolean = true) {
        synchronized(candidateLock) {
            if (negotiation !== attempt || attempt.failed) return
            attempt.failed = true
            attempt.localCandidates.clear()
        }
        cancelLanConnectWatchdog()
        Log.w(TAG, detail)
        if (notifyRemote) {
            signaling.sendCommand("session.unavailable", JSONObject().put("detail", detail), attempt.id)
        }
        listener.onNegotiationFailed(detail)
    }

    private fun createAndSendOffer(pc: PeerConnection, constraints: MediaConstraints, attempt: OfferAttempt) {
        val gen = sessionGen.get()
        pc.createOffer(object : SimpleSdpObserver() {
            override fun onCreateSuccess(sdp: SessionDescription) {
                if (sessionGen.get() != gen || negotiation !== attempt) return
                pc.setLocalDescription(object : SimpleSdpObserver() {
                    override fun onSetSuccess() {
                        val wifi = networkGuard.snapshot.value
                        val offer = WebRtcSessionPolicy.filterSdpCandidates(sdp.description) {
                            wifi.allowsCandidate(it, local = true)
                        }
                        val sent = synchronized(candidateLock) {
                            if (sessionGen.get() != gen || negotiation !== attempt || attempt.failed) return
                            attempt.localIceUfrags = SDP_ICE_UFRAG.findAll(offer).map { it.groupValues[1] }.toSet()
                            val protocol = attempt.protocol.offer()
                            val signal = JSONObject().put("type", "offer").put("sdp", offer).put("protocol", protocol)
                            (sendLanSignal(attempt, signal) ||
                                signaling.sendOffer(offer, attempt.id, protocol)).also { accepted ->
                                if (accepted) {
                                    attempt.offerSent = true
                                    attempt.localCandidates.forEach { sendLocalCandidate(it, attempt) }
                                    attempt.localCandidates.clear()
                                }
                            }
                        }
                        if (!sent) failNegotiation(attempt, "手机连接邀请发送失败，请等待信令重连后重试")
                    }
                    override fun onSetFailure(err: String?) {
                        Log.w(TAG, "Failed to apply local Offer: $err")
                        failNegotiation(attempt, "手机无法设置本地连接邀请，请重试")
                    }
                }, sdp)
            }
            override fun onCreateFailure(err: String?) {
                Log.w(TAG, "Failed to create Offer: $err")
                failNegotiation(attempt, "手机无法创建连接邀请，请重试")
            }
        }, constraints)
    }

    private fun ensureFactory() {
        if (!factoryInitialized) {
            NetworkMonitor.getInstance().setNetworkChangeDetectorFactory(::HotspotNetworkDetector)
            PeerConnectionFactory.initialize(
                PeerConnectionFactory.InitializationOptions.builder(context.applicationContext)
                    .createInitializationOptions(),
            )
            factoryInitialized = true
        }
        if (factory == null) {
            val options = PeerConnectionFactory.Options().apply {
                networkIgnoreMask = PeerConnectionFactory.Options.ADAPTER_TYPE_CELLULAR or
                    PeerConnectionFactory.Options.ADAPTER_TYPE_ETHERNET or
                    PeerConnectionFactory.Options.ADAPTER_TYPE_VPN or
                    PeerConnectionFactory.Options.ADAPTER_TYPE_LOOPBACK
            }
            factory = PeerConnectionFactory.builder()
                .setOptions(options)
                .createPeerConnectionFactory()
        }
    }

    private open class SimpleSdpObserver : SdpObserver {
        override fun onCreateSuccess(sdp: SessionDescription) {}
        override fun onSetSuccess() {}
        override fun onCreateFailure(err: String?) {}
        override fun onSetFailure(err: String?) {}
    }
}
