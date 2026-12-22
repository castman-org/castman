import android.text.TextUtils;
import org.json.JSONObject;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.regex.*;

/** Independent same-phone DLNA control point, run on the emulator via app_process. */
public final class Controller {
    private static final String AV = "urn:schemas-upnp-org:service:AVTransport:1";
    private static final String RC = "urn:schemas-upnp-org:service:RenderingControl:1";
    private static String expectedName = "CastMan PoC";
    private static String base;

    private static String request(String url, String service, String action, String body) throws Exception {
        if ("SUBSCRIBE".equals(action) || "UNSUBSCRIBE".equals(action)) {
            URL u = new URL(url);
            try (Socket s = new Socket(u.getHost(), u.getPort())) {
                s.setSoTimeout(4000);
                String req = action + " " + u.getPath() + " HTTP/1.1\r\n"
                    + "Host: " + u.getHost() + ":" + u.getPort() + "\r\n"
                    + "CALLBACK: <http://127.0.0.1:9999/events>\r\n"
                    + "NT: upnp:event\r\nTIMEOUT: Second-300\r\nConnection: close\r\n\r\n";
                s.getOutputStream().write(req.getBytes(StandardCharsets.US_ASCII));
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] b = new byte[4096];
                for (int n; (n = s.getInputStream().read(b)) != -1;) out.write(b, 0, n);
                String resp = out.toString("UTF-8");
                if (!resp.startsWith("HTTP/1.1 404") || resp.contains("SID:")) throw new IOException(resp);
                return resp;
            }
        }
        HttpURLConnection http = (HttpURLConnection)new URL(url).openConnection();
        http.setRequestMethod(action != null ? "POST" : "GET");
        http.setConnectTimeout(8000);
        http.setReadTimeout(12000);
        http.setInstanceFollowRedirects(false);
        http.setRequestProperty("User-Agent", "CastMan-Debug/1.0 (Android)");
        try {
            if (action != null) {
                http.setDoOutput(true);
                http.setRequestProperty("Content-Type", "text/xml; charset=utf-8");
                http.setRequestProperty("SOAPAction", "\"" + service + "#" + action + "\"");
                String xml = "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\"><s:Body><u:" +
                    action + " xmlns:u=\"" + service + "\"><InstanceID>0</InstanceID>" + body + "</u:" + action +
                    "></s:Body></s:Envelope>";
                try (OutputStream out = http.getOutputStream()) { out.write(xml.getBytes(StandardCharsets.UTF_8)); }
            }
            if (http.getResponseCode()!=200) throw new IOException("HTTP " + http.getResponseCode());
            try (InputStream in = http.getInputStream()) {
                ByteArrayOutputStream out = new ByteArrayOutputStream();
                byte[] b = new byte[4096];
                for (int n; (n=in.read(b))!=-1 && out.size()<262144;) out.write(b,0,n);
                return out.toString("UTF-8");
            }
        } finally { http.disconnect(); }
    }

    private static String discover() throws Exception {
        byte[] query = ("M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: \"ssdp:discover\"\r\n" +
            "MX: 1\r\nST: urn:schemas-upnp-org:device:MediaRenderer:1\r\n\r\n").getBytes(StandardCharsets.US_ASCII);
        try (MulticastSocket s = new MulticastSocket()) {
            NetworkInterface wifi = NetworkInterface.getByName("wlan0");
            s.setNetworkInterface(wifi);
            s.setTimeToLive(0);
            s.setSoTimeout(1800);
            s.send(new DatagramPacket(query, query.length, InetAddress.getByName("239.255.255.250"), 1900));
            DatagramPacket p = new DatagramPacket(new byte[4096],4096);
            s.receive(p);
            if (!wifi.equals(NetworkInterface.getByInetAddress(p.getAddress()))) throw new IOException();
            Matcher m = Pattern.compile("LOCATION: (http://[0-9.]+:[0-9]+)/device.xml").matcher(
                new String(p.getData(),0,p.getLength(),StandardCharsets.US_ASCII));
            if (!m.find() || !new URL(m.group(1)).getHost().equals(p.getAddress().getHostAddress())) throw new IOException();
            if (!request(m.group(1)+"/device.xml", null, null, null).contains("<friendlyName>"+expectedName+"</friendlyName>")) throw new IOException();
            return m.group(1);
        }
    }

    private static String soap(String action, String body) throws Exception {
        return request(base + "/AVTransport", AV, action, body);
    }

    private static String rc(String action, String body) throws Exception {
        return request(base + "/RenderingControl", RC, action, body);
    }

    private static String field(String xml, String tag) throws Exception {
        Matcher m = Pattern.compile("<"+tag+">([^<]+)</"+tag+">").matcher(xml);
        if (!m.find()) throw new IOException();
        return m.group(1);
    }

    public static void main(String[] rawArgs) {
        String step = "discover";
        try {
            int argStart = 0;
            while (argStart < rawArgs.length && rawArgs[argStart].startsWith("name=")) {
                expectedName = rawArgs[argStart].substring("name=".length());
                argStart++;
            }
            String[] args = java.util.Arrays.copyOfRange(rawArgs, argStart, rawArgs.length);
            base = discover();
            step = args[0];
            if ("scpd".equals(step)) {
                for (String path : new String[]{"/AVTransport.xml", "/ConnectionManager.xml", "/RenderingControl.xml"}) {
                    if (!request(base + path, null, null, null).contains("<scpd")) throw new IOException("Bad SCPD " + path);
                }
                // Polling-only renderer must not promise event delivery.
                request(base + "/AVTransport/events", null, "SUBSCRIBE", null);
                request(base + "/AVTransport/events", null, "UNSUBSCRIBE", null);
            } else if ("load".equals(step)) {
                String api = "https://api.bilibili.com/x/player/playurl?bvid=BV1xx411c7mD&cid=62131&qn=16&fnval=1&platform=html5";
                String uri = new JSONObject(request(api, null, null, null)).getJSONObject("data").getJSONArray("durl")
                    .getJSONObject(0).getString("url");
                String meta = TextUtils.htmlEncode("<DIDL-Lite xmlns:dc=\"http://purl.org/dc/elements/1.1/\"><item><dc:title>CastMan Stage5 测试视频</dc:title></item></DIDL-Lite>");
                step = "SetAVTransportURI";
                soap(step,"<CurrentURI>"+TextUtils.htmlEncode(uri)+"</CurrentURI><CurrentURIMetaData>"+meta+"</CurrentURIMetaData>");
                soap("Play","<Speed>1</Speed>");
            } else if ("Seek".equals(step)) {
                soap(step,"<Unit>REL_TIME</Unit><Target>"+TextUtils.htmlEncode(args[1])+"</Target>");
            } else if ("Play".equals(step) || "Pause".equals(step) || "Stop".equals(step)) {
                soap(step,"Play".equals(step) ? "<Speed>1</Speed>" : "");
            } else if ("vol".equals(step)) {
                rc("SetVolume", "<Channel>Master</Channel><DesiredVolume>" + TextUtils.htmlEncode(args[1]) + "</DesiredVolume>");
            } else if ("getvol".equals(step)) {
                System.out.println(field(rc("GetVolume", "<Channel>Master</Channel>"), "CurrentVolume"));
                return;
            } else if ("mute".equals(step)) {
                rc("SetMute", "<Channel>Master</Channel><DesiredMute>" + TextUtils.htmlEncode(args[1]) + "</DesiredMute>");
            } else if ("getmute".equals(step)) {
                System.out.println(field(rc("GetMute", "<Channel>Master</Channel>"), "CurrentMute"));
                return;
            } else if ("status".equals(step)) {
                String info = soap("GetPositionInfo","");
                System.out.println(field(soap("GetTransportInfo",""),"CurrentTransportState")+" "+
                    field(info,"RelTime")+" "+field(info,"TrackDuration"));
                return;
            } else throw new IllegalArgumentException();
            System.out.println("OK");
        } catch (Exception e) {
            System.out.println("ERROR "+step+" "+e.getClass().getSimpleName());
            System.exit(1);
        }
    }
}
