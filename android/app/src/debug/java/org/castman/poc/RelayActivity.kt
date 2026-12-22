package org.castman.poc

import android.app.Activity
import android.os.Bundle
import android.util.Log
import okhttp3.OkHttpClient
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import org.json.JSONObject
import org.webrtc.*
import java.io.File
import java.io.InputStream
import java.net.DatagramPacket
import java.net.InetAddress
import java.net.MulticastSocket
import java.net.NetworkInterface
import java.nio.ByteBuffer
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Isolated, single-use debug peer. Only SDP passes through adb. */
class RelayActivity : Activity() {
    private val worker = Executors.newSingleThreadExecutor()
    private val http = OkHttpClient.Builder().followRedirects(false).build()
    private val commands = ArrayBlockingQueue<String>(2)
    private val interactive by lazy { intent.getBooleanExtra("av", false) }
    private val gathered = CountDownLatch(1)
    private val opened = CountDownLatch(1)
    private val incoming = ArrayBlockingQueue<String>(1)
    @Volatile private var dc: DataChannel? = null
    private var peer: PeerConnection? = null
    private var factory: PeerConnectionFactory? = null
    private var stage = "init"

    override fun onCreate(state: Bundle?) {
        super.onCreate(state)
        worker.execute {
            try {
                connect()
                stage = "media"
                when (intent.getStringExtra("mode")) {
                    "fixture" -> {
                        val file = File(filesDir, "relay.mp4")
                        if (interactive) ranges("fixture", file, null)
                        else file.inputStream().use { stream(it, "fixture") }
                    }
                    "hls-fixture" -> {
                        val file = File(filesDir, "hls/index.m3u8")
                        HlsRelay(http, checkNotNull(dc), commands).run("hls-fixture", file, null)
                    }
                    "dlna" -> Renderer { incoming.offer(it) }.use {
                        text("waiting")
                        media(checkNotNull(incoming.poll(120, TimeUnit.SECONDS)))
                    }
                    "bili" -> {
                        stage = "Bili API"
                        val api = "https://api.bilibili.com/x/player/playurl?bvid=BV1xx411c7mD&cid=62131&qn=16&fnval=1&platform=html5"
                        val data = http.fetchMedia(api).use { JSONObject(it.body!!.string()).getJSONObject("data") }
                        val uri = data.getJSONArray("durl").getJSONObject(0).getString("url")
                        // Exercise the same receiver as a phone app without installing a third-party APK.
                        Renderer { incoming.offer(it) }.use { receiver ->
                            simulateCast(receiver.localDescriptionUrl(), uri)
                        }
                        val received = checkNotNull(incoming.poll())
                        check(received == uri)
                        media(received, "SSDP + SOAP · ")
                    }
                    else -> error("Unknown source")
                }
            } catch (e: Exception) {
                val failure = "$stage ${e.javaClass.simpleName}"
                Log.w("RelayPoC", failure)
                runCatching { text("error $failure") }
            }
        }
    }

    private fun simulateCast(expected: String, uri: String) {
        stage = "SSDP"
        val search = ("M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\n" +
            "MAN: \"ssdp:discover\"\r\nMX: 1\r\nST: urn:schemas-upnp-org:device:MediaRenderer:1\r\n\r\n").toByteArray()
        MulticastSocket().use { socket ->
            socket.networkInterface = NetworkInterface.getByName("wlan0")
            socket.soTimeout = 3000
            socket.timeToLive = 0
            socket.send(DatagramPacket(search, search.size, InetAddress.getByName("239.255.255.250"), 1900))
            val packet = DatagramPacket(ByteArray(4096), 4096)
            socket.receive(packet)
            check(String(packet.data, 0, packet.length).contains("LOCATION: $expected\r\n"))
        }
        stage = "SOAP"
        http.newCall(Request.Builder().url(expected).build()).execute().use {
            check(it.isSuccessful && it.body!!.string().contains("CastMan PoC"))
        }
        val soap = """<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>
            <u:SetAVTransportURI xmlns:u="urn:schemas-upnp-org:service:AVTransport:1">
            <CurrentURI>${android.text.TextUtils.htmlEncode(uri)}</CurrentURI>
            </u:SetAVTransportURI></s:Body></s:Envelope>"""
        val request = Request.Builder().url(expected.substringBeforeLast('/') + "/AVTransport")
            .post(soap.toRequestBody("text/xml".toMediaType())).build()
        http.newCall(request).execute().use { check(it.isSuccessful) }
    }

    private fun media(uri: String, prefix: String = "") {
        stage = "CDN"
        val https = mediaUrl(uri)
        if (interactive) return ranges("$prefix${https.host}", null, https.toString())
        http.fetchMedia(https.toString()).use { response ->
            stream(response.body!!.byteStream(), "$prefix${https.host} HTTP ${response.code}")
        }
    }

    private fun ranges(name: String, file: File?, url: String?) {
        RangeRelay(http, checkNotNull(dc), commands).run(name, file, url)
    }

    private fun text(message: String) {
        check(dc!!.send(DataChannel.Buffer(ByteBuffer.wrap(message.toByteArray()), false)))
    }

    private fun stream(input: InputStream, source: String) {
        text("start $source")
        val chunk = ByteArray(16384)
        var total = 0
        while (true) {
            stage = "credit"
            check(commands.poll(60, TimeUnit.SECONDS) == "pull")
            stage = "stream"
            repeat(8) {
                val n = input.read(chunk)
                if (n < 0) {
                    text("end $total")
                    Log.i("RelayPoC", "sent=$total")
                    return
                }
                total += n
                check(total <= 64 * 1024 * 1024)
                check(dc!!.send(DataChannel.Buffer(ByteBuffer.wrap(chunk, 0, n), true)))
            }
            text("more $total")
        }
    }

    private fun connect() {
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(applicationContext).createInitializationOptions())
        val f = PeerConnectionFactory.builder().createPeerConnectionFactory()
        factory = f
        val pc = checkNotNull(f.createPeerConnection(PeerConnection.RTCConfiguration(emptyList()), object : PeerConnection.Observer {
            override fun onIceGatheringChange(s: PeerConnection.IceGatheringState?) {
                if (s == PeerConnection.IceGatheringState.COMPLETE) gathered.countDown()
            }
            override fun onDataChannel(channel: DataChannel) {
                if (channel.label() != "poc.mp4") return
                dc = channel
                channel.registerObserver(object : DataChannel.Observer {
                    override fun onBufferedAmountChange(previous: Long) {}
                    override fun onStateChange() {
                        if (channel.state() == DataChannel.State.OPEN) opened.countDown()
                        if (channel.state() == DataChannel.State.CLOSED) commands.offer("close")
                    }
                    override fun onMessage(b: DataChannel.Buffer) {
                        if (!b.binary && b.data.remaining() <= 32) commands.offer(Charsets.UTF_8.decode(b.data).toString())
                    }
                })
                if (channel.state() == DataChannel.State.OPEN) opened.countDown()
            }
            override fun onSignalingChange(s: PeerConnection.SignalingState?) {}
            override fun onIceConnectionChange(s: PeerConnection.IceConnectionState?) {}
            override fun onIceConnectionReceivingChange(receiving: Boolean) {}
            override fun onIceCandidate(candidate: IceCandidate) {}
            override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>?) {}
            override fun onAddStream(stream: MediaStream?) {}
            override fun onRemoveStream(stream: MediaStream?) {}
            override fun onRenegotiationNeeded() {}
        }))
        peer = pc
        stage = "SDP"
        val offer = File(filesDir, "relay.offer")
        val remote = SessionDescription(SessionDescription.Type.OFFER, offer.readText())
        offer.delete()
        sdp { pc.setRemoteDescription(it, remote) }
        val answer = sdp { pc.createAnswer(it, MediaConstraints()) }
        sdp { pc.setLocalDescription(it, answer!!) }
        check(gathered.await(10, TimeUnit.SECONDS))
        val tmp = File(filesDir, "relay.tmp")
        tmp.writeText(pc.localDescription.description)
        check(tmp.renameTo(File(filesDir, "relay.answer")))
        stage = "ICE"
        check(opened.await(30, TimeUnit.SECONDS))
    }

    private fun sdp(start: (SdpObserver) -> Unit): SessionDescription? {
        val latch = CountDownLatch(1)
        var success = false
        var result: SessionDescription? = null
        start(object : SdpObserver {
            override fun onCreateSuccess(s: SessionDescription) { result = s; onSetSuccess() }
            override fun onSetSuccess() { success = true; latch.countDown() }
            override fun onCreateFailure(reason: String?) = latch.countDown()
            override fun onSetFailure(reason: String?) = latch.countDown()
        })
        check(latch.await(10, TimeUnit.SECONDS) && success)
        return result
    }

    override fun onDestroy() {
        http.dispatcher.cancelAll()
        commands.offer("close")
        worker.execute {
            dc?.unregisterObserver()
            peer?.dispose()
            factory?.dispose()
        }
        worker.shutdown()
        super.onDestroy()
    }
}
