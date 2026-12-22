import org.castman.poc.Renderer;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Standalone non-destructive real-device DLNA diagnostic probe.
 * Runs via `app_process` in /data/local/tmp without touching installed org.castman.
 */
public final class AppProbe {
    private static final String URN = "urn:schemas-upnp-org:";
    private static final AtomicInteger VOLUME = new AtomicInteger(100);
    private static final AtomicInteger MUTE = new AtomicInteger(0);
    private static final AtomicReference<String> TITLE = new AtomicReference<>("");

    public static void main(String[] args) throws Exception {
        boolean selfTest = Arrays.asList(args).contains("--self-test");
        Renderer renderer = new Renderer(
            uri -> inspectUri(uri),
            (action, value) -> handleAction(action, value)
        );
        renderer.setTrace(line -> System.out.println("[TRACE] " + line));
        try {
            System.out.println("READY location=" + renderer.localDescriptionUrl());
            if (selfTest) {
                runSelfTest(renderer);
                System.out.println("SELF_TEST_OK");
                return;
            }
            System.out.println("等待同机视频 App（哔哩哔哩 / 腾讯视频 / 爱奇艺 / 优酷）点击 TV 投屏至 CastMan PoC...");
            Thread.sleep(900_000);
        } catch (Throwable t) {
            t.printStackTrace(System.out);
            System.exit(1);
        } finally {
            renderer.close();
        }
    }

    private static String handleAction(String action, String value) {
        switch (action) {
            case "SetTitle":
                TITLE.set(value);
                System.out.println("[TITLE] " + value);
                return "";
            case "SetAVTransportURI":
                inspectUri(value);
                return "";
            case "GetVolume":
                return "<CurrentVolume>" + VOLUME.get() + "</CurrentVolume>";
            case "SetVolume":
                VOLUME.set(Math.max(0, Math.min(100, Integer.parseInt(value.trim()))));
                return "";
            case "GetMute":
                return "<CurrentMute>" + MUTE.get() + "</CurrentMute>";
            case "SetMute":
                MUTE.set("1".equals(value.trim()) || "true".equalsIgnoreCase(value.trim()) ? 1 : 0);
                return "";
            case "GetTransportInfo":
                return "<CurrentTransportState>STOPPED</CurrentTransportState>"
                    + "<CurrentTransportStatus>OK</CurrentTransportStatus><CurrentSpeed>1</CurrentSpeed>";
            case "GetPositionInfo":
                return "<Track>1</Track><TrackDuration>00:00:00</TrackDuration>"
                    + "<TrackMetaData/><TrackURI/><RelTime>00:00:00</RelTime><AbsTime>00:00:00</AbsTime>"
                    + "<RelCount>2147483647</RelCount><AbsCount>2147483647</AbsCount>";
            case "GetMediaInfo":
                return "<NrTracks>1</NrTracks><MediaDuration>00:00:00</MediaDuration>"
                    + "<CurrentURI/><CurrentURIMetaData/><NextURI/><NextURIMetaData/>"
                    + "<PlayMedium>NETWORK</PlayMedium><RecordMedium>NOT_IMPLEMENTED</RecordMedium><WriteStatus>NOT_IMPLEMENTED</WriteStatus>";
            case "GetCurrentTransportActions":
                return "<Actions>Play,Pause,Stop,Seek</Actions>";
            case "Play":
            case "Pause":
            case "Stop":
            case "Seek":
                return "";
            default:
                return null;
        }
    }

    private static void inspectUri(String uri) {
        new Thread(() -> {
            try {
                String current = uri;
                int redirects = 0;
                HttpURLConnection conn = null;
                while (true) {
                    URL url = new URL(current);
                    conn = (HttpURLConnection) url.openConnection();
                    conn.setConnectTimeout(6000);
                    conn.setReadTimeout(6000);
                    conn.setInstanceFollowRedirects(false);
                    conn.setRequestProperty("User-Agent", "CastMan-Probe/1.0 (Android)");
                    conn.setRequestProperty("Range", "bytes=0-4095");
                    conn.setRequestProperty("Accept-Encoding", "identity");
                    int code = conn.getResponseCode();
                    if ((code == 301 || code == 302 || code == 303 || code == 307 || code == 308) && redirects < 5) {
                        String loc = conn.getHeaderField("Location");
                        conn.disconnect();
                        if (loc == null || loc.isEmpty()) break;
                        current = new URL(url, loc).toString();
                        redirects++;
                        System.out.println("[MEDIA] redirect #" + redirects + " -> " + Renderer.redactUrl(current));
                        continue;
                    }
                    String ct = String.valueOf(conn.getHeaderField("Content-Type"));
                    String cr = String.valueOf(conn.getHeaderField("Content-Range"));
                    String ar = String.valueOf(conn.getHeaderField("Accept-Ranges"));
                    String cl = String.valueOf(conn.getHeaderField("Content-Length"));
                    byte[] head = new byte[4096];
                    int n = 0;
                    try (InputStream in = code < 400 ? conn.getInputStream() : conn.getErrorStream()) {
                        if (in != null) {
                            while (n < head.length) {
                                int r = in.read(head, n, head.length - n);
                                if (r < 0) break;
                                n += r;
                            }
                        }
                    }
                    String textHead = new String(head, 0, Math.min(n, 256), StandardCharsets.UTF_8).trim();
                    String kind = "OTHER";
                    if (textHead.startsWith("#EXTM3U") || ct.toLowerCase(Locale.ROOT).contains("mpegurl") || current.contains(".m3u8")) {
                        String full = new String(head, 0, n, StandardCharsets.UTF_8);
                        boolean master = full.contains("#EXT-X-STREAM-INF");
                        boolean enc = full.contains("#EXT-X-KEY") && !full.contains("METHOD=NONE");
                        kind = "HLS(" + (master ? "master" : "media") + (enc ? ",encrypted" : ",clear") + ")";
                    } else if (n >= 8 && head[4] == 'f' && head[5] == 't' && head[6] == 'y' && head[7] == 'p') {
                        String ascii = new String(head, 0, n, StandardCharsets.ISO_8859_1);
                        kind = ascii.contains("moov") ? "MP4(faststart)" : "MP4(trailing-or-large-moov)";
                    }
                    System.out.println("[MEDIA] url=" + Renderer.redactUrl(current)
                        + " code=" + code + " redirects=" + redirects
                        + " type=" + ct + " acceptRanges=" + ar
                        + " contentRange=" + cr + " contentLength=" + cl
                        + " kind=" + kind);
                    conn.disconnect();
                    break;
                }
            } catch (Exception e) {
                System.out.println("[MEDIA] error=" + e.getClass().getSimpleName() + ": " + e.getMessage());
            }
        }, "probe-media").start();
    }

    private static void runSelfTest(Renderer renderer) throws Exception {
        String devUrl = renderer.localDescriptionUrl();
        String base = devUrl.substring(0, devUrl.lastIndexOf('/'));
        NetworkInterface wifi = NetworkInterface.getByName("wlan0");
        byte[] query = ("M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\n"
            + "MX: 1\r\nST: urn:schemas-upnp-org:device:MediaRenderer:1\r\n\r\n").getBytes(StandardCharsets.US_ASCII);
        try (MulticastSocket s = new MulticastSocket()) {
            s.setNetworkInterface(wifi);
            s.setTimeToLive(0);
            s.setSoTimeout(2000);
            s.send(new DatagramPacket(query, query.length, InetAddress.getByName("239.255.255.250"), 1900));
            DatagramPacket p = new DatagramPacket(new byte[4096], 4096);
            s.receive(p);
            String ssdp = new String(p.getData(), 0, p.getLength(), StandardCharsets.US_ASCII);
            if (!ssdp.contains("LOCATION: " + devUrl + "\r\n")) throw new IOException("SSDP mismatch");
        }
        for (String path : new String[]{"/device.xml", "/AVTransport.xml", "/ConnectionManager.xml", "/RenderingControl.xml"}) {
            String xml = httpCall("GET", base + path, null, null);
            if (!xml.contains("<")) throw new IOException("Bad XML " + path);
        }
        String sub = httpCall("SUBSCRIBE", base + "/AVTransport/events", null, null);
        if (!sub.contains("SID:")) throw new IOException("Missing SID");
        String proto = soap(base + "/ConnectionManager", "ConnectionManager", "GetProtocolInfo", "");
        if (!proto.contains("application/vnd.apple.mpegurl")) throw new IOException("Missing HLS sink");
        soap(base + "/RenderingControl", "RenderingControl", "SetVolume", "<Channel>Master</Channel><DesiredVolume>42</DesiredVolume>");
        String vol = soap(base + "/RenderingControl", "RenderingControl", "GetVolume", "<Channel>Master</Channel>");
        if (!vol.contains("<CurrentVolume>42</CurrentVolume>")) throw new IOException("Volume mismatch");
        String meta = "&lt;DIDL-Lite xmlns:dc=&quot;http://purl.org/dc/elements/1.1/&quot;&gt;&lt;item&gt;&lt;dc:title&gt;Probe SelfTest&lt;/dc:title&gt;&lt;/item&gt;&lt;/DIDL-Lite&gt;";
        soap(base + "/AVTransport", "AVTransport", "SetAVTransportURI",
            "<CurrentURI>https://example.com/video.mp4</CurrentURI><CurrentURIMetaData>" + meta + "</CurrentURIMetaData>");
        if (!"Probe SelfTest".equals(TITLE.get())) throw new IOException("Title mismatch");
    }

    private static String soap(String endpoint, String service, String action, String body) throws Exception {
        String xml = "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\"><s:Body><u:"
            + action + " xmlns:u=\"" + URN + "service:" + service + ":1\"><InstanceID>0</InstanceID>"
            + body + "</u:" + action + "></s:Body></s:Envelope>";
        return httpCall("POST", endpoint, "\"" + URN + "service:" + service + ":1#" + action + "\"", xml);
    }

    private static String httpCall(String method, String url, String soapAction, String body) throws Exception {
        if ("SUBSCRIBE".equals(method) || "UNSUBSCRIBE".equals(method)) {
            URL u = new URL(url);
            try (Socket s = new Socket(u.getHost(), u.getPort())) {
                s.setSoTimeout(4000);
                String req = method + " " + u.getPath() + " HTTP/1.1\r\n"
                    + "Host: " + u.getHost() + ":" + u.getPort() + "\r\n"
                    + "CALLBACK: <http://127.0.0.1:9999/events>\r\n"
                    + "NT: upnp:event\r\nTIMEOUT: Second-300\r\nConnection: close\r\n\r\n";
                s.getOutputStream().write(req.getBytes(StandardCharsets.US_ASCII));
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] b = new byte[4096];
                for (int n; (n = s.getInputStream().read(b)) != -1;) out.write(b, 0, n);
                String resp = out.toString("UTF-8");
                if (!resp.startsWith("HTTP/1.1 200")) throw new IOException(method + " " + url + " -> " + resp.split("\r\n")[0]);
                return resp;
            }
        }
        HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
        conn.setRequestMethod(method);
        conn.setConnectTimeout(4000);
        conn.setReadTimeout(4000);
        if (soapAction != null) {
            conn.setDoOutput(true);
            conn.setRequestProperty("Content-Type", "text/xml; charset=utf-8");
            conn.setRequestProperty("SOAPAction", soapAction);
            try (OutputStream out = conn.getOutputStream()) {
                out.write(body.getBytes(StandardCharsets.UTF_8));
            }
        }
        int code = conn.getResponseCode();
        if (code != 200) throw new IOException(method + " " + url + " -> HTTP " + code);
        StringBuilder headers = new StringBuilder();
        for (Map.Entry<String, List<String>> e : conn.getHeaderFields().entrySet()) {
            if (e.getKey() != null) headers.append(e.getKey()).append(": ").append(e.getValue()).append("\n");
        }
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        try (InputStream in = conn.getInputStream()) {
            byte[] b = new byte[4096];
            for (int n; (n = in.read(b)) != -1;) out.write(b, 0, n);
        }
        conn.disconnect();
        return headers + out.toString("UTF-8");
    }
}
