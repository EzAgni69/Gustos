package com.gusto.kds;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.view.View;
import android.view.inputmethod.EditorInfo;
import android.widget.Button;
import android.widget.CheckBox;
import android.widget.EditText;
import android.widget.TextView;

import java.util.List;

/** "Connect to POS" screen: type the POS address or let the app find it. */
public class SetupActivity extends Activity {
    private final Handler main = new Handler(Looper.getMainLooper());

    private EditText address;
    private Button connect;
    private Button find;
    private Button saveAnyway;
    private Button allowBoot;
    private CheckBox openAtBoot;
    private TextView status;
    private boolean busy;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        setContentView(R.layout.activity_setup);

        address = findViewById(R.id.address);
        connect = findViewById(R.id.connect);
        find = findViewById(R.id.find);
        saveAnyway = findViewById(R.id.saveAnyway);
        allowBoot = findViewById(R.id.allowBoot);
        openAtBoot = findViewById(R.id.openAtBoot);
        status = findViewById(R.id.status);

        String saved = Prefs.server(this);
        if (saved != null) address.setText(saved.replace("http://", ""));

        ((TextView) findViewById(R.id.version)).setText("Gusto KDS app " + BuildConfig.VERSION_NAME
                + "   ·   This TV: " + joinOrNone(PosFinder.localAddresses()));

        connect.setOnClickListener(v -> connect());
        find.setOnClickListener(v -> findPos());
        saveAnyway.setOnClickListener(v -> {
            String url = PosServer.normalize(address.getText().toString());
            if (url != null) save(url);
        });
        address.setOnEditorActionListener((v, actionId, event) -> {
            if (actionId == EditorInfo.IME_ACTION_GO || actionId == EditorInfo.IME_ACTION_DONE) {
                connect();
                return true;
            }
            return false;
        });

        openAtBoot.setChecked(Prefs.openAtBoot(this));
        openAtBoot.setOnCheckedChangeListener((b, checked) -> {
            Prefs.setOpenAtBoot(this, checked);
            updateBootPermissionButton();
        });
        allowBoot.setOnClickListener(v -> openOverlaySettings());

        if (saved == null) {
            // First start: look for the POS straight away.
            findPos();
        } else {
            connect.requestFocus();
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        updateBootPermissionButton();
    }

    @Override
    public void onBackPressed() {
        if (Prefs.server(this) != null) {
            openKds();
        } else {
            super.onBackPressed();
        }
    }

    private void connect() {
        if (busy) return;
        String url = PosServer.normalize(address.getText().toString());
        if (url == null) {
            showStatus("Type the POS address, for example 192.168.1.50:8080", true);
            address.requestFocus();
            return;
        }
        setBusy(true);
        saveAnyway.setVisibility(View.GONE);
        showStatus("Checking " + url.replace("http://", "") + " …", false);
        new Thread(() -> {
            String version = PosServer.check(url, 4000);
            main.post(() -> {
                setBusy(false);
                if (version != null) {
                    save(url);
                } else {
                    showStatus("No Gusto POS answered at " + url.replace("http://", "")
                            + ". Check the POS is running and this TV is on the same network as the POS.", true);
                    saveAnyway.setVisibility(View.VISIBLE);
                }
            });
        }).start();
    }

    private void findPos() {
        if (busy) return;
        List<String> own = PosFinder.localAddresses();
        if (own.isEmpty()) {
            showStatus("This TV is not connected to a network. Connect it to the restaurant Wi-Fi first.", true);
            return;
        }
        setBusy(true);
        saveAnyway.setVisibility(View.GONE);
        showStatus("Looking for the POS on the network (about 10 seconds) …", false);
        new Thread(() -> {
            String found = PosFinder.find();
            main.post(() -> {
                setBusy(false);
                if (found != null) {
                    address.setText(found.replace("http://", ""));
                    showStatus("Found the POS at " + found.replace("http://", ""), false);
                    save(found);
                } else {
                    showStatus("Couldn't find the POS. Make sure it is running, then type its address above. "
                            + "This TV is " + joinOrNone(own) + ", so the POS address should start the same way.", true);
                    address.requestFocus();
                }
            });
        }).start();
    }

    private void save(String url) {
        Prefs.setServer(this, url);
        openKds();
    }

    private void openKds() {
        Intent intent = new Intent(this, MainActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TASK);
        intent.putExtra(MainActivity.EXTRA_RELOAD, true);
        startActivity(intent);
        finish();
    }

    private void setBusy(boolean value) {
        busy = value;
        connect.setEnabled(!value);
        find.setEnabled(!value);
        if (!value) connect.requestFocus();
    }

    private void showStatus(String text, boolean isError) {
        status.setText(text);
        status.setTextColor(getResources().getColor(isError ? R.color.kds_error : R.color.kds_text));
    }

    /**
     * Android 10+ only lets an app open itself after boot if it may display
     * over other apps. Show a button to that setting when it's needed.
     */
    private void updateBootPermissionButton() {
        boolean needed = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                && openAtBoot.isChecked()
                && !Settings.canDrawOverlays(this);
        allowBoot.setVisibility(needed ? View.VISIBLE : View.GONE);
    }

    @android.annotation.TargetApi(Build.VERSION_CODES.M) // only shown on Android 10+
    private void openOverlaySettings() {
        try {
            startActivity(new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    Uri.parse("package:" + getPackageName())));
        } catch (Exception e) {
            showStatus("This TV has no setting for that. Open Gusto KDS from the home screen after the TV starts.", true);
            allowBoot.setVisibility(View.GONE);
        }
    }

    private static String joinOrNone(List<String> items) {
        return items.isEmpty() ? "not connected" : android.text.TextUtils.join(", ", items);
    }
}
