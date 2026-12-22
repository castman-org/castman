package org.castman.poc;

import android.util.Xml;
import org.xmlpull.v1.XmlPullParser;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.function.Consumer;
import java.util.function.BiFunction;

/** Debug only. Accept control requests from this phone, never fetch the supplied URL. */
public final class Renderer implements Closeable {
    private static final String URN = "urn:schemas-upnp-org:";
    private static final String DEVICE = URN + "device:MediaRenderer:1";
    private static final String ID = "uuid:8417403a-8822-431a-8ca3-f36d26b5cc01";
    private static final String[] SERVICES = {"AVTransport", "ConnectionManager", "RenderingControl"};
    private final ServerSocket http;
    private final MulticastSocket udp;
    private final InetAddress local;
    private final Consumer<String> send;
    private final String location;
    private final BiFunction<String, String, String> transport;

    public Renderer(Consumer<String> send) throws IOException {
        this(send, null);
    }

    public Renderer(Consumer<String> send, BiFunction<String, String, String> transport) throws IOException {
        this.send = send;
        this.transport = transport;
        NetworkInterface wifi = NetworkInterface.getByName("wlan0");
        if (wifi == null) throw new IOException("Wi-Fi unavailable");
        local = Collections.list(wifi.getInetAddresses()).stream()
            .filter(a -> a instanceof Inet4Address).findFirst().orElseThrow(IOException::new);
        http = new ServerSocket(0, 4, local);
        location = "http://" + local.getHostAddress() + ":" + http.getLocalPort() + "/device.xml";
        MulticastSocket socket = null;
        try {
            socket = new MulticastSocket(1900);
            udp = socket;
            udp.joinGroup(new InetSocketAddress("239.255.255.250", 1900), wifi);
        } catch (IOException e) {
            if (socket != null) socket.close();
            http.close();
            throw e;
        }
        new Thread(this::discover, "poc-ssdp").start();
        new Thread(this::serve, "poc-http").start();
    }

    String localDescriptionUrl() { return location; }

    public void close() {
        udp.close();
        try { http.close(); } catch (IOException ignored) {}
    }

    private void discover() {
        List<String> targets = new ArrayList<>(Arrays.asList("upnp:rootdevice", ID, DEVICE));
        for (String service : SERVICES) targets.add(URN + "service:" + service + ":1");
        byte[] buf = new byte[4096];
        while (!udp.isClosed()) {
            try {
                DatagramPacket p = new DatagramPacket(buf, buf.length);
                udp.receive(p);
                if (!local.equals(p.getAddress())) continue;
                String request = new String(buf, 0, p.getLength(), StandardCharsets.US_ASCII);
                if (!request.startsWith("M-SEARCH ")) continue;
                for (String line : request.split("\r?\n")) {
                    if (!line.regionMatches(true, 0, "ST:", 0, 3)) continue;
                    String st = line.substring(3).trim();
                    for (String t : targets) {
                        if (!st.equalsIgnoreCase(t) && !st.equalsIgnoreCase("ssdp:all")) continue;
                        String reply = "HTTP/1.1 200 OK\r\nCACHE-CONTROL: max-age=30\r\nEXT:\r\nLOCATION: "
                            + location + "\r\nSERVER: Android/1 UPnP/1.0 CastMan/1\r\nST: " + t
                            + "\r\nUSN: " + ID + (t.equals(ID) ? "" : "::" + t) + "\r\n\r\n";
                        byte[] bytes = reply.getBytes(StandardCharsets.US_ASCII);
                        udp.send(new DatagramPacket(bytes, bytes.length, p.getSocketAddress()));
                    }
                }
            } catch (IOException ignored) { if (udp.isClosed()) return; }
        }
    }

    private String device() {
        StringBuilder xml = new StringBuilder("<root xmlns=\"urn:schemas-upnp-org:device-1-0\">"
            + "<specVersion><major>1</major><minor>0</minor></specVersion><device><deviceType>"
            + DEVICE + "</deviceType><friendlyName>CastMan PoC</friendlyName><manufacturer>CastMan</manufacturer>"
            + "<modelName>CastMan PoC</modelName><UDN>" + ID + "</UDN><serviceList>");
        for (String s : SERVICES) xml.append("<service><serviceType>" + URN + "service:" + s
            + ":1</serviceType><serviceId>urn:upnp-org:serviceId:" + s + "</serviceId>"
            + "<SCPDURL>/" + s + ".xml</SCPDURL><controlURL>/" + s
            + "</controlURL><eventSubURL>/" + s + "/events</eventSubURL></service>");
        return xml + "</serviceList></device></root>";
    }

    private void serve() {
        while (!http.isClosed()) {
            try (Socket socket = http.accept()) {
                if (!local.equals(socket.getInetAddress())) continue;
                socket.setSoTimeout(2500);
                InputStream in = new BufferedInputStream(socket.getInputStream());
                StringBuilder header = new StringBuilder();
                while (header.length() < 8192) {
                    int b = in.read();
                    if (b < 0) throw new EOFException();
                    header.append((char)b);
                    int n = header.length();
                    if (n >= 4 && header.substring(n-4).equals("\r\n\r\n")) break;
                }
                String[] lines = header.toString().split("\r\n");
                String body = null;
                if (lines[0].startsWith("GET /device.xml ")) body = device();
                if (lines[0].startsWith("POST /")) {
                    int size = 0;
                    for (String line : lines) {
                        if (line.regionMatches(true, 0, "Content-Length:", 0, 15))
                            size = Integer.parseInt(line.substring(15).trim());
                    }
                    if (size <= 0 || size > 65536) continue;
                    byte[] bytes = new byte[size];
                    new DataInputStream(in).readFully(bytes);
                    body = soap(new String(bytes, StandardCharsets.UTF_8));
                }
                String status = body == null ? "404 Not Found" : "200 OK";
                byte[] data = (body == null ? "" : "<?xml version=\"1.0\"?>" + body).getBytes(StandardCharsets.UTF_8);
                OutputStream out = socket.getOutputStream();
                out.write(("HTTP/1.1 " + status + "\r\nContent-Type: text/xml; charset=utf-8\r\nContent-Length: "
                    + data.length + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
                out.write(data);
            } catch (Exception ignored) { /* Malformed client requests must not stop discovery. */ }
        }
    }

    private String soap(String xml) throws Exception {
        if (xml.contains("<!DOCTYPE")) return null;
        XmlPullParser parser = Xml.newPullParser();
        parser.setInput(new StringReader(xml));
        String action = "", service = "AVTransport", result = "", uri = null, target = "", unit = "";
        while (parser.next() != XmlPullParser.END_DOCUMENT) {
            if (parser.getEventType() != XmlPullParser.START_TAG) continue;
            if (parser.getDepth() == 3) action = parser.getName();
            if (parser.getDepth() != 4) continue;
            switch (parser.getName()) {
                case "CurrentURI": uri = parser.nextText().trim(); break;
                case "Target": target = parser.nextText().trim(); break;
                case "Unit": unit = parser.nextText().trim(); break;
                default: break;
            }
        }
        switch (action) {
            case "GetProtocolInfo":
                service = "ConnectionManager";
                result = "<Source/><Sink>http-get:*:video/mp4:*</Sink>";
                break;
            case "SetAVTransportURI":
                if (uri == null || uri.length() > 8192) return null;
                URL url = new URL(uri);
                if (!Arrays.asList("http","https").contains(url.getProtocol()) || url.getUserInfo()!=null) return null;
                if (transport == null) send.accept(uri);
                else result = transport.apply(action, uri);
                break;
            case "Seek":
                if (!unit.equals("REL_TIME") && !unit.equals("ABS_TIME")) return null;
                if (transport == null) return null;
                result = transport.apply(action, target);
                break;
            case "Play":
            case "Pause":
            case "Stop":
            case "GetTransportInfo":
            case "GetPositionInfo":
            case "GetMediaInfo":
            case "GetCurrentTransportActions":
                if (transport != null) result = transport.apply(action, "");
                else if (!action.equals("Play")) return null;
                break;
            default: return null;
        }
        if (result == null) return null;
        return "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\"><s:Body><u:"
            + action + "Response xmlns:u=\"" + URN + "service:" + service + ":1\">"
            + result + "</u:" + action + "Response></s:Body></s:Envelope>";
    }
}
