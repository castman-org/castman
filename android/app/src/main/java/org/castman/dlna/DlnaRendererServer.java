package org.castman.dlna;

import android.util.Xml;
import org.xmlpull.v1.XmlPullParser;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.Closeable;
import java.io.DataInputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.StringReader;
import java.net.DatagramPacket;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.MulticastSocket;
import java.net.NetworkInterface;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.function.BiFunction;
import java.util.function.Consumer;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Local-LAN UPnP / DLNA MediaRenderer listener serving SSDP discovery, device/SCPD XML,
 * and SOAP control actions for same-phone video casting.
 */
public final class DlnaRendererServer implements Closeable {
    public static final String DEFAULT_FRIENDLY_NAME = "CastMan";
    private static final String URN = "urn:schemas-upnp-org:";
    private static final String DEVICE = URN + "device:MediaRenderer:1";
    private static final String ID = "uuid:8417403a-8822-431a-8ca3-f36d26b5c101";
    private static final String[] SERVICES = {"AVTransport", "ConnectionManager", "RenderingControl"};
    private static final String[] WIFI_IFACE_CANDIDATES = {"wlan0", "wlan1", "ap0", "swlan0"};
    private static final String PROTOCOL_SINKS =
        "http-get:*:video/mp4:*,http-get:*:application/vnd.apple.mpegurl:*,"
            + "http-get:*:application/x-mpegURL:*,http-get:*:video/MP2T:*,http-get:*:*:*";
    private static final Pattern DIDL_TITLE = Pattern.compile(
        "<(?:[A-Za-z0-9_]+:)?title(?:\\s[^>]*)?>([^<]*)</(?:[A-Za-z0-9_]+:)?title>",
        Pattern.CASE_INSENSITIVE
    );

    private final ServerSocket http;
    private final MulticastSocket udp;
    private final InetAddress local;
    private final Consumer<String> send;
    private final String location;
    private final String friendlyName;
    private final BiFunction<String, String, String> transport;
    private volatile Consumer<String> trace;

    public DlnaRendererServer(Consumer<String> send) throws IOException {
        this(send, null, DEFAULT_FRIENDLY_NAME);
    }

    public DlnaRendererServer(Consumer<String> send, BiFunction<String, String, String> transport) throws IOException {
        this(send, transport, DEFAULT_FRIENDLY_NAME);
    }

    public DlnaRendererServer(
        Consumer<String> send,
        BiFunction<String, String, String> transport,
        String friendlyName
    ) throws IOException {
        this.send = send;
        this.transport = transport;
        this.friendlyName = sanitizeFriendlyName(friendlyName);

        NetworkInterface wifi = null;
        InetAddress foundAddr = null;
        for (String name : WIFI_IFACE_CANDIDATES) {
            NetworkInterface candidate = NetworkInterface.getByName(name);
            if (candidate == null) continue;
            InetAddress ipv4 = Collections.list(candidate.getInetAddresses()).stream()
                .filter(a -> a instanceof Inet4Address)
                .findFirst()
                .orElse(null);
            if (ipv4 != null) {
                wifi = candidate;
                foundAddr = ipv4;
                break;
            }
        }
        if (wifi == null || foundAddr == null) {
            throw new IOException("Wi-Fi unavailable");
        }
        this.local = foundAddr;
        this.http = new ServerSocket(0, 4, local);
        this.location = "http://" + local.getHostAddress() + ":" + http.getLocalPort() + "/device.xml";
        MulticastSocket socket = null;
        try {
            socket = new MulticastSocket(1900);
            this.udp = socket;
            this.udp.joinGroup(new InetSocketAddress("239.255.255.250", 1900), wifi);
        } catch (IOException e) {
            if (socket != null) socket.close();
            this.http.close();
            throw e;
        }
        Thread ssdpThread = new Thread(this::discover, "castman-dlna-ssdp");
        ssdpThread.setDaemon(true);
        ssdpThread.start();
        Thread httpThread = new Thread(this::serve, "castman-dlna-http");
        httpThread.setDaemon(true);
        httpThread.start();
    }

    private static String sanitizeFriendlyName(String raw) {
        if (raw == null) return DEFAULT_FRIENDLY_NAME;
        StringBuilder sb = new StringBuilder(Math.min(raw.length(), 64));
        for (int i = 0; i < raw.length() && sb.length() < 64; i++) {
            char c = raw.charAt(i);
            if (c >= 0x20 && c != 0x7F) sb.append(c);
        }
        String trimmed = sb.toString().trim();
        return trimmed.isEmpty() ? DEFAULT_FRIENDLY_NAME : trimmed;
    }

    private static String escapeXml(String value) {
        StringBuilder sb = new StringBuilder(value.length());
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            switch (c) {
                case '&': sb.append("&amp;"); break;
                case '<': sb.append("&lt;"); break;
                case '>': sb.append("&gt;"); break;
                case '"': sb.append("&quot;"); break;
                case '\'': sb.append("&apos;"); break;
                default: sb.append(c); break;
            }
        }
        return sb.toString();
    }

    public String localDescriptionUrl() { return location; }

    public InetAddress localAddress() { return local; }

    public void setTrace(Consumer<String> trace) { this.trace = trace; }

    private void emitTrace(String line) {
        Consumer<String> sink = trace;
        if (sink != null) {
            try { sink.accept(line); } catch (Exception ignored) {}
        }
    }

    public static String extractDidlTitle(String metadata) {
        if (metadata == null || metadata.isEmpty()) return "";
        String decoded = unescapeXml(metadata);
        Matcher m = DIDL_TITLE.matcher(decoded);
        if (!m.find()) return "";
        String raw = unescapeXml(m.group(1));
        StringBuilder sb = new StringBuilder(Math.min(raw.length(), 120));
        for (int i = 0; i < raw.length() && sb.length() < 120; i++) {
            char c = raw.charAt(i);
            if (c >= 0x20 && c != 0x7F) sb.append(c);
        }
        return sb.toString().trim();
    }

    private static String unescapeXml(String value) {
        if (!value.contains("&")) return value;
        return value
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&apos;", "'")
            .replace("&#39;", "'")
            .replace("&amp;", "&");
    }

    public static String scpdXml(String path) {
        if ("/AVTransport.xml".equals(path)) {
            return "<scpd xmlns=\"urn:schemas-upnp-org:service-1-0\">"
                + "<specVersion><major>1</major><minor>0</minor></specVersion>"
                + "<actionList>"
                + actionXml("SetAVTransportURI", "InstanceID", "CurrentURI", "CurrentURIMetaData")
                + actionXml("SetNextAVTransportURI", "InstanceID", "NextURI", "NextURIMetaData")
                + actionXml("Play", "InstanceID", "Speed")
                + actionXml("Pause", "InstanceID")
                + actionXml("Stop", "InstanceID")
                + actionXml("Seek", "InstanceID", "Unit", "Target")
                + actionXml("SetPlayMode", "InstanceID", "NewPlayMode")
                + "<action><name>GetTransportInfo</name><argumentList>"
                + argXml("InstanceID", "in", "A_ARG_TYPE_InstanceID")
                + argXml("CurrentTransportState", "out", "TransportState")
                + argXml("CurrentTransportStatus", "out", "TransportStatus")
                + argXml("CurrentSpeed", "out", "TransportPlaySpeed")
                + "</argumentList></action>"
                + "<action><name>GetPositionInfo</name><argumentList>"
                + argXml("InstanceID", "in", "A_ARG_TYPE_InstanceID")
                + argXml("Track", "out", "CurrentTrack")
                + argXml("TrackDuration", "out", "CurrentTrackDuration")
                + argXml("TrackMetaData", "out", "CurrentTrackMetaData")
                + argXml("TrackURI", "out", "CurrentTrackURI")
                + argXml("RelTime", "out", "RelativeTimePosition")
                + argXml("AbsTime", "out", "AbsoluteTimePosition")
                + argXml("RelCount", "out", "RelativeCounterPosition")
                + argXml("AbsCount", "out", "AbsoluteCounterPosition")
                + "</argumentList></action>"
                + "<action><name>GetMediaInfo</name><argumentList>"
                + argXml("InstanceID", "in", "A_ARG_TYPE_InstanceID")
                + argXml("NrTracks", "out", "NumberOfTracks")
                + argXml("MediaDuration", "out", "CurrentMediaDuration")
                + argXml("CurrentURI", "out", "AVTransportURI")
                + argXml("CurrentURIMetaData", "out", "AVTransportURIMetaData")
                + argXml("NextURI", "out", "NextAVTransportURI")
                + argXml("NextURIMetaData", "out", "NextAVTransportURIMetaData")
                + argXml("PlayMedium", "out", "PlaybackStorageMedium")
                + argXml("RecordMedium", "out", "RecordStorageMedium")
                + argXml("WriteStatus", "out", "RecordMediumWriteStatus")
                + "</argumentList></action>"
                + "<action><name>GetDeviceCapabilities</name><argumentList>"
                + argXml("InstanceID", "in", "A_ARG_TYPE_InstanceID")
                + argXml("PlayMedia", "out", "PossiblePlaybackStorageMedia")
                + argXml("RecMedia", "out", "PossibleRecordStorageMedia")
                + argXml("RecQualityModes", "out", "PossibleRecordQualityModes")
                + "</argumentList></action>"
                + "<action><name>GetCurrentTransportActions</name><argumentList>"
                + argXml("InstanceID", "in", "A_ARG_TYPE_InstanceID")
                + argXml("Actions", "out", "CurrentTransportActions")
                + "</argumentList></action>"
                + "</actionList>"
                + "<serviceStateTable>"
                + stateVar("TransportState", "string")
                + stateVar("TransportStatus", "string")
                + stateVar("TransportPlaySpeed", "string")
                + stateVar("CurrentTrack", "ui4")
                + stateVar("CurrentTrackDuration", "string")
                + stateVar("CurrentTrackMetaData", "string")
                + stateVar("CurrentTrackURI", "string")
                + stateVar("RelativeTimePosition", "string")
                + stateVar("AbsoluteTimePosition", "string")
                + stateVar("RelativeCounterPosition", "i4")
                + stateVar("AbsoluteCounterPosition", "i4")
                + stateVar("NumberOfTracks", "ui4")
                + stateVar("CurrentMediaDuration", "string")
                + stateVar("AVTransportURI", "string")
                + stateVar("AVTransportURIMetaData", "string")
                + stateVar("NextAVTransportURI", "string")
                + stateVar("NextAVTransportURIMetaData", "string")
                + stateVar("PlaybackStorageMedium", "string")
                + stateVar("RecordStorageMedium", "string")
                + stateVar("RecordMediumWriteStatus", "string")
                + stateVar("PossiblePlaybackStorageMedia", "string")
                + stateVar("PossibleRecordStorageMedia", "string")
                + stateVar("PossibleRecordQualityModes", "string")
                + stateVar("CurrentTransportActions", "string")
                + stateVar("A_ARG_TYPE_InstanceID", "ui4")
                + stateVar("A_ARG_TYPE_SeekMode", "string")
                + stateVar("A_ARG_TYPE_SeekTarget", "string")
                + stateVar("CurrentPlayMode", "string")
                + "</serviceStateTable></scpd>";
        }
        if ("/ConnectionManager.xml".equals(path)) {
            return "<scpd xmlns=\"urn:schemas-upnp-org:service-1-0\">"
                + "<specVersion><major>1</major><minor>0</minor></specVersion>"
                + "<actionList>"
                + "<action><name>GetProtocolInfo</name><argumentList>"
                + argXml("Source", "out", "SourceProtocolInfo")
                + argXml("Sink", "out", "SinkProtocolInfo")
                + "</argumentList></action>"
                + "<action><name>GetCurrentConnectionIDs</name><argumentList>"
                + argXml("ConnectionIDs", "out", "CurrentConnectionIDs")
                + "</argumentList></action>"
                + "<action><name>GetCurrentConnectionInfo</name><argumentList>"
                + argXml("ConnectionID", "in", "A_ARG_TYPE_ConnectionID")
                + argXml("RcsID", "out", "A_ARG_TYPE_RcsID")
                + argXml("AVTransportID", "out", "A_ARG_TYPE_AVTransportID")
                + argXml("ProtocolInfo", "out", "A_ARG_TYPE_ProtocolInfo")
                + argXml("PeerConnectionManager", "out", "A_ARG_TYPE_ConnectionManager")
                + argXml("PeerConnectionID", "out", "A_ARG_TYPE_ConnectionID")
                + argXml("Direction", "out", "A_ARG_TYPE_Direction")
                + argXml("Status", "out", "A_ARG_TYPE_ConnectionStatus")
                + "</argumentList></action>"
                + "</actionList>"
                + "<serviceStateTable>"
                + stateVar("SourceProtocolInfo", "string")
                + stateVar("SinkProtocolInfo", "string")
                + stateVar("CurrentConnectionIDs", "string")
                + stateVar("A_ARG_TYPE_ConnectionID", "i4")
                + stateVar("A_ARG_TYPE_RcsID", "i4")
                + stateVar("A_ARG_TYPE_AVTransportID", "i4")
                + stateVar("A_ARG_TYPE_ProtocolInfo", "string")
                + stateVar("A_ARG_TYPE_ConnectionManager", "string")
                + stateVar("A_ARG_TYPE_Direction", "string")
                + stateVar("A_ARG_TYPE_ConnectionStatus", "string")
                + "</serviceStateTable></scpd>";
        }
        if ("/RenderingControl.xml".equals(path)) {
            return "<scpd xmlns=\"urn:schemas-upnp-org:service-1-0\">"
                + "<specVersion><major>1</major><minor>0</minor></specVersion>"
                + "<actionList>"
                + "<action><name>GetVolume</name><argumentList>"
                + argXml("InstanceID", "in", "A_ARG_TYPE_InstanceID")
                + argXml("Channel", "in", "A_ARG_TYPE_Channel")
                + argXml("CurrentVolume", "out", "Volume")
                + "</argumentList></action>"
                + "<action><name>SetVolume</name><argumentList>"
                + argXml("InstanceID", "in", "A_ARG_TYPE_InstanceID")
                + argXml("Channel", "in", "A_ARG_TYPE_Channel")
                + argXml("DesiredVolume", "in", "Volume")
                + "</argumentList></action>"
                + "<action><name>GetMute</name><argumentList>"
                + argXml("InstanceID", "in", "A_ARG_TYPE_InstanceID")
                + argXml("Channel", "in", "A_ARG_TYPE_Channel")
                + argXml("CurrentMute", "out", "Mute")
                + "</argumentList></action>"
                + "<action><name>SetMute</name><argumentList>"
                + argXml("InstanceID", "in", "A_ARG_TYPE_InstanceID")
                + argXml("Channel", "in", "A_ARG_TYPE_Channel")
                + argXml("DesiredMute", "in", "Mute")
                + "</argumentList></action>"
                + "</actionList>"
                + "<serviceStateTable>"
                + stateVar("Volume", "ui2")
                + stateVar("Mute", "boolean")
                + stateVar("A_ARG_TYPE_InstanceID", "ui4")
                + stateVar("A_ARG_TYPE_Channel", "string")
                + "</serviceStateTable></scpd>";
        }
        return null;
    }

    private static String actionXml(String name, String... inArgs) {
        StringBuilder sb = new StringBuilder("<action><name>").append(name).append("</name><argumentList>");
        for (String arg : inArgs) {
            String variable;
            switch (arg) {
                case "InstanceID": variable = "A_ARG_TYPE_InstanceID"; break;
                case "CurrentURI": variable = "AVTransportURI"; break;
                case "CurrentURIMetaData": variable = "AVTransportURIMetaData"; break;
                case "NextURI": variable = "NextAVTransportURI"; break;
                case "NextURIMetaData": variable = "NextAVTransportURIMetaData"; break;
                case "Speed": variable = "TransportPlaySpeed"; break;
                case "Unit": variable = "A_ARG_TYPE_SeekMode"; break;
                case "Target": variable = "A_ARG_TYPE_SeekTarget"; break;
                case "NewPlayMode": variable = "CurrentPlayMode"; break;
                default: throw new IllegalArgumentException(arg);
            }
            sb.append(argXml(arg, "in", variable));
        }
        return sb.append("</argumentList></action>").toString();
    }

    private static String argXml(String name, String dir, String rel) {
        return "<argument><name>" + name + "</name><direction>" + dir
            + "</direction><relatedStateVariable>" + rel + "</relatedStateVariable></argument>";
    }

    private static String stateVar(String name, String type) {
        return "<stateVariable sendEvents=\"no\"><name>" + name + "</name><dataType>" + type + "</dataType></stateVariable>";
    }

    @Override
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
                        emitTrace("SSDP M-SEARCH ST=" + st);
                        String reply = "HTTP/1.1 200 OK\r\nCACHE-CONTROL: max-age=30\r\nEXT:\r\nLOCATION: "
                            + location + "\r\nSERVER: Android/1 UPnP/1.0 CastMan/1\r\nST: " + t
                            + "\r\nUSN: " + ID + (t.equals(ID) ? "" : "::" + t) + "\r\n\r\n";
                        byte[] bytes = reply.getBytes(StandardCharsets.US_ASCII);
                        udp.send(new DatagramPacket(bytes, bytes.length, p.getSocketAddress()));
                    }
                }
            } catch (IOException ignored) {
                if (udp.isClosed()) return;
            }
        }
    }

    private String device() {
        String safeName = escapeXml(friendlyName);
        StringBuilder xml = new StringBuilder("<root xmlns=\"urn:schemas-upnp-org:device-1-0\">"
            + "<specVersion><major>1</major><minor>0</minor></specVersion><device><deviceType>"
            + DEVICE + "</deviceType><friendlyName>" + safeName + "</friendlyName><manufacturer>CastMan</manufacturer>"
            + "<modelName>" + safeName + "</modelName><UDN>" + ID + "</UDN><serviceList>");
        for (String s : SERVICES) {
            xml.append("<service><serviceType>").append(URN).append("service:").append(s)
                .append(":1</serviceType><serviceId>urn:upnp-org:serviceId:").append(s).append("</serviceId>")
                .append("<SCPDURL>/").append(s).append(".xml</SCPDURL><controlURL>/").append(s)
                .append("</controlURL><eventSubURL/></service>");
        }
        return xml + "</serviceList></device></root>";
    }

    private void serve() {
        while (!http.isClosed()) {
            try (Socket socket = http.accept()) {
                InetAddress remote = socket.getInetAddress();
                if (!local.equals(remote) && !remote.isLoopbackAddress()) continue;
                socket.setSoTimeout(2500);
                InputStream in = new BufferedInputStream(socket.getInputStream());
                StringBuilder header = new StringBuilder();
                while (header.length() < 8192) {
                    int b = in.read();
                    if (b < 0) throw new EOFException();
                    header.append((char) b);
                    int n = header.length();
                    if (n >= 4 && header.substring(n - 4).equals("\r\n\r\n")) break;
                }
                String[] lines = header.toString().split("\r\n");
                String[] reqParts = lines[0].split(" ");
                String method = reqParts.length > 0 ? reqParts[0] : "";
                String path = reqParts.length > 1 ? reqParts[1].split("\\?", 2)[0] : "";
                emitTrace("HTTP " + method + " " + path);
                String body = null;
                if ("GET".equals(method)) {
                    if ("/device.xml".equals(path)) body = device();
                    else body = scpdXml(path);
                } else if ("POST".equals(method) && path.startsWith("/")) {
                    byte[] bytes = readRequestBody(lines, in);
                    if (bytes == null) continue;
                    body = soap(new String(bytes, StandardCharsets.UTF_8));
                }
                String status = body == null ? "404 Not Found" : "200 OK";
                byte[] data = (body == null ? "" : "<?xml version=\"1.0\"?>" + body).getBytes(StandardCharsets.UTF_8);
                OutputStream out = socket.getOutputStream();
                String extension = body != null && "POST".equals(method) ? "EXT:\r\n" : "";
                out.write(("HTTP/1.1 " + status + "\r\nContent-Type: text/xml; charset=\"utf-8\"\r\n"
                    + extension + "Server: Android/1 UPnP/1.0 CastMan/1\r\nContent-Length: " + data.length
                    + "\r\nConnection: close\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
                out.write(data);
            } catch (Exception ignored) {
                /* Malformed client requests must not stop discovery. */
            }
        }
    }

    private static byte[] readRequestBody(String[] lines, InputStream in) throws IOException {
        int contentLength = -1;
        boolean chunked = false;
        for (String line : lines) {
            if (line.regionMatches(true, 0, "Content-Length:", 0, 15)) {
                contentLength = Integer.parseInt(line.substring(15).trim());
            } else if (line.regionMatches(true, 0, "Transfer-Encoding:", 0, 18)
                && line.substring(18).toLowerCase(Locale.ROOT).contains("chunked")) {
                chunked = true;
            }
        }
        if (chunked) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            while (true) {
                String sizeLine = readLineAscii(in);
                int semi = sizeLine.indexOf(';');
                if (semi >= 0) sizeLine = sizeLine.substring(0, semi);
                int chunkSize = Integer.parseInt(sizeLine.trim(), 16);
                if (chunkSize == 0) break;
                if (chunkSize < 0 || out.size() + chunkSize > 65536) return null;
                byte[] chunk = new byte[chunkSize];
                new DataInputStream(in).readFully(chunk);
                out.write(chunk);
                readLineAscii(in);
            }
            return out.toByteArray();
        }
        if (contentLength <= 0 || contentLength > 65536) return null;
        byte[] bytes = new byte[contentLength];
        new DataInputStream(in).readFully(bytes);
        return bytes;
    }

    private static String readLineAscii(InputStream in) throws IOException {
        StringBuilder sb = new StringBuilder();
        while (sb.length() < 256) {
            int b = in.read();
            if (b < 0) throw new EOFException();
            if (b == '\n') break;
            if (b != '\r') sb.append((char) b);
        }
        return sb.toString();
    }

    private String soap(String xml) throws Exception {
        if (xml.contains("<!DOCTYPE")) return null;
        XmlPullParser parser = Xml.newPullParser();
        parser.setInput(new StringReader(xml));
        String action = "";
        String service = "AVTransport";
        String result = "";
        String uri = null;
        String metadata = "";
        String target = "";
        String unit = "";
        String desiredVolume = "";
        String desiredMute = "";
        while (parser.next() != XmlPullParser.END_DOCUMENT) {
            if (parser.getEventType() != XmlPullParser.START_TAG) continue;
            if (parser.getDepth() == 3) action = parser.getName();
            if (parser.getDepth() != 4) continue;
            switch (parser.getName()) {
                case "CurrentURI": uri = parser.nextText().trim(); break;
                case "CurrentURIMetaData": metadata = parser.nextText(); break;
                case "Target": target = parser.nextText().trim(); break;
                case "Unit": unit = parser.nextText().trim(); break;
                case "DesiredVolume": desiredVolume = parser.nextText().trim(); break;
                case "DesiredMute": desiredMute = parser.nextText().trim(); break;
                default: break;
            }
        }
        emitTrace("SOAP " + action);
        switch (action) {
            case "GetProtocolInfo":
                service = "ConnectionManager";
                result = "<Source/><Sink>" + PROTOCOL_SINKS + "</Sink>";
                break;
            case "GetCurrentConnectionIDs":
                service = "ConnectionManager";
                result = "<ConnectionIDs>0</ConnectionIDs>";
                break;
            case "GetCurrentConnectionInfo":
                service = "ConnectionManager";
                result = "<RcsID>0</RcsID><AVTransportID>0</AVTransportID><ProtocolInfo/>"
                    + "<PeerConnectionManager/><PeerConnectionID>-1</PeerConnectionID>"
                    + "<Direction>Input</Direction><Status>OK</Status>";
                break;
            case "SetAVTransportURI":
                if (uri == null || uri.length() > 8192) return null;
                URL url = new URL(uri);
                if (!Arrays.asList("http", "https").contains(url.getProtocol()) || url.getUserInfo() != null) return null;
                String title = extractDidlTitle(metadata);
                if (!title.isEmpty() && transport != null) transport.apply("SetTitle", title);
                if (transport == null) send.accept(uri);
                else result = transport.apply(action, uri);
                break;
            case "SetNextAVTransportURI":
            case "SetPlayMode":
                break;
            case "GetDeviceCapabilities":
                result = "<PlayMedia>NONE,NETWORK</PlayMedia><RecMedia>NOT_IMPLEMENTED</RecMedia><RecQualityModes>NOT_IMPLEMENTED</RecQualityModes>";
                break;
            case "Seek":
                if (!unit.equals("REL_TIME") && !unit.equals("ABS_TIME")) return null;
                if (transport == null) return null;
                result = transport.apply(action, target);
                break;
            case "GetVolume":
                service = "RenderingControl";
                result = transport != null ? transport.apply(action, "") : "<CurrentVolume>100</CurrentVolume>";
                break;
            case "SetVolume":
                service = "RenderingControl";
                if (transport != null) result = transport.apply(action, desiredVolume);
                break;
            case "GetMute":
                service = "RenderingControl";
                result = transport != null ? transport.apply(action, "") : "<CurrentMute>0</CurrentMute>";
                break;
            case "SetMute":
                service = "RenderingControl";
                if (transport != null) result = transport.apply(action, desiredMute);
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
            default:
                return null;
        }
        if (result == null) return null;
        return soapResponse(service, action, result);
    }

    // Strict control points require the SOAP encoding declaration even for polling responses.
    static String soapResponse(String service, String action, String result) {
        return "<s:Envelope xmlns:s=\"http://schemas.xmlsoap.org/soap/envelope/\""
            + " s:encodingStyle=\"http://schemas.xmlsoap.org/soap/encoding/\"><s:Body><u:"
            + action + "Response xmlns:u=\"" + URN + "service:" + service + ":1\">"
            + result + "</u:" + action + "Response></s:Body></s:Envelope>";
    }
}
