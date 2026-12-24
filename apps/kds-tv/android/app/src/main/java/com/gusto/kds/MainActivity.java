package com.gusto.kds;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

/**
 * Shows the KDS page that the POS serves at http://<POS>:8080/kds/ full
 * screen. The page itself comes from the POS, so POS updates also update
 * every kitchen screen; this app never needs reinstalling for KDS changes.
 */
public class MainActivity extends Activity {
    static final String EXTRA_RELOAD = "reload";

    private static final long RETRY_MS = 10_000;
    private static final long WATCH_MS = 30_000;
    /** Give up on a page load after this long (a dead address can hang for minutes). */
    private static final long LOAD_TIMEOUT_MS = 15_000;
    /** Search the network for a moved POS after this many failed page loads (10 s apart). */
    private static final int REDISCOVER_AFTER_LOADS = 3;
    /** ... or after this many failed checks (30 s apart) while the page is showing. */
    private static final int REDISCOVER_AFTER_CHECKS = 2;

    private final Handler main = new Handler(Looper.getMainLooper());

    private String server;
    private WebView web;
    private View errorPanel;
    private TextView errorTitle;
    private TextView errorText;
    private Button retryButton;

    /** POS version when the page was loaded; a change means the POS updated. */
    private String loadedVersion;
    private boolean mainFrameFailed;
    private int failedLoads;
    private int failedChecks;
    private boolean discovering;
    private boolean resumed;
    private int retryCountdown;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        server = Prefs.server(this);
        if (server == null) {
            startActivity(new Intent(this, SetupActivity.class));
            finish();
            return;
        }

        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        buildViews();
        loadKds();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        // Debug builds only: `am start ... --ez debug_crash true` tests KdsApp's restart.
        if (BuildConfig.DEBUG && intent.getBooleanExtra("debug_crash", false)) {
            main.post(() -> { throw new RuntimeException("debug_crash requested"); });
        }
        String latest = Prefs.server(this);
        if (latest == null) return;
        if (!latest.equals(server) || intent.getBooleanExtra(EXTRA_RELOAD, false)) {
            server = latest;
            loadKds();
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        hideSystemBars();
        if (web != null) web.onResume();
        resumed = true;
        main.removeCallbacks(watchPos);
        main.postDelayed(watchPos, WATCH_MS);
    }

    @Override
    protected void onPause() {
        // Keep the page running (orders keep arriving); only stop the checks.
        resumed = false;
        main.removeCallbacks(watchPos);
        super.onPause();
    }

    @Override
    protected void onDestroy() {
        main.removeCallbacksAndMessages(null);
        if (web != null) {
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) hideSystemBars();
    }

    /** Back or Menu on the remote opens the app menu instead of leaving. */
    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK || keyCode == KeyEvent.KEYCODE_MENU) {
            showMenu();
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    // ─── Views ───

    @SuppressLint("SetJavaScriptEnabled")
    private void buildViews() {
        FrameLayout root = new FrameLayout(this);
        root.setBackgroundColor(getResources().getColor(R.color.kds_background));

        web = new WebView(this);
        web.setBackgroundColor(getResources().getColor(R.color.kds_background));
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);           // KDS keeps settings in localStorage
        s.setMediaPlaybackRequiresUserGesture(false); // new-KOT chime without a tap
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setTextZoom(100);                     // ignore the TV's font-size setting
        // Honour the page's viewport width (the KDS lays out 1600 px wide on
        // TVs) and zoom out so the whole page fits the screen.
        s.setUseWideViewPort(true);
        s.setLoadWithOverviewMode(true);
        s.setSupportZoom(false);
        s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        web.setWebViewClient(new KdsClient());
        if (BuildConfig.DEBUG) WebView.setWebContentsDebuggingEnabled(true);
        root.addView(web, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        root.addView(buildErrorPanel(), new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);
    }

    private View buildErrorPanel() {
        LinearLayout panel = new LinearLayout(this);
        panel.setOrientation(LinearLayout.VERTICAL);
        panel.setGravity(Gravity.CENTER);
        panel.setBackgroundColor(getResources().getColor(R.color.kds_background));
        panel.setPadding(dp(48), dp(48), dp(48), dp(48));
        panel.setVisibility(View.GONE);
        panel.setClickable(true);

        TextView title = new TextView(this);
        errorTitle = title;
        title.setText("Can't reach the POS");
        title.setTextColor(getResources().getColor(R.color.kds_accent));
        title.setTextSize(30);
        title.setGravity(Gravity.CENTER);
        panel.addView(title);

        errorText = new TextView(this);
        errorText.setTextColor(getResources().getColor(R.color.kds_text));
        errorText.setTextSize(18);
        errorText.setGravity(Gravity.CENTER);
        errorText.setPadding(0, dp(16), 0, dp(24));
        panel.addView(errorText);

        LinearLayout buttons = new LinearLayout(this);
        buttons.setOrientation(LinearLayout.HORIZONTAL);
        buttons.setGravity(Gravity.CENTER);

        retryButton = new Button(this, null, 0, R.style.KdsButton);
        retryButton.setText("Try again now");
        retryButton.setTextSize(18);
        retryButton.setOnClickListener(v -> loadKds());
        buttons.addView(retryButton);

        Button change = new Button(this, null, 0, R.style.KdsButton);
        change.setText("Change POS address");
        change.setTextSize(18);
        change.setOnClickListener(v -> openSetup());
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.leftMargin = dp(16);
        buttons.addView(change, lp);

        panel.addView(buttons);
        errorPanel = panel;
        return panel;
    }

    // ─── Loading ───

    private void loadKds() {
        main.removeCallbacks(retryTick);
        main.removeCallbacks(loadTimeout);
        mainFrameFailed = false;
        if (web == null) return;
        // Never a black screen: say what we're doing until the page is up.
        errorTitle.setText("Connecting to the POS …");
        errorText.setText(server.replace("http://", ""));
        retryButton.setText("Try again now");
        errorPanel.setVisibility(View.VISIBLE);
        main.postDelayed(loadTimeout, LOAD_TIMEOUT_MS);
        web.clearCache(false);
        web.loadUrl(PosServer.kdsUrl(server));
        // Remember which POS version served this page (see watchPos), and its branch.
        final String target = server;
        new Thread(() -> {
            PosServer.Info info = PosServer.info(target, 5000);
            main.post(() -> {
                if (!target.equals(server)) return;
                loadedVersion = info == null ? null : info.version;
                if (info != null && !info.outletId.isEmpty()) Prefs.setOutletId(this, info.outletId);
            });
        }).start();
    }

    private final Runnable loadTimeout = () -> {
        if (web == null || mainFrameFailed) return;
        web.stopLoading();
        showError("the POS did not answer within " + (LOAD_TIMEOUT_MS / 1000) + " seconds");
    };

    private void showError(String detail) {
        main.removeCallbacks(loadTimeout);
        mainFrameFailed = true;
        errorTitle.setText("Can't reach the POS");
        errorText.setText("This screen is set to " + server.replace("http://", "") + ".\n"
                + "Check the POS computer is on and Gusto POS is running, "
                + "and that this TV is on the same network.\n\n(" + detail + ")");
        errorPanel.setVisibility(View.VISIBLE);
        retryButton.requestFocus();
        failedLoads++;
        // First failure: look for a moved POS straight away; then every few tries.
        if (failedLoads == 1 || failedLoads % REDISCOVER_AFTER_LOADS == 0) rediscover();
        if (discovering) errorText.append("\n\nSearching the network for the POS …");
        retryCountdown = (int) (RETRY_MS / 1000);
        main.removeCallbacks(retryTick);
        main.post(retryTick);
    }

    private final Runnable retryTick = new Runnable() {
        @Override
        public void run() {
            if (!mainFrameFailed) return;
            if (retryCountdown <= 0) {
                loadKds();
                return;
            }
            retryButton.setText("Try again now (" + retryCountdown + ")");
            retryCountdown--;
            main.postDelayed(this, 1000);
        }
    };

    /**
     * Every minute: if the POS has been updated since the page loaded, reload
     * so the kitchen gets the new KDS. Socket reconnects are handled by the
     * page itself.
     */
    private final Runnable watchPos = new Runnable() {
        @Override
        public void run() {
            final String expected = loadedVersion;
            new Thread(() -> {
                String now = PosServer.check(server, 5000);
                main.post(() -> {
                    if (now == null) {
                        failedChecks++;
                        if (failedChecks >= REDISCOVER_AFTER_CHECKS && !mainFrameFailed) rediscover();
                    } else {
                        failedChecks = 0;
                    }
                    if (now != null && expected != null && !now.equals(expected) && !mainFrameFailed) {
                        loadKds();
                    } else if (now != null && expected == null) {
                        loadedVersion = now;
                    }
                    main.removeCallbacks(watchPos);
                    if (resumed) main.postDelayed(watchPos, WATCH_MS);
                });
            }).start();
        }
    };

    /**
     * The POS didn't answer at its saved address. Its IP may have changed (the
     * router gave the POS computer a new one), so look for this branch's POS on
     * the network and switch to it if it moved.
     */
    private void rediscover() {
        if (discovering) return;
        discovering = true;
        final String outlet = Prefs.outletId(this);
        final String from = server;
        new Thread(() -> {
            String found = PosFinder.find(outlet);
            main.post(() -> {
                discovering = false;
                if (web == null || found == null || found.equals(from) || !from.equals(server)) return;
                server = found;
                Prefs.setServer(this, found);
                failedLoads = 0;
                failedChecks = 0;
                loadKds();
            });
        }).start();
    }

    private class KdsClient extends WebViewClient {
        /**
         * The POS answered and the page is drawing (Android 6+). Don't wait for
         * onPageFinished: that also waits for the web font from the internet,
         * which can hang when the restaurant's internet is down but the POS is fine.
         */
        @Override
        public void onPageCommitVisible(WebView view, String url) {
            if (!mainFrameFailed) {
                main.removeCallbacks(loadTimeout);
                failedLoads = 0;
                errorPanel.setVisibility(View.GONE);
            }
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            if (!mainFrameFailed) {
                main.removeCallbacks(loadTimeout);
                failedLoads = 0;
                errorPanel.setVisibility(View.GONE);
                retryButton.setText("Try again now");
                view.requestFocus();
            }
        }

        @Override
        public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && request.isForMainFrame()) {
                showError(String.valueOf(error.getDescription()));
            }
        }

        @SuppressWarnings("deprecation")
        @Override
        public void onReceivedError(WebView view, int errorCode, String description, String failingUrl) {
            // Android 5: the only error callback, and only for the main page.
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) showError(description);
        }

        @SuppressWarnings("deprecation")
        @Override
        public boolean shouldOverrideUrlLoading(WebView view, String url) {
            // Stay on the POS; never open other sites on the kitchen screen.
            Uri target = Uri.parse(url);
            Uri pos = Uri.parse(server);
            return !(pos.getHost() != null && pos.getHost().equals(target.getHost()));
        }

        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            // The page crashed (low memory on cheap TVs). Start fresh instead of closing.
            ViewGroup parent = (ViewGroup) view.getParent();
            if (parent != null) parent.removeView(view);
            view.destroy();
            web = null;
            recreate();
            return true;
        }
    }

    // ─── Menu ───

    private void showMenu() {
        // Android 10+ only lets the app reopen itself (at TV start, after a crash)
        // with "display over other apps"; offer it here until it is granted.
        final boolean askAutoStart = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
                && !android.provider.Settings.canDrawOverlays(this);
        String[] items = askAutoStart
                ? new String[] {"Reload KDS", "Change POS address", "Allow automatic restart (recommended)", "Exit Gusto KDS"}
                : new String[] {"Reload KDS", "Change POS address", "Exit Gusto KDS"};
        new AlertDialog.Builder(this)
                .setTitle("Gusto KDS " + BuildConfig.VERSION_NAME + "  ·  POS " + server.replace("http://", ""))
                .setItems(items, (d, which) -> {
                    String choice = items[which];
                    if (choice.startsWith("Reload")) loadKds();
                    else if (choice.startsWith("Change")) openSetup();
                    else if (choice.startsWith("Allow")) openAutoStartSettings();
                    else finish();
                })
                .setNegativeButton("Cancel", null)
                .show();
    }

    private void openAutoStartSettings() {
        try {
            startActivity(new Intent(android.provider.Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                    android.net.Uri.parse("package:" + getPackageName())));
        } catch (Exception e) {
            // Some TVs hide this setting; the setup screen explains the alternative.
            openSetup();
        }
    }

    private void openSetup() {
        startActivity(new Intent(this, SetupActivity.class));
    }

    private void hideSystemBars() {
        getWindow().getDecorView().setSystemUiVisibility(
                View.SYSTEM_UI_FLAG_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                        | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                        | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN);
        getWindow().getDecorView().setBackgroundColor(Color.BLACK);
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
