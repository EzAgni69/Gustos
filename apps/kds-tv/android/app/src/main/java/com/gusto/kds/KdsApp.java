package com.gusto.kds;

import android.app.AlarmManager;
import android.app.Application;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.SystemClock;

/**
 * Kiosk safety net: if the app ever crashes, open the KDS again a few seconds
 * later instead of leaving the kitchen TV on the home screen. Gives up if it
 * crashes again within a minute, so a crash loop can't lock the TV.
 */
public class KdsApp extends Application {
    private static final String PREFS = "gusto_kds_crash";
    private static final long RESTART_DELAY_MS = 3_000;
    private static final long LOOP_WINDOW_MS = 60_000;

    @Override
    public void onCreate() {
        super.onCreate();
        final Thread.UncaughtExceptionHandler previous = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler((thread, error) -> {
            try {
                scheduleRestart(this);
            } catch (Throwable ignored) {
                // Never let the safety net hide the original crash.
            }
            if (previous != null) previous.uncaughtException(thread, error);
            else System.exit(2);
        });
    }

    private static void scheduleRestart(Context context) {
        long now = System.currentTimeMillis();
        long last = context.getSharedPreferences(PREFS, MODE_PRIVATE).getLong("last_crash", 0);
        // commit(): the process is about to die, apply() might not be written.
        context.getSharedPreferences(PREFS, MODE_PRIVATE).edit().putLong("last_crash", now).commit();
        if (now - last < LOOP_WINDOW_MS) return; // crashed again right away: stop restarting
        if (Prefs.server(context) == null) return;

        Intent open = new Intent(context, MainActivity.class);
        open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
        int flags = PendingIntent.FLAG_CANCEL_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(context, 1, open, flags);
        AlarmManager alarms = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (alarms != null) {
            alarms.set(AlarmManager.ELAPSED_REALTIME, SystemClock.elapsedRealtime() + RESTART_DELAY_MS, pi);
        }
    }
}
