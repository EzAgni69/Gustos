package com.gusto.kds;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Opens the KDS when the TV turns on, if that option is ticked. */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        String action = intent.getAction();
        if (action == null || !action.endsWith("BOOT_COMPLETED") && !action.endsWith("QUICKBOOT_POWERON")) return;
        if (!Prefs.openAtBoot(context) || Prefs.server(context) == null) return;

        Intent open = new Intent(context, MainActivity.class);
        open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            context.startActivity(open);
        } catch (Exception ignored) {
            // Some TVs block apps from opening at boot; staff open it from the home screen.
        }
    }
}
