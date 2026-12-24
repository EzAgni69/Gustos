package com.gusto.kds;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

import org.json.JSONObject;

/** Talks to the Gusto POS on the restaurant network. */
final class PosServer {
    static final int DEFAULT_PORT = 8080;
    private static final String SERVICE_NAME = "gusto-pos-local-server";

    private PosServer() {}

    /**
     * Turns what the user typed ("192.168.1.50", "192.168.1.50:8080",
     * "http://192.168.1.50:8080/kds") into "http://192.168.1.50:8080".
     * Returns null if it doesn't look like an address.
     */
    static String normalize(String input) {
        if (input == null) return null;
        String s = input.trim().replace(" ", "");
        if (s.isEmpty()) return null;
        if (!s.startsWith("http://") && !s.startsWith("https://")) s = "http://" + s;
        try {
            URL url = new URL(s);
            String host = url.getHost();
            if (host == null || host.isEmpty()) return null;
            int port = url.getPort() == -1 ? DEFAULT_PORT : url.getPort();
            return url.getProtocol() + "://" + host + ":" + port;
        } catch (Exception e) {
            return null;
        }
    }

    /** The KDS page the POS serves. */
    static String kdsUrl(String server) {
        return server + "/kds/";
    }

    /** What a Gusto POS says about itself. */
    static final class Info {
        final String version;
        /** The branch (outlet) id, or "" if the POS doesn't report one. */
        final String outletId;

        Info(String version, String outletId) {
            this.version = version;
            this.outletId = outletId;
        }
    }

    /**
     * Asks the POS at {@code server} for its health. Returns the POS version
     * (like "1.0.1") if it is a Gusto POS, or null if it isn't reachable.
     * Blocking: call off the main thread.
     */
    static String check(String server, int timeoutMs) {
        Info info = info(server, timeoutMs);
        return info == null ? null : info.version;
    }

    /** Like {@link #check} but also returns the branch id. */
    static Info info(String server, int timeoutMs) {
        HttpURLConnection conn = null;
        try {
            conn = (HttpURLConnection) new URL(server + "/health").openConnection();
            conn.setConnectTimeout(timeoutMs);
            conn.setReadTimeout(timeoutMs);
            conn.setUseCaches(false);
            int code = conn.getResponseCode();
            // 503 means the POS is up but its database is unhappy; still a POS.
            InputStream in = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
            if (in == null) return null;
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = in.read(buf)) != -1 && out.size() < 65536) out.write(buf, 0, n);
            JSONObject json = new JSONObject(out.toString("UTF-8"));
            if (!SERVICE_NAME.equals(json.optString("service"))) return null;
            String outlet = json.isNull("outletId") ? "" : json.optString("outletId", "");
            return new Info(json.optString("version", "?"), outlet);
        } catch (Exception e) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }
}
