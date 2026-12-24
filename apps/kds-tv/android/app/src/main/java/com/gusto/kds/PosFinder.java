package com.gusto.kds;

import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.NetworkInterface;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Looks for the Gusto POS on the TV's own network: tries port 8080 on every
 * address of each local /24 network (192.168.1.1 to 192.168.1.254 and so on).
 * Takes a few seconds. Blocking: call off the main thread.
 */
final class PosFinder {
    private PosFinder() {}

    /** The TV's own IPv4 addresses on the local network, like "192.168.1.23". */
    static List<String> localAddresses() {
        List<String> result = new ArrayList<>();
        try {
            for (NetworkInterface nif : Collections.list(NetworkInterface.getNetworkInterfaces())) {
                if (!nif.isUp() || nif.isLoopback()) continue;
                for (InetAddress addr : Collections.list(nif.getInetAddresses())) {
                    if (addr instanceof Inet4Address && addr.isSiteLocalAddress()) {
                        result.add(addr.getHostAddress());
                    }
                }
            }
        } catch (Exception ignored) {
            // No network: nothing to scan.
        }
        return result;
    }

    /** Returns the first POS found, like "http://192.168.1.50:8080", or null. */
    static String find() {
        return find(null);
    }

    /**
     * Returns a POS of branch {@code outletId} (any POS if null or empty),
     * like "http://192.168.1.50:8080", or null if none answers.
     */
    static String find(String outletId) {
        final boolean anyBranch = outletId == null || outletId.isEmpty();
        List<String> own = localAddresses();
        if (own.isEmpty()) return null;

        ExecutorService pool = Executors.newFixedThreadPool(48);
        AtomicReference<String> found = new AtomicReference<>();
        try {
            for (String ip : own) {
                String prefix = ip.substring(0, ip.lastIndexOf('.') + 1);
                for (int host = 1; host <= 254; host++) {
                    String candidate = "http://" + prefix + host + ":" + PosServer.DEFAULT_PORT;
                    if (candidate.equals("http://" + ip + ":" + PosServer.DEFAULT_PORT)) continue;
                    pool.execute(() -> {
                        if (found.get() != null) return;
                        PosServer.Info info = PosServer.info(candidate, 800);
                        if (info != null && (anyBranch || outletId.equals(info.outletId))) {
                            found.compareAndSet(null, candidate);
                        }
                    });
                }
            }
            pool.shutdown();
            pool.awaitTermination(30, TimeUnit.SECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } finally {
            pool.shutdownNow();
        }
        return found.get();
    }
}
