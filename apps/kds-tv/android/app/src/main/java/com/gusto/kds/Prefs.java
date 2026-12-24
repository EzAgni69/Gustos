package com.gusto.kds;

import android.content.Context;
import android.content.SharedPreferences;

/** Settings kept on the TV: the POS address and whether to open at boot. */
final class Prefs {
    private static final String FILE = "gusto_kds";
    private static final String KEY_SERVER = "server_url";
    private static final String KEY_AUTOSTART = "open_at_boot";
    private static final String KEY_OUTLET = "outlet_id";

    private Prefs() {}

    private static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences(FILE, Context.MODE_PRIVATE);
    }

    /** The POS address, like "http://192.168.1.50:8080", or null before setup. */
    static String server(Context context) {
        return prefs(context).getString(KEY_SERVER, null);
    }

    static void setServer(Context context, String serverUrl) {
        // A new address may be a different branch's POS: forget the old branch
        // until that POS has answered (MainActivity records it).
        prefs(context).edit().putString(KEY_SERVER, serverUrl).putString(KEY_OUTLET, "").apply();
    }

    /** The branch of the POS this screen is set to ("" if unknown). */
    static String outletId(Context context) {
        return prefs(context).getString(KEY_OUTLET, "");
    }

    static void setOutletId(Context context, String outletId) {
        prefs(context).edit().putString(KEY_OUTLET, outletId == null ? "" : outletId).apply();
    }

    static boolean openAtBoot(Context context) {
        return prefs(context).getBoolean(KEY_AUTOSTART, true);
    }

    static void setOpenAtBoot(Context context, boolean value) {
        prefs(context).edit().putBoolean(KEY_AUTOSTART, value).apply();
    }
}
