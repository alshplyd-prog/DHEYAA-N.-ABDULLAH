package com.alkarrar.mobile;

import android.Manifest;
import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothClass;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.bluetooth.BluetoothSocket;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.os.ParcelUuid;
import android.provider.Settings;
import android.util.Base64;
import android.util.Log;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.net.Uri;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.SharedPreferences;
import android.media.AudioAttributes;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.WebViewListener;
import android.content.pm.PackageInfo;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONArray;
import org.json.JSONObject;

public class MainActivity extends BridgeActivity {
    private static final String TAG = "AlkarrarNativeBT";
    private static final UUID SPP_UUID = UUID.fromString("00001101-0000-1000-8000-00805F9B34FB");
    private static final int PERMISSION_REQUEST_CODE = 404;
    private static final String MAIN_NOTIF_CHANNEL_ID = "alkarrar_main_channel_v2";
    private static final String LEGACY_MAIN_NOTIF_CHANNEL_ID = "alkarrar_main_channel";
    private static final AtomicInteger notifIdCounter = new AtomicInteger(2000);
    private static final String UPDATER_PREFS_NAME = "AlkarrarApkUpdater";
    private static final String KEY_DOWNLOADED_APK_PATH = "downloaded_apk_path";
    private static final String KEY_DOWNLOADED_APK_VERSION = "downloaded_apk_version";

    private BluetoothAdapter bluetoothAdapter;
    private BroadcastReceiver syncReceiver;
    private boolean webViewInterfaceAttached = false;
    private final AtomicBoolean isApkDownloading = new AtomicBoolean(false);
    private WebView activePrintWebView = null;

    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        try {
            getWindow().setSoftInputMode(android.view.WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN);
        } catch (Throwable ignored) {}

        try {
            bluetoothAdapter = getBtAdapter();
        } catch (Throwable e) {
            Log.w(TAG, "BluetoothAdapter init error: " + e.getMessage());
        }

        // Register receiver for sync & background pull events
        try {
            syncReceiver = new BroadcastReceiver() {
                @Override
                public void onReceive(Context context, Intent intent) {
                    String action = intent != null ? intent.getAction() : "";
                    Log.i(TAG, "Sync broadcast received in MainActivity: " + action);
                    if ("com.alkarrar.mobile.BACKGROUND_PULL_COMPLETE".equals(action)) {
                        triggerWebPullRefresh();
                    } else {
                        triggerWebPullRefresh();
                        triggerWebSync();
                    }
                }
            };
            IntentFilter filter = new IntentFilter("com.alkarrar.mobile.INTERNET_RESTORED");
            filter.addAction("com.alkarrar.mobile.BACKGROUND_PULL_COMPLETE");
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(syncReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
            } else {
                registerReceiver(syncReceiver, filter);
            }
        } catch (Throwable e) {
            Log.w(TAG, "Failed to register syncReceiver: " + e.getMessage());
        }

        // Register Native Bluetooth & Printer Javascript Interface safely
        setupWebViewInterface();
        ForegroundSyncService.setAppUiForeground(true);
        try {
            ForegroundSyncService.startSyncService(this);
        } catch (Throwable ignored) {}

        // Enqueue background sync worker (both immediate/connected and periodic 15m)
        try {
            SyncWorker.enqueueWork(this);
            SyncWorker.enqueuePeriodicWork(this);
        } catch (Throwable e) {
            Log.w(TAG, "SyncWorker init error: " + e.getMessage());
        }

        // Ensure main notification channel is registered immediately on launch
        ensureMainNotificationChannel();

        // Request all necessary permissions (Bluetooth, Location, Notifications) on startup
        checkAndRequestPermissions();

        // One-time battery optimization exemption prompt so OS does not kill background pull when screen is off
        try {
            SharedPreferences syncPrefs = getSharedPreferences("AlkarrarSync", Context.MODE_PRIVATE);
            if (!syncPrefs.getBoolean("alkarrar_battery_prompted_once", false)) {
                syncPrefs.edit().putBoolean("alkarrar_battery_prompted_once", true).apply();
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    android.os.PowerManager pm = (android.os.PowerManager) getSystemService(Context.POWER_SERVICE);
                    if (pm != null && !pm.isIgnoringBatteryOptimizations(getPackageName())) {
                        Intent batIntent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                        batIntent.setData(android.net.Uri.parse("package:" + getPackageName()));
                        batIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        startActivity(batIntent);
                    }
                }
            }
        } catch (Throwable ignored) {}
    }

    private void ensureMainNotificationChannel() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                if (manager != null) {
                    try {
                        manager.deleteNotificationChannel(LEGACY_MAIN_NOTIF_CHANNEL_ID);
                    } catch (Throwable ignored) {}
                    Uri soundUri = Uri.parse("android.resource://" + getPackageName() + "/" + R.raw.superqi_transfer);
                    AudioAttributes audioAttributes = new AudioAttributes.Builder()
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                        .build();
                    NotificationChannel channel = new NotificationChannel(
                        MAIN_NOTIF_CHANNEL_ID,
                        "تنبيهات الكرار للتقسيط",
                        NotificationManager.IMPORTANCE_HIGH
                    );
                    channel.setDescription("إشعارات وتنبيهات المبيعات والمواعيد والتعارضات المالية والديون");
                    channel.setSound(soundUri, audioAttributes);
                    channel.enableVibration(true);
                    channel.enableLights(true);
                    channel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
                    manager.createNotificationChannel(channel);
                }
            }
        } catch (Throwable e) {
            Log.w(TAG, "ensureMainNotificationChannel error: " + e.getMessage());
        }
    }

    @Override
    public void onResume() {
        super.onResume();
        ForegroundSyncService.setAppUiForeground(true);
        setupWebViewInterface();
        triggerWebPullRefresh();
        triggerWebSync(false);
        try {
            ForegroundSyncService.startSyncService(this);
        } catch (Throwable ignored) {}
        triggerApkResumeCheck();
    }

    @Override
    public void onPause() {
        ForegroundSyncService.setAppUiForeground(false);
        super.onPause();
        triggerWebSync(true);
        try {
            ForegroundSyncService.triggerUploadOnlyNow(this);
            SyncWorker.enqueueImmediateWork(this);
            SyncWorker.enqueuePeriodicWork(this);
        } catch (Throwable ignored) {}
    }

    @Override
    public void onStop() {
        ForegroundSyncService.setAppUiForeground(false);
        super.onStop();
        triggerWebSync(true);
        try {
            ForegroundSyncService.triggerUploadOnlyNow(this);
            SyncWorker.enqueueImmediateWork(this);
            SyncWorker.enqueuePeriodicWork(this);
        } catch (Throwable ignored) {}
    }

    @Override
    public void onDestroy() {
        ForegroundSyncService.setAppUiForeground(false);
        triggerWebSync(true);
        try {
            ForegroundSyncService.triggerUploadOnlyNow(this);
            SyncWorker.enqueueImmediateWork(this);
            SyncWorker.enqueuePeriodicWork(this);
        } catch (Throwable ignored) {}
        try {
            if (syncReceiver != null) {
                unregisterReceiver(syncReceiver);
            }
        } catch (Throwable ignored) {}
        super.onDestroy();
    }

    private void triggerWebPullRefresh() {
        try {
            if (getBridge() != null && getBridge().getWebView() != null) {
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        try {
                            WebView webView = getBridge().getWebView();
                            if (webView != null) {
                                webView.evaluateJavascript(
                                    "if (typeof window !== 'undefined' && typeof window.alkarrarOnBackgroundPull === 'function') {" +
                                    "  try { window.alkarrarOnBackgroundPull(); } catch (e) {}" +
                                    "}", null);
                            }
                        } catch (Throwable ignored) {}
                    }
                });
            }
        } catch (Throwable ignored) {}
    }

    private void triggerWebSync() {
        triggerWebSync(true);
    }

    private void triggerWebSync(final boolean sendBeaconFirst) {
        try {
            if (getBridge() != null && getBridge().getWebView() != null) {
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        try {
                            WebView webView = getBridge().getWebView();
                            if (webView != null) {
                                String script = sendBeaconFirst
                                    ? "if (typeof window !== 'undefined') {" +
                                      "  try { if (typeof window.alkarrarSendBeacon === 'function') { window.alkarrarSendBeacon(); } } catch (e) {}" +
                                      "  try { if (typeof window.alkarrarFlushQueue === 'function') { window.alkarrarFlushQueue(); } } catch (e) {}" +
                                      "}"
                                    : "if (typeof window !== 'undefined') {" +
                                      "  try { if (typeof window.alkarrarFlushQueue === 'function') { window.alkarrarFlushQueue(); } } catch (e) {}" +
                                      "}";
                                webView.evaluateJavascript(script, null);
                            }
                        } catch (Throwable ignored) {}
                    }
                });
            }
        } catch (Throwable ignored) {}
    }

    private void setupWebViewInterface() {
        try {
            if (getBridge() != null && getBridge().getWebView() != null) {
                WebView webView = getBridge().getWebView();
                ForegroundSyncService.setActiveWebView(webView);
                if (webViewInterfaceAttached) {
                    return;
                }
                webViewInterfaceAttached = true;

                WebSettings settings = webView.getSettings();
                settings.setJavaScriptEnabled(true);
                settings.setDomStorageEnabled(true);
                settings.setDatabaseEnabled(true);
                settings.setAllowFileAccess(true);
                settings.setAllowContentAccess(true);
                settings.setMediaPlaybackRequiresUserGesture(false);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.LOLLIPOP) {
                    settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
                    try {
                        CookieManager cookieManager = CookieManager.getInstance();
                        cookieManager.setAcceptCookie(true);
                        cookieManager.setAcceptThirdPartyCookies(webView, true);
                    } catch (Throwable ignored) {}
                }

                PrinterJavascriptInterface nativeInterface = new PrinterJavascriptInterface();
                webView.addJavascriptInterface(nativeInterface, "AndroidPrinter");
                webView.addJavascriptInterface(nativeInterface, "AndroidInterface");

                getBridge().addWebViewListener(new WebViewListener() {
                    @Override
                    public boolean onRenderProcessGone(final WebView view, RenderProcessGoneDetail detail) {
                        Log.w(TAG, "WebView render process gone (didCrash=" + (detail != null && detail.didCrash()) + "), recovering...");
                        runOnUiThread(new Runnable() {
                            @Override
                            public void run() {
                                try {
                                    if (getBridge() != null && getBridge().getWebView() != null) {
                                        getBridge().getWebView().reload();
                                    } else if (view != null) {
                                        view.reload();
                                    }
                                } catch (Throwable e) {
                                    Log.w(TAG, "WebView recovery reload failed: " + e.getMessage());
                                }
                            }
                        });
                        return true;
                    }
                });
            }
        } catch (Throwable e) {
            Log.w(TAG, "Failed to attach AndroidPrinter JavascriptInterface: " + e.getMessage());
        }
    }

    @Override
    public void onBackPressed() {
        super.onBackPressed();
    }

    private BluetoothAdapter getBtAdapter() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                BluetoothManager bm = (BluetoothManager) getSystemService(Context.BLUETOOTH_SERVICE);
                if (bm != null && bm.getAdapter() != null) {
                    bluetoothAdapter = bm.getAdapter();
                    return bluetoothAdapter;
                }
            }
            if (bluetoothAdapter == null) {
                bluetoothAdapter = BluetoothAdapter.getDefaultAdapter();
            }
        } catch (Throwable e) {
            Log.w(TAG, "getBtAdapter error: " + e.getMessage());
        }
        return bluetoothAdapter;
    }

    private boolean hasBtConnectPermission() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            return ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED;
        }
        return ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.BLUETOOTH) == PackageManager.PERMISSION_GRANTED;
    }

    private void requestBtPermissionsOnly() {
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                List<String> permissions = new ArrayList<>();
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED) {
                        permissions.add(Manifest.permission.BLUETOOTH_CONNECT);
                    }
                    if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.BLUETOOTH_SCAN) != PackageManager.PERMISSION_GRANTED) {
                        permissions.add(Manifest.permission.BLUETOOTH_SCAN);
                    }
                } else {
                    if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.BLUETOOTH) != PackageManager.PERMISSION_GRANTED) {
                        permissions.add(Manifest.permission.BLUETOOTH);
                    }
                    if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.BLUETOOTH_ADMIN) != PackageManager.PERMISSION_GRANTED) {
                        permissions.add(Manifest.permission.BLUETOOTH_ADMIN);
                    }
                    if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
                        permissions.add(Manifest.permission.ACCESS_FINE_LOCATION);
                    }
                }
                if (!permissions.isEmpty()) {
                    ActivityCompat.requestPermissions(MainActivity.this, permissions.toArray(new String[0]), PERMISSION_REQUEST_CODE);
                }
            }
        });
    }

    private void checkAndRequestPermissions() {
        runOnUiThread(new Runnable() {
            @Override
            public void run() {
                List<String> permissions = new ArrayList<>();

                // 1. Notification Permission (Android 13+ / API 33+)
                if (Build.VERSION.SDK_INT >= 33) {
                    if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                        permissions.add(Manifest.permission.POST_NOTIFICATIONS);
                    }
                }

                // 2. Bluetooth Permissions (Android 12+ vs Legacy)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.BLUETOOTH_CONNECT) != PackageManager.PERMISSION_GRANTED) {
                        permissions.add(Manifest.permission.BLUETOOTH_CONNECT);
                    }
                    if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.BLUETOOTH_SCAN) != PackageManager.PERMISSION_GRANTED) {
                        permissions.add(Manifest.permission.BLUETOOTH_SCAN);
                    }
                    if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.BLUETOOTH_ADVERTISE) != PackageManager.PERMISSION_GRANTED) {
                        permissions.add(Manifest.permission.BLUETOOTH_ADVERTISE);
                    }
                } else {
                    if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.BLUETOOTH) != PackageManager.PERMISSION_GRANTED) {
                        permissions.add(Manifest.permission.BLUETOOTH);
                    }
                    if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.BLUETOOTH_ADMIN) != PackageManager.PERMISSION_GRANTED) {
                        permissions.add(Manifest.permission.BLUETOOTH_ADMIN);
                    }
                }

                // 3. Location Permissions (Needed for Bluetooth scanning and network binding)
                if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
                    permissions.add(Manifest.permission.ACCESS_FINE_LOCATION);
                }
                if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.ACCESS_COARSE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
                    permissions.add(Manifest.permission.ACCESS_COARSE_LOCATION);
                }

                // 4. Storage Permissions (Android 12 and below)
                if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.S_V2) {
                    if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.READ_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
                        permissions.add(Manifest.permission.READ_EXTERNAL_STORAGE);
                    }
                    if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.WRITE_EXTERNAL_STORAGE) != PackageManager.PERMISSION_GRANTED) {
                        permissions.add(Manifest.permission.WRITE_EXTERNAL_STORAGE);
                    }
                }

                if (!permissions.isEmpty()) {
                    ActivityCompat.requestPermissions(MainActivity.this, permissions.toArray(new String[0]), PERMISSION_REQUEST_CODE);
                }
            }
        });
    }

    private void checkAndPromptBatteryOptimization() {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                android.os.PowerManager pm = (android.os.PowerManager) getSystemService(Context.POWER_SERVICE);
                if (pm != null && !pm.isIgnoringBatteryOptimizations(getPackageName())) {
                    Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                    intent.setData(android.net.Uri.parse("package:" + getPackageName()));
                    intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(intent);
                }
            }
            // Check exact alarms permission for Android 12+ (API 31+)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                android.app.AlarmManager am = (android.app.AlarmManager) getSystemService(Context.ALARM_SERVICE);
                if (am != null && !am.canScheduleExactAlarms()) {
                    Intent intent = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM);
                    intent.setData(android.net.Uri.parse("package:" + getPackageName()));
                    intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(intent);
                }
            }
        } catch (Throwable e) {
            Log.w(TAG, "checkAndPromptBatteryOptimization note: " + e.getMessage());
        }
    }

    public class PrinterJavascriptInterface {
        @JavascriptInterface
        public boolean isNative() {
            return true;
        }

        @JavascriptInterface
        public void hideSoftKeyboard() {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        getWindow().setSoftInputMode(android.view.WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_HIDDEN);
                        android.view.inputmethod.InputMethodManager imm =
                            (android.view.inputmethod.InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
                        if (imm != null) {
                            WebView webView = getBridge() != null ? getBridge().getWebView() : null;
                            if (webView != null) {
                                imm.hideSoftInputFromWindow(webView.getWindowToken(), 0);
                            }
                            android.view.View focused = getCurrentFocus();
                            if (focused != null) {
                                imm.hideSoftInputFromWindow(focused.getWindowToken(), 0);
                            }
                        }
                    } catch (Throwable ignored) {}
                }
            });
        }

        @JavascriptInterface
        public boolean isBluetoothEnabled() {
            BluetoothAdapter adapter = getBtAdapter();
            if (adapter == null) return false;
            try {
                return adapter.isEnabled();
            } catch (Throwable e) {
                return false;
            }
        }

        @JavascriptInterface
        public boolean hasBluetoothPermissions() {
            return hasBtConnectPermission();
        }

        @JavascriptInterface
        public void requestBluetoothPermissionsOnly() {
            requestBtPermissionsOnly();
        }

        @JavascriptInterface
        public boolean enableBluetooth() {
            BluetoothAdapter adapter = getBtAdapter();
            if (adapter == null) return false;
            try {
                if (adapter.isEnabled()) return true;
                if (!hasBtConnectPermission()) {
                    requestBtPermissionsOnly();
                    return false;
                }
                if (Build.VERSION.SDK_INT < 33) {
                    try {
                        if (adapter.enable()) {
                            return true;
                        }
                    } catch (SecurityException se) {
                        Log.w(TAG, "SecurityException on enable(): " + se.getMessage());
                    }
                }
                // Android 13+ (or if programmatic enable fails): prompt user with standard Bluetooth enable dialog
                try {
                    Intent enableBtIntent = new Intent(BluetoothAdapter.ACTION_REQUEST_ENABLE);
                    enableBtIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(enableBtIntent);
                } catch (Throwable t) {
                    Log.w(TAG, "ACTION_REQUEST_ENABLE fallback failed: " + t.getMessage());
                }
                return adapter.isEnabled();
            } catch (SecurityException se) {
                Log.w(TAG, "SecurityException on enableBluetooth(): " + se.getMessage());
                return false;
            }
        }

        @JavascriptInterface
        public void requestPermissions() {
            checkAndRequestPermissions();
        }

        @JavascriptInterface
        public void requestAllAndroidPermissions() {
            checkAndRequestPermissions();
            checkAndPromptBatteryOptimization();
        }

        @JavascriptInterface
        public void requestExactAlarmPermission() {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    android.app.AlarmManager am = (android.app.AlarmManager) getSystemService(Context.ALARM_SERVICE);
                    if (am != null && !am.canScheduleExactAlarms()) {
                        Intent intent = new Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM);
                        intent.setData(android.net.Uri.parse("package:" + getPackageName()));
                        intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        startActivity(intent);
                    }
                }
            } catch (Throwable e) {
                Log.w(TAG, "requestExactAlarmPermission error: " + e.getMessage());
            }
        }

        @JavascriptInterface
        public boolean hasOverlayPermission() {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    return Settings.canDrawOverlays(MainActivity.this);
                }
                return true;
            } catch (Throwable e) {
                Log.w(TAG, "hasOverlayPermission check error: " + e.getMessage());
                return false;
            }
        }

        @JavascriptInterface
        public boolean hasNotificationPermission() {
            try {
                boolean enabled = NotificationManagerCompat.from(MainActivity.this).areNotificationsEnabled();
                if (!enabled) return false;
                if (Build.VERSION.SDK_INT >= 33) {
                    return ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
                }
                return true;
            } catch (Throwable e) {
                Log.w(TAG, "hasNotificationPermission error: " + e.getMessage());
                return false;
            }
        }

        @JavascriptInterface
        public void requestNotificationPermission() {
            ensureMainNotificationChannel();
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        if (Build.VERSION.SDK_INT >= 33) {
                            if (ContextCompat.checkSelfPermission(MainActivity.this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                                ActivityCompat.requestPermissions(
                                    MainActivity.this,
                                    new String[]{Manifest.permission.POST_NOTIFICATIONS},
                                    PERMISSION_REQUEST_CODE
                                );
                                return;
                            }
                        }
                        if (!NotificationManagerCompat.from(MainActivity.this).areNotificationsEnabled()) {
                            Intent intent = new Intent();
                            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                                intent.setAction(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
                                intent.putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName());
                            } else {
                                intent.setAction(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                                intent.setData(android.net.Uri.parse("package:" + getPackageName()));
                            }
                            intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            startActivity(intent);
                        }
                    } catch (Throwable e) {
                        Log.w(TAG, "requestNotificationPermission error: " + e.getMessage());
                    }
                }
            });
        }

        @JavascriptInterface
        public String getPulledSnapshot() {
            try {
                File file = new File(getFilesDir(), "alkarrar_background_pulled_snapshot.json");
                if (file.exists() && file.length() > 2) {
                    try (FileInputStream fis = new FileInputStream(file);
                         ByteArrayOutputStream baos = new ByteArrayOutputStream()) {
                        byte[] buf = new byte[16384];
                        int len;
                        while ((len = fis.read(buf)) != -1) {
                            baos.write(buf, 0, len);
                        }
                        String content = baos.toString("UTF-8").trim();
                        if (content.startsWith("{")) {
                            return content;
                        }
                    } catch (Throwable ignored) {}
                }
                SharedPreferences prefs = getSharedPreferences("AlkarrarSync", Context.MODE_PRIVATE);
                String prefsSnapshot = prefs.getString("alkarrar_background_pulled_snapshot", null);
                if (prefsSnapshot != null && prefsSnapshot.trim().startsWith("{")) {
                    return prefsSnapshot.trim();
                }
            } catch (Throwable e) {
                Log.w(TAG, "getPulledSnapshot error: " + e.getMessage());
            }
            return "";
        }

        @JavascriptInterface
        public long getPulledSnapshotTimestamp() {
            try {
                return ForegroundSyncService.getNativePulledSnapshotTimestamp(MainActivity.this);
            } catch (Throwable e) {
                return 0L;
            }
        }

        @JavascriptInterface
        public void syncCurrentRepToNative(String repJson) {
            try {
                ForegroundSyncService.saveCurrentRepFromWeb(MainActivity.this, repJson);
            } catch (Throwable e) {
                Log.w(TAG, "syncCurrentRepToNative error: " + e.getMessage());
            }
        }

        @JavascriptInterface
        public boolean showNotification(String title, String body) {
            return showNotificationWithTag(title, body, null);
        }

        @JavascriptInterface
        public boolean showNotificationWithTag(String title, String body, String tag) {
            try {
                if (!hasNotificationPermission()) {
                    return false;
                }
                NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
                if (manager == null) return false;

                ensureMainNotificationChannel();

                String cleanTag = (tag != null && !tag.trim().isEmpty()) ? tag.trim() : null;
                if (cleanTag != null) {
                    ForegroundSyncService.markNativeTagNotified(MainActivity.this, cleanTag);
                }

                Intent intent = getPackageManager().getLaunchIntentForPackage(getPackageName());
                if (intent == null) {
                    intent = new Intent(MainActivity.this, MainActivity.class);
                }
                intent.setFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
                int notifId = cleanTag != null
                    ? ((cleanTag.hashCode() & 0x7fffffff) % 1000000 + 10000)
                    : notifIdCounter.incrementAndGet();
                PendingIntent pendingIntent = PendingIntent.getActivity(
                    MainActivity.this,
                    notifId,
                    intent,
                    PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0)
                );

                String safeTitle = (title != null && !title.trim().isEmpty()) ? title : "الكرار للتقسيط";
                String safeBody = body != null ? body : "";

                Uri soundUri = Uri.parse("android.resource://" + getPackageName() + "/" + R.raw.superqi_transfer);
                NotificationCompat.Builder builder = new NotificationCompat.Builder(MainActivity.this, MAIN_NOTIF_CHANNEL_ID)
                    .setContentTitle(safeTitle)
                    .setContentText(safeBody)
                    .setStyle(new NotificationCompat.BigTextStyle().bigText(safeBody))
                    .setSmallIcon(R.mipmap.ic_launcher)
                    .setAutoCancel(true)
                    .setPriority(NotificationCompat.PRIORITY_HIGH)
                    .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                    .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                    .setSound(soundUri)
                    .setDefaults(Notification.DEFAULT_VIBRATE | Notification.DEFAULT_LIGHTS)
                    .setContentIntent(pendingIntent);

                if (cleanTag != null) {
                    manager.notify(cleanTag, notifId, builder.build());
                } else {
                    manager.notify(notifId, builder.build());
                }
                return true;
            } catch (Throwable e) {
                Log.w(TAG, "Native showNotification error: " + e.getMessage());
                return false;
            }
        }

        @JavascriptInterface
        public void requestOverlayPermission() {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    Intent intent = new Intent(
                        Settings.ACTION_MANAGE_OVERLAY_PERMISSION,
                        android.net.Uri.parse("package:" + getPackageName())
                    );
                    intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(intent);
                    return;
                }
            } catch (Throwable e) {
                Log.w(TAG, "requestOverlayPermission with package URI failed, attempting OEM & general fallback: " + e.getMessage());
            }

            // OEM-specific fallback for Xiaomi / MIUI / HyperOS
            String manufacturer = Build.MANUFACTURER.toLowerCase();
            if (manufacturer.contains("xiaomi") || manufacturer.contains("redmi") || manufacturer.contains("poco")) {
                try {
                    Intent miuiIntent = new Intent("miui.intent.action.APP_PERM_EDITOR");
                    miuiIntent.setClassName("com.miui.securitycenter", "com.miui.permcenter.permissions.PermissionsEditorActivity");
                    miuiIntent.putExtra("extra_pkgname", getPackageName());
                    miuiIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(miuiIntent);
                    return;
                } catch (Throwable ignored) {}
            }

            // General list fallback
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    Intent fallbackIntent = new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION);
                    fallbackIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(fallbackIntent);
                    return;
                }
            } catch (Throwable ignored) {}

            // Final fallback: Application Details Settings
            openAppSettings();
        }

        @JavascriptInterface
        public void openAppSettings() {
            try {
                Intent appSettings = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                appSettings.setData(android.net.Uri.parse("package:" + getPackageName()));
                appSettings.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(appSettings);
            } catch (Throwable e) {
                Log.e(TAG, "openAppSettings error: " + e.getMessage());
            }
        }

        @JavascriptInterface
        public void openOverlaySettings() {
            requestOverlayPermission();
        }

        @JavascriptInterface
        public void requestSystemAlertWindow() {
            requestOverlayPermission();
        }

        @JavascriptInterface
        public boolean isIgnoringBatteryOptimizations() {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    android.os.PowerManager pm = (android.os.PowerManager) getSystemService(android.content.Context.POWER_SERVICE);
                    return pm != null && pm.isIgnoringBatteryOptimizations(getPackageName());
                }
                return true;
            } catch (Throwable e) {
                return false;
            }
        }

        @JavascriptInterface
        public void requestIgnoreBatteryOptimizations() {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    String packageName = getPackageName();
                    android.os.PowerManager pm = (android.os.PowerManager) getSystemService(android.content.Context.POWER_SERVICE);
                    if (pm != null && !pm.isIgnoringBatteryOptimizations(packageName)) {
                        try {
                            Intent intent = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS);
                            intent.setData(android.net.Uri.parse("package:" + packageName));
                            intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                            startActivity(intent);
                            return;
                        } catch (Throwable ignored) {}

                        // Fallback to IGNORE_BATTERY_OPTIMIZATION_SETTINGS
                        Intent generalIntent = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
                        generalIntent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        startActivity(generalIntent);
                    }
                }
            } catch (Exception e) {
                Log.e(TAG, "requestIgnoreBatteryOptimizations error: " + e.getMessage());
            }
        }

        @JavascriptInterface
        public void openBatterySettings() {
            try {
                Intent intent = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
                intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(intent);
            } catch (Throwable e) {
                requestIgnoreBatteryOptimizations();
            }
        }

        @JavascriptInterface
        public void openAutoStartSettings() {
            try {
                String manufacturer = Build.MANUFACTURER.toLowerCase();
                Intent intent = new Intent();
                intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);

                if (manufacturer.contains("xiaomi") || manufacturer.contains("redmi") || manufacturer.contains("poco")) {
                    intent.setComponent(new android.content.ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"));
                } else if (manufacturer.contains("huawei") || manufacturer.contains("honor")) {
                    intent.setComponent(new android.content.ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"));
                } else if (manufacturer.contains("oppo") || manufacturer.contains("realme")) {
                    intent.setComponent(new android.content.ComponentName("com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"));
                } else if (manufacturer.contains("vivo") || manufacturer.contains("iqoo")) {
                    intent.setComponent(new android.content.ComponentName("com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"));
                } else if (manufacturer.contains("samsung")) {
                    intent.setComponent(new android.content.ComponentName("com.samsung.android.lool", "com.samsung.android.sm.ui.battery.BatteryActivity"));
                } else {
                    intent.setAction(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                    intent.setData(android.net.Uri.parse("package:" + getPackageName()));
                }
                startActivity(intent);
            } catch (Throwable e) {
                Log.w(TAG, "Specific auto-start intent failed, opening general app settings: " + e.getMessage());
                try {
                    Intent appSettings = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
                    appSettings.setData(android.net.Uri.parse("package:" + getPackageName()));
                    appSettings.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(appSettings);
                } catch (Throwable ignored) {}
            }
        }

        @JavascriptInterface
        public void setKeepScreenOn(final boolean keepOn) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        if (keepOn) {
                            getWindow().addFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                        } else {
                            getWindow().clearFlags(android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                        }
                    } catch (Throwable ignored) {}
                }
            });
        }

        @JavascriptInterface
        public boolean isKeepScreenOn() {
            try {
                int flags = getWindow().getAttributes().flags;
                return (flags & android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) != 0;
            } catch (Throwable e) {
                return false;
            }
        }

        @JavascriptInterface
        public void requestBackgroundExecution() {
            requestIgnoreBatteryOptimizations();
        }

        @JavascriptInterface
        public void enableBackgroundSync() {
            requestIgnoreBatteryOptimizations();
        }

        @JavascriptInterface
        public void syncPendingQueueToNative(String queueJson, String serverUrl) {
            try {
                ForegroundSyncService.persistPendingQueueFromWeb(MainActivity.this, queueJson, serverUrl);
            } catch (Throwable e) {
                Log.w(TAG, "Error in syncPendingQueueToNative: " + e.getMessage());
            }
        }

        @JavascriptInterface
        public String getPendingQueueFromNative() {
            try {
                return ForegroundSyncService.readNativePendingQueue(MainActivity.this);
            } catch (Throwable e) {
                Log.w(TAG, "Error in getPendingQueueFromNative: " + e.getMessage());
                return "[]";
            }
        }

        @JavascriptInterface
        public String consumeNativeSyncedIds() {
            try {
                return ForegroundSyncService.consumeNativeSyncedIds(MainActivity.this);
            } catch (Throwable e) {
                Log.w(TAG, "Error in consumeNativeSyncedIds: " + e.getMessage());
                return "[]";
            }
        }

        @JavascriptInterface
        public void triggerBackgroundSyncNow() {
            try {
                ForegroundSyncService.triggerUploadOnlyNow(MainActivity.this);
                SyncWorker.enqueueImmediateWork(MainActivity.this);
            } catch (Throwable e) {
                Log.w(TAG, "Error in triggerBackgroundSyncNow: " + e.getMessage());
            }
        }

        @JavascriptInterface
        public void triggerImmediateCloseSync(final String queueJson, final String serverUrl) {
            try {
                if (queueJson != null && !queueJson.trim().isEmpty()) {
                    ForegroundSyncService.persistPendingQueueFromWeb(MainActivity.this, queueJson, serverUrl);
                }
                ForegroundSyncService.triggerUploadOnlyNow(MainActivity.this);
                SyncWorker.enqueueImmediateWork(MainActivity.this);
            } catch (Throwable e) {
                Log.w(TAG, "Error in triggerImmediateCloseSync: " + e.getMessage());
            }
        }

        @JavascriptInterface
        public void openBluetoothSettings() {
            try {
                Intent intent = new Intent(Settings.ACTION_BLUETOOTH_SETTINGS);
                intent.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(intent);
            } catch (Exception e) {
                Log.e(TAG, "openBluetoothSettings error: " + e.getMessage());
            }
        }

        private boolean looksLikeThermalPrinter(BluetoothDevice device, String nameLower) {
            if (nameLower != null && !nameLower.isEmpty()) {
                if (nameLower.contains("print") || nameLower.contains("pos") || nameLower.contains("thermal") ||
                    nameLower.contains("mpt") || nameLower.contains("mtp") || nameLower.contains("pt-") ||
                    nameLower.contains("pt2") || nameLower.contains("rpp") || nameLower.contains("rp") ||
                    nameLower.contains("zj") || nameLower.contains("xp") || nameLower.contains("xprinter") ||
                    nameLower.contains("gprinter") || nameLower.contains("rongta") || nameLower.contains("bixolon") ||
                    nameLower.contains("epson") || nameLower.contains("star") || nameLower.contains("sunmi") ||
                    nameLower.contains("58") || nameLower.contains("80") || nameLower.contains("6ba1") ||
                    nameLower.contains("inner") || nameLower.contains("spp") || nameLower.contains("hoin") ||
                    nameLower.contains("gooj") || nameLower.contains("peripage") || nameLower.contains("phomemo") ||
                    nameLower.contains("munbyn") || nameLower.contains("nyear") || nameLower.contains("zebra") ||
                    nameLower.contains("tsc") || nameLower.contains("seiko") || nameLower.contains("citizen") ||
                    nameLower.contains("brother") || nameLower.contains("honeywell") || nameLower.contains("cashino") ||
                    nameLower.contains("sprt") || nameLower.contains("xinye") || nameLower.contains("mht") ||
                    nameLower.contains("gp-") || nameLower.contains("qs-") || nameLower.contains("b21") ||
                    nameLower.contains("d11") || nameLower.contains("m110") || nameLower.contains("hc-0") ||
                    nameLower.contains("bt-0") || nameLower.contains("label") || nameLower.contains("receipt") ||
                    nameLower.contains("ticket") || nameLower.contains("طابعة")) {
                    return true;
                }
            }
            try {
                ParcelUuid[] uuids = device.getUuids();
                if (uuids != null) {
                    for (ParcelUuid pu : uuids) {
                        if (pu != null && pu.getUuid() != null) {
                            String u = pu.getUuid().toString().toLowerCase();
                            if (u.startsWith("00001101") || u.startsWith("000018f0") || u.startsWith("e7810a71")) {
                                return true;
                            }
                        }
                    }
                }
            } catch (Throwable ignored) {}
            return false;
        }

        @JavascriptInterface
        public String getBondedDevicesStatus() {
            JSONObject result = new JSONObject();
            JSONArray devicesArray = new JSONArray();
            JSONArray excludedArray = new JSONArray();
            try {
                result.put("ok", false);
                result.put("permissionDenied", false);
                result.put("bluetoothOff", false);
                result.put("adapterUnavailable", false);
                result.put("totalBondedRaw", 0);

                BluetoothAdapter adapter = getBtAdapter();
                if (adapter == null) {
                    result.put("adapterUnavailable", true);
                    result.put("error", "جهاز البلوتوث غير متوفر في هذا الهاتف");
                    result.put("devices", devicesArray);
                    result.put("otherDevices", excludedArray);
                    return result.toString();
                }

                if (!hasBtConnectPermission()) {
                    result.put("permissionDenied", true);
                    result.put("error", "يرجى السماح بصلاحية الأجهزة القريبة (البلوتوث) لعرض الطابعات المقترنة");
                    result.put("devices", devicesArray);
                    result.put("otherDevices", excludedArray);
                    return result.toString();
                }

                if (!adapter.isEnabled()) {
                    result.put("bluetoothOff", true);
                    result.put("error", "البلوتوث مغلق حالياً. يرجى تشغيل البلوتوث أولاً");
                    result.put("devices", devicesArray);
                    result.put("otherDevices", excludedArray);
                    return result.toString();
                }

                List<BluetoothDevice> allCandidates = new ArrayList<>();
                java.util.HashSet<String> seenAddresses = new java.util.HashSet<>();

                Set<BluetoothDevice> pairedDevices = adapter.getBondedDevices();
                if (pairedDevices != null) {
                    for (BluetoothDevice d : pairedDevices) {
                        if (d != null && d.getBondState() == BluetoothDevice.BOND_BONDED) {
                            String a = d.getAddress() != null ? d.getAddress() : "";
                            if (!a.isEmpty() && seenAddresses.add(a)) {
                                allCandidates.add(d);
                            }
                        }
                    }
                }

                // Also include currently connected BLE GATT devices (e.g. BLE-only printers)
                try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                        BluetoothManager bm = (BluetoothManager) getSystemService(Context.BLUETOOTH_SERVICE);
                        if (bm != null) {
                            List<BluetoothDevice> gattConnected = bm.getConnectedDevices(BluetoothProfile.GATT);
                            if (gattConnected != null) {
                                for (BluetoothDevice d : gattConnected) {
                                    if (d != null) {
                                        String a = d.getAddress() != null ? d.getAddress() : "";
                                        if (!a.isEmpty() && seenAddresses.add(a)) {
                                            allCandidates.add(d);
                                        }
                                    }
                                }
                            }
                        }
                    }
                } catch (Throwable ignored) {}

                result.put("totalBondedRaw", allCandidates.size());

                List<JSONObject> priorityList = new ArrayList<>();
                List<JSONObject> otherList = new ArrayList<>();
                List<JSONObject> filteredOutList = new ArrayList<>();

                for (BluetoothDevice device : allCandidates) {
                    String name = null;
                    try {
                        name = device.getName();
                    } catch (Throwable ignored) {}
                    if ((name == null || name.trim().isEmpty()) && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                        try {
                            name = device.getAlias();
                        } catch (Throwable ignored) {}
                    }
                    String addr = device.getAddress() != null ? device.getAddress() : "";
                    String nameLower = name != null ? name.toLowerCase().trim() : "";

                    boolean looksLikePrinter = looksLikeThermalPrinter(device, nameLower);
                    BluetoothClass btClass = null;
                    try {
                        btClass = device.getBluetoothClass();
                    } catch (Throwable ignored) {}
                    int majorClass = btClass != null ? btClass.getMajorDeviceClass() : -1;

                    boolean isConnected = false;
                    try {
                        java.lang.reflect.Method m = device.getClass().getMethod("isConnected");
                        Object res = m.invoke(device);
                        if (res instanceof Boolean) {
                            isConnected = (Boolean) res;
                        }
                    } catch (Throwable ignored) {}

                    boolean isImagingPrinter = (majorClass == BluetoothClass.Device.Major.IMAGING);

                    JSONObject obj = new JSONObject();
                    obj.put("name", name != null && !name.trim().isEmpty() ? name.trim() : "طابعة بلوتوث (" + addr + ")");
                    obj.put("address", addr);
                    obj.put("id", addr);
                    obj.put("connected", isConnected);
                    obj.put("isPrinter", isImagingPrinter || looksLikePrinter);

                    boolean isObviousNonPrinter = !looksLikePrinter && !isImagingPrinter && (
                        majorClass == BluetoothClass.Device.Major.AUDIO_VIDEO ||
                        majorClass == BluetoothClass.Device.Major.WEARABLE ||
                        majorClass == BluetoothClass.Device.Major.HEALTH ||
                        majorClass == BluetoothClass.Device.Major.TOY ||
                        majorClass == BluetoothClass.Device.Major.PHONE
                    );

                    if (isObviousNonPrinter) {
                        filteredOutList.add(obj);
                    } else if (isConnected || isImagingPrinter || looksLikePrinter) {
                        priorityList.add(obj);
                    } else {
                        otherList.add(obj);
                    }
                }

                for (JSONObject obj : priorityList) {
                    devicesArray.put(obj);
                }
                for (JSONObject obj : otherList) {
                    devicesArray.put(obj);
                }
                for (JSONObject obj : filteredOutList) {
                    excludedArray.put(obj);
                }

                result.put("ok", true);
                result.put("devices", devicesArray);
                result.put("otherDevices", excludedArray);
            } catch (SecurityException se) {
                Log.w(TAG, "SecurityException in getBondedDevicesStatus: " + se.getMessage());
                try {
                    result.put("permissionDenied", true);
                    result.put("error", "صلاحية البلوتوث مرفوضة من النظام");
                    result.put("devices", devicesArray);
                    result.put("otherDevices", excludedArray);
                } catch (Exception ignored) {}
            } catch (Exception e) {
                Log.e(TAG, "Error in getBondedDevicesStatus: " + e.getMessage());
                try {
                    result.put("error", e.getMessage());
                    result.put("devices", devicesArray);
                    result.put("otherDevices", excludedArray);
                } catch (Exception ignored) {}
            }
            return result.toString();
        }

        @JavascriptInterface
        public String getBondedDevices() {
            try {
                String statusStr = getBondedDevicesStatus();
                JSONObject status = new JSONObject(statusStr);
                JSONArray devices = status.optJSONArray("devices");
                if (devices != null && devices.length() > 0) {
                    return devices.toString();
                }
                JSONArray otherDevices = status.optJSONArray("otherDevices");
                if (otherDevices != null && otherDevices.length() > 0 && (devices == null || devices.length() == 0)) {
                    // Fallback: if all bonded devices were filtered out by BluetoothClass, still return them so paired printers are never hidden
                    return otherDevices.toString();
                }
            } catch (Exception e) {
                Log.e(TAG, "Error in getBondedDevices: " + e.getMessage());
            }
            return "[]";
        }

        @JavascriptInterface
        public String printBase64Bytes(String targetAddressOrName, String base64Data) {
            if (bluetoothAdapter == null || !bluetoothAdapter.isEnabled()) {
                return "{\"success\": false, \"message\": \"البلوتوث غير مفعّل على الهاتف. يرجى تشغيله\"}";
            }

            BluetoothDevice targetDevice = findDevice(targetAddressOrName);
            if (targetDevice == null) {
                return "{\"success\": false, \"message\": \"لم يتم العثور على الطابعة المقترنة. يرجى الاقتران بالطابعة في إعدادات بلوتوث الهاتف أولاً\"}";
            }

            BluetoothSocket socket = null;
            OutputStream outStream = null;

            try {
                byte[] rawBytes = Base64.decode(base64Data, Base64.DEFAULT);

                // Cancel discovery before connecting to speed up connection
                try {
                    bluetoothAdapter.cancelDiscovery();
                } catch (Exception ignored) {}

                // Method 1: Standard SPP RFCOMM socket
                try {
                    socket = targetDevice.createRfcommSocketToServiceRecord(SPP_UUID);
                    socket.connect();
                } catch (Exception connErr) {
                    Log.w(TAG, "Standard SPP socket failed, trying fallback port 1: " + connErr.getMessage());
                    // Method 2: Reflection fallback for generic POS thermal printers
                    try {
                        if (socket != null) {
                            try { socket.close(); } catch (Exception ignored) {}
                        }
                        java.lang.reflect.Method m = targetDevice.getClass().getMethod("createRfcommSocket", new Class[]{int.class});
                        socket = (BluetoothSocket) m.invoke(targetDevice, 1);
                        if (socket != null) {
                            socket.connect();
                        }
                    } catch (Exception reflectionErr) {
                        Log.e(TAG, "Reflection fallback connection failed: " + reflectionErr.getMessage());
                        throw connErr;
                    }
                }

                if (socket != null && socket.isConnected()) {
                    outStream = socket.getOutputStream();
                    outStream.write(rawBytes);
                    outStream.flush();

                    // Short sleep to allow hardware buffer to print cleanly
                    Thread.sleep(200);

                    return "{\"success\": true, \"message\": \"تمت الطباعة المباشرة بنجاح\"}";
                } else {
                    return "{\"success\": false, \"message\": \"تعذر فتح قناة الاتصال مع الطابعة\"}";
                }
            } catch (Exception e) {
                Log.e(TAG, "Print error: " + e.getMessage());
                return "{\"success\": false, \"message\": \"فشل الاتصال بالطابعة: " + (e.getMessage() != null ? e.getMessage() : "خطأ غير معروف") + "\"}";
            } finally {
                if (outStream != null) {
                    try { outStream.close(); } catch (Exception ignored) {}
                }
                if (socket != null) {
                    try { socket.close(); } catch (Exception ignored) {}
                }
            }
        }

        @JavascriptInterface
        public String printReceiptText(String targetAddressOrName, String text) {
            byte[] textBytes = text.getBytes(StandardCharsets.UTF_8);
            String base64 = Base64.encodeToString(textBytes, Base64.NO_WRAP);
            return printBase64Bytes(targetAddressOrName, base64);
        }

        @JavascriptInterface
        public boolean printRawBT(String text) {
            try {
                Intent intent = new Intent(Intent.ACTION_SEND);
                intent.setPackage("ru.a404m.rawbt");
                intent.setType("text/plain");
                intent.putExtra(Intent.EXTRA_TEXT, text);
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(intent);
                return true;
            } catch (Exception e1) {
                try {
                    Intent intent2 = new Intent(Intent.ACTION_VIEW);
                    intent2.setData(android.net.Uri.parse("rawbt:text;base64," + Base64.encodeToString(text.getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP)));
                    intent2.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(intent2);
                    return true;
                } catch (Exception e2) {
                    Log.e(TAG, "printRawBT failed: " + e2.getMessage());
                    return false;
                }
            }
        }

        @JavascriptInterface
        public void printEscPos(String text) {
            printReceiptText("", text);
        }

        @JavascriptInterface
        public void printReceipt(String text) {
            printReceiptText("", text);
        }

        @JavascriptInterface
        public void printBluetooth(String text) {
            printReceiptText("", text);
        }

        @JavascriptInterface
        public boolean printSystemDocument(final String jobTitle) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.KITKAT) {
                            android.print.PrintManager printManager = (android.print.PrintManager) getSystemService(Context.PRINT_SERVICE);
                            WebView webView = null;
                            if (getBridge() != null && getBridge().getWebView() != null) {
                                webView = getBridge().getWebView();
                            }
                            if (printManager != null && webView != null) {
                                String title = (jobTitle != null && !jobTitle.trim().isEmpty()) ? jobTitle : "وصل تسديد";
                                android.print.PrintDocumentAdapter printAdapter = webView.createPrintDocumentAdapter(title);
                                printManager.print(title, printAdapter, new android.print.PrintAttributes.Builder().build());
                            }
                        }
                    } catch (Throwable e) {
                        Log.e(TAG, "printSystemDocument error: " + e.getMessage());
                    }
                }
            });
            return true;
        }

        @JavascriptInterface
        public boolean printHtmlDocument(final String htmlContent, final String jobTitle) {
            runOnUiThread(new Runnable() {
                @Override
                public void run() {
                    try {
                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.KITKAT) {
                            if (activePrintWebView != null) {
                                try {
                                    activePrintWebView.stopLoading();
                                    activePrintWebView.destroy();
                                } catch (Throwable ignored) {}
                                activePrintWebView = null;
                            }
                            final WebView printWebView = new WebView(MainActivity.this);
                            activePrintWebView = printWebView;
                            WebSettings settings = printWebView.getSettings();
                            settings.setJavaScriptEnabled(false);
                            settings.setDefaultTextEncodingName("utf-8");
                            final String title = (jobTitle != null && !jobTitle.trim().isEmpty()) ? jobTitle : "وصل تسديد";
                            printWebView.setWebViewClient(new android.webkit.WebViewClient() {
                                private boolean printStarted = false;
                                @Override
                                public void onPageFinished(WebView view, String url) {
                                    if (printStarted) return;
                                    printStarted = true;
                                    try {
                                        android.print.PrintManager printManager = (android.print.PrintManager) getSystemService(Context.PRINT_SERVICE);
                                        if (printManager != null) {
                                            android.print.PrintDocumentAdapter printAdapter = view.createPrintDocumentAdapter(title);
                                            printManager.print(title, printAdapter, new android.print.PrintAttributes.Builder().build());
                                        }
                                    } catch (Throwable e) {
                                        Log.e(TAG, "printHtmlDocument onPageFinished error: " + e.getMessage());
                                    }
                                }
                            });
                            printWebView.loadDataWithBaseURL(null, htmlContent != null ? htmlContent : "", "text/html", "UTF-8", null);
                        }
                    } catch (Throwable e) {
                        Log.e(TAG, "printHtmlDocument error: " + e.getMessage());
                    }
                }
            });
            return true;
        }

        @JavascriptInterface
        public boolean sharePdfToWhatsApp(final String base64Data, final String filename, final String rawPhone) {
            try {
                if (base64Data == null || base64Data.trim().isEmpty()) {
                    Log.w(TAG, "sharePdfToWhatsApp: base64Data is empty");
                    return false;
                }

                byte[] pdfBytes = Base64.decode(base64Data, Base64.DEFAULT);
                String safeName = "statement_" + System.currentTimeMillis() + ".pdf";

                File cacheDir = getExternalCacheDir();
                if (cacheDir == null) {
                    cacheDir = getCacheDir();
                }
                File pdfFile = new File(cacheDir, safeName);
                FileOutputStream fos = new FileOutputStream(pdfFile);
                fos.write(pdfBytes);
                fos.flush();
                fos.close();
                pdfFile.setReadable(true, false);

                Uri contentUri = FileProvider.getUriForFile(
                    MainActivity.this,
                    getPackageName() + ".fileprovider",
                    pdfFile
                );

                String cleanPhone = normalizePhone(rawPhone);

                Intent intent = new Intent(Intent.ACTION_SEND);
                intent.setType("application/pdf");
                intent.putExtra(Intent.EXTRA_STREAM, contentUri);
                intent.setClipData(android.content.ClipData.newRawUri("PDF", contentUri));
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);

                if (cleanPhone != null && !cleanPhone.isEmpty()) {
                    intent.putExtra("jid", cleanPhone + "@s.whatsapp.net");
                    intent.putExtra("phone", cleanPhone);
                }

                // Grant temporary URI permissions to both WhatsApp variants
                try {
                    grantUriPermission("com.whatsapp", contentUri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
                } catch (Throwable ignored) {}
                try {
                    grantUriPermission("com.whatsapp.w4b", contentUri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
                } catch (Throwable ignored) {}

                // 1. Try standard WhatsApp directly
                try {
                    Intent waIntent = new Intent(intent);
                    waIntent.setPackage("com.whatsapp");
                    startActivity(waIntent);
                    return true;
                } catch (Throwable e1) {
                    Log.w(TAG, "Standard WhatsApp launch note: " + e1.getMessage());
                }

                // 2. Try WhatsApp Business directly
                try {
                    Intent w4bIntent = new Intent(intent);
                    w4bIntent.setPackage("com.whatsapp.w4b");
                    startActivity(w4bIntent);
                    return true;
                } catch (Throwable e2) {
                    Log.w(TAG, "WhatsApp Business launch note: " + e2.getMessage());
                }

                // 3. Fallback: URL scheme directly to WhatsApp (NEVER show all apps chooser)
                if (cleanPhone != null && !cleanPhone.isEmpty()) {
                    try {
                        Intent directUrlIntent = new Intent(Intent.ACTION_VIEW);
                        directUrlIntent.setData(Uri.parse("https://wa.me/" + cleanPhone));
                        directUrlIntent.setPackage("com.whatsapp");
                        directUrlIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        startActivity(directUrlIntent);
                        return true;
                    } catch (Throwable ignored) {}
                }

                return false;
            } catch (Throwable e) {
                Log.e(TAG, "sharePdfToWhatsApp error: " + e.getMessage());
                return false;
            }
        }

        @JavascriptInterface
        public boolean shareImageToWhatsApp(final String base64Data, final String filename, final String rawPhone) {
            try {
                if (base64Data == null || base64Data.trim().isEmpty()) {
                    Log.w(TAG, "shareImageToWhatsApp: base64Data is empty");
                    return false;
                }

                byte[] imgBytes = Base64.decode(base64Data, Base64.DEFAULT);
                String safeName = "statement_" + System.currentTimeMillis() + ".jpg";

                File cacheDir = getExternalCacheDir();
                if (cacheDir == null) {
                    cacheDir = getCacheDir();
                }
                File imgFile = new File(cacheDir, safeName);
                FileOutputStream fos = new FileOutputStream(imgFile);
                fos.write(imgBytes);
                fos.flush();
                fos.close();
                imgFile.setReadable(true, false);

                Uri contentUri = FileProvider.getUriForFile(
                    MainActivity.this,
                    getPackageName() + ".fileprovider",
                    imgFile
                );

                String cleanPhone = normalizePhone(rawPhone);

                Intent intent = new Intent(Intent.ACTION_SEND);
                intent.setType("image/jpeg");
                intent.putExtra(Intent.EXTRA_STREAM, contentUri);
                intent.setClipData(android.content.ClipData.newRawUri("ReceiptImage", contentUri));
                intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);

                if (cleanPhone != null && !cleanPhone.isEmpty()) {
                    intent.putExtra("jid", cleanPhone + "@s.whatsapp.net");
                    intent.putExtra("phone", cleanPhone);
                }

                try {
                    grantUriPermission("com.whatsapp", contentUri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
                } catch (Throwable ignored) {}
                try {
                    grantUriPermission("com.whatsapp.w4b", contentUri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
                } catch (Throwable ignored) {}

                // 1. Try standard WhatsApp directly
                try {
                    Intent waIntent = new Intent(intent);
                    waIntent.setPackage("com.whatsapp");
                    startActivity(waIntent);
                    return true;
                } catch (Throwable e1) {
                    Log.w(TAG, "Standard WhatsApp image launch note: " + e1.getMessage());
                }

                // 2. Try WhatsApp Business directly
                try {
                    Intent w4bIntent = new Intent(intent);
                    w4bIntent.setPackage("com.whatsapp.w4b");
                    startActivity(w4bIntent);
                    return true;
                } catch (Throwable e2) {
                    Log.w(TAG, "WhatsApp Business image launch note: " + e2.getMessage());
                }

                // 3. Fallback: URL scheme directly to WhatsApp (NEVER show all apps chooser)
                if (cleanPhone != null && !cleanPhone.isEmpty()) {
                    try {
                        Intent directUrlIntent = new Intent(Intent.ACTION_VIEW);
                        directUrlIntent.setData(Uri.parse("https://wa.me/" + cleanPhone));
                        directUrlIntent.setPackage("com.whatsapp");
                        directUrlIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        startActivity(directUrlIntent);
                        return true;
                    } catch (Throwable ignored) {}
                }

                return false;
            } catch (Throwable e) {
                Log.e(TAG, "shareImageToWhatsApp error: " + e.getMessage());
                return false;
            }
        }

        @JavascriptInterface
        public boolean openWhatsAppChatWithText(final String rawPhone, final String message) {
            try {
                String cleanPhone = normalizePhone(rawPhone);
                if (cleanPhone == null || cleanPhone.isEmpty()) return false;

                String encodedMsg = Uri.encode(message != null ? message : "");

                // 1. Direct native whatsapp:// URI intent (preserves full message and link directly)
                try {
                    Uri nativeUri = Uri.parse("whatsapp://send?phone=" + cleanPhone + "&text=" + encodedMsg);
                    Intent nativeIntent = new Intent(Intent.ACTION_VIEW, nativeUri);
                    nativeIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(nativeIntent);
                    return true;
                } catch (Throwable nativeErr) {
                    Log.d(TAG, "whatsapp:// URI fallback: " + nativeErr.getMessage());
                }

                // 2. HTTPS wa.me fallback
                String uriStr = "https://wa.me/" + cleanPhone + (encodedMsg.isEmpty() ? "" : "?text=" + encodedMsg);
                Uri uri = Uri.parse(uriStr);

                Intent intent = new Intent(Intent.ACTION_VIEW, uri);
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);

                try {
                    intent.setPackage("com.whatsapp");
                    startActivity(intent);
                    return true;
                } catch (Throwable e1) {
                    try {
                        intent.setPackage("com.whatsapp.w4b");
                        startActivity(intent);
                        return true;
                    } catch (Throwable e2) {
                        try {
                            intent.setPackage(null);
                            startActivity(intent);
                            return true;
                        } catch (Throwable ignored) {}
                    }
                }
                return false;
            } catch (Throwable e) {
                Log.e(TAG, "openWhatsAppChatWithText error: " + e.getMessage());
                return false;
            }
        }

        private String normalizePhone(String raw) {
            if (raw == null) return "";
            String s = raw;
            String[] ar = {"٠", "١", "٢", "٣", "٤", "٥", "٦", "٧", "٨", "٩"};
            String[] pe = {"۰", "۱", "۲", "۳", "۴", "۵", "۶", "۷", "۸", "۹"};
            for (int i = 0; i < 10; i++) {
                s = s.replace(ar[i], String.valueOf(i)).replace(pe[i], String.valueOf(i));
            }
            String clean = s.replaceAll("[^0-9]", "");
            if (clean.startsWith("00964")) {
                clean = clean.substring(2);
            } else if (clean.startsWith("07")) {
                clean = "964" + clean.substring(1);
            } else if (clean.startsWith("7") && clean.length() == 10) {
                clean = "964" + clean;
            } else if (!clean.startsWith("964") && clean.length() == 10) {
                clean = "964" + clean;
            }
            return clean;
        }

        private BluetoothDevice findDevice(String addressOrName) {
            if (bluetoothAdapter == null) return null;
            try {
                Set<BluetoothDevice> pairedDevices = bluetoothAdapter.getBondedDevices();
                if (pairedDevices == null || pairedDevices.isEmpty()) return null;

                if (addressOrName != null && !addressOrName.trim().isEmpty() && !addressOrName.contains("طابعة")) {
                    String query = addressOrName.trim().toLowerCase();
                    // 1. Match by exact address MAC
                    for (BluetoothDevice device : pairedDevices) {
                        if (device.getAddress() != null && device.getAddress().equalsIgnoreCase(query)) {
                            return device;
                        }
                    }
                    // 2. Match by partial or exact name
                    for (BluetoothDevice device : pairedDevices) {
                        if (device.getName() != null && device.getName().toLowerCase().contains(query)) {
                            return device;
                        }
                    }
                }

                // 3. Match devices with typical thermal printer names
                for (BluetoothDevice device : pairedDevices) {
                    String name = (device.getName() != null ? device.getName() : "").toLowerCase();
                    if (name.contains("print") || name.contains("pos") || name.contains("thermal") ||
                        name.contains("mpt") || name.contains("rpp") || name.contains("rp") ||
                        name.contains("58") || name.contains("80") || name.contains("bt") ||
                        name.contains("6ba1") || name.contains("xprinter") || name.contains("rongta") ||
                        name.contains("sunmi") || name.contains("ble")) {
                        return device;
                    }
                }

                // Default to first paired device if only one or none specified
                return pairedDevices.iterator().next();
            } catch (SecurityException se) {
                Log.w(TAG, "findDevice SecurityException: " + se.getMessage());
                return null;
            } catch (Exception e) {
                Log.e(TAG, "findDevice error: " + e.getMessage());
                return null;
            }
        }

        @JavascriptInterface
        public String getAppVersionName() {
            try {
                PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
                if (info != null && info.versionName != null && !info.versionName.trim().isEmpty()) {
                    return info.versionName.trim();
                }
            } catch (Throwable e) {
                Log.w(TAG, "getAppVersionName error: " + e.getMessage());
            }
            return "1.0";
        }

        @JavascriptInterface
        public long getAppVersionCode() {
            try {
                PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
                if (info != null) {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                        return info.getLongVersionCode();
                    }
                    return info.versionCode;
                }
            } catch (Throwable e) {
                Log.w(TAG, "getAppVersionCode error: " + e.getMessage());
            }
            return 1L;
        }

        @JavascriptInterface
        public boolean canRequestPackageInstalls() {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    return getPackageManager().canRequestPackageInstalls();
                }
                return true;
            } catch (Throwable e) {
                Log.w(TAG, "canRequestPackageInstalls error: " + e.getMessage());
                return false;
            }
        }

        @JavascriptInterface
        public boolean requestInstallPackagesPermission() {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    if (getPackageManager().canRequestPackageInstalls()) {
                        return true;
                    }
                    Intent intent = new Intent(
                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName())
                    );
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(intent);
                    return true;
                }
                return true;
            } catch (Throwable e) {
                Log.w(TAG, "requestInstallPackagesPermission fallback: " + e.getMessage());
                openAppSettings();
                return false;
            }
        }

        @JavascriptInterface
        public String getDownloadedApkStatus() {
            JSONObject obj = new JSONObject();
            try {
                SharedPreferences prefs = getSharedPreferences(UPDATER_PREFS_NAME, Context.MODE_PRIVATE);
                String savedPath = prefs.getString(KEY_DOWNLOADED_APK_PATH, "");
                String savedVersion = prefs.getString(KEY_DOWNLOADED_APK_VERSION, "");
                File updatesDir = getApkUpdatesDir();
                File apkFile = (savedPath != null && !savedPath.isEmpty()) ? new File(savedPath) : null;
                boolean valid = isValidApkFile(apkFile) && isFileInsideDir(apkFile, updatesDir);

                obj.put("ready", valid);
                obj.put("version", valid ? savedVersion : "");
                obj.put("filePath", valid ? apkFile.getAbsolutePath() : "");
                obj.put("canInstall", canRequestPackageInstalls());
                obj.put("downloading", isApkDownloading.get());
            } catch (Throwable e) {
                try {
                    obj.put("ready", false);
                    obj.put("canInstall", canRequestPackageInstalls());
                    obj.put("downloading", isApkDownloading.get());
                } catch (Exception ignored) {}
            }
            return obj.toString();
        }

        @JavascriptInterface
        public String installDownloadedApk() {
            try {
                SharedPreferences prefs = getSharedPreferences(UPDATER_PREFS_NAME, Context.MODE_PRIVATE);
                String savedPath = prefs.getString(KEY_DOWNLOADED_APK_PATH, "");
                if (savedPath == null || savedPath.trim().isEmpty()) {
                    return "MISSING_FILE";
                }

                File updatesDir = getApkUpdatesDir();
                File apkFile = new File(savedPath);
                if (!isFileInsideDir(apkFile, updatesDir) || !isValidApkFile(apkFile)) {
                    return "INVALID_FILE";
                }

                if (!canRequestPackageInstalls()) {
                    return "NEEDS_PERMISSION";
                }

                apkFile.setReadable(true, false);

                Intent installIntent = new Intent(Intent.ACTION_VIEW);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                    Uri apkUri = FileProvider.getUriForFile(
                        MainActivity.this,
                        getPackageName() + ".fileprovider",
                        apkFile
                    );
                    installIntent.setDataAndType(apkUri, "application/vnd.android.package-archive");
                    installIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                } else {
                    installIntent.setDataAndType(Uri.fromFile(apkFile), "application/vnd.android.package-archive");
                }
                installIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(installIntent);
                return "STARTED";
            } catch (Throwable e) {
                Log.e(TAG, "installDownloadedApk error: " + e.getMessage());
                return "ERROR:" + (e.getMessage() != null ? e.getMessage() : "unknown");
            }
        }

        @JavascriptInterface
        public void clearDownloadedApk() {
            try {
                SharedPreferences prefs = getSharedPreferences(UPDATER_PREFS_NAME, Context.MODE_PRIVATE);
                prefs.edit()
                    .remove(KEY_DOWNLOADED_APK_PATH)
                    .remove(KEY_DOWNLOADED_APK_VERSION)
                    .apply();
                File updatesDir = getApkUpdatesDir();
                File[] files = updatesDir.listFiles();
                if (files != null) {
                    for (File f : files) {
                        if (f != null && f.isFile()) {
                            f.delete();
                        }
                    }
                }
            } catch (Throwable ignored) {}
        }

        @JavascriptInterface
        public boolean downloadAndInstallApkUpdate(final String downloadUrl, final String version) {
            if (downloadUrl == null || (!downloadUrl.startsWith("http://") && !downloadUrl.startsWith("https://"))) {
                return false;
            }
            final String cleanVersion = (version != null && !version.trim().isEmpty())
                ? version.trim().replaceAll("[^a-zA-Z0-9._-]", "")
                : String.valueOf(System.currentTimeMillis());

            if (!isApkDownloading.compareAndSet(false, true)) {
                return false;
            }

            new Thread(new Runnable() {
                @Override
                public void run() {
                    File tempFile = null;
                    HttpURLConnection conn = null;
                    try {
                        File updatesDir = getApkUpdatesDir();
                        if (!updatesDir.exists() && !updatesDir.mkdirs()) {
                            throw new IllegalStateException("Cannot create updates directory");
                        }

                        File targetFile = new File(updatesDir, "alkarrar-update-" + cleanVersion + ".apk");
                        if (isValidApkFile(targetFile)) {
                            saveDownloadedApkMeta(targetFile.getAbsolutePath(), cleanVersion);
                            handleApkUpdateReady(cleanVersion, targetFile);
                            return;
                        }

                        tempFile = new File(updatesDir, "alkarrar-update-" + cleanVersion + ".apk.tmp");
                        if (tempFile.exists()) {
                            tempFile.delete();
                        }

                        String currentUrl = downloadUrl;
                        int redirects = 0;
                        while (redirects < 5) {
                            URL url = new URL(currentUrl);
                            conn = (HttpURLConnection) url.openConnection();
                            conn.setInstanceFollowRedirects(false);
                            conn.setConnectTimeout(15000);
                            conn.setReadTimeout(60000);
                            conn.setRequestMethod("GET");
                            conn.setRequestProperty("User-Agent", "AlkarrarMobileUpdater/1.0");
                            conn.connect();

                            int status = conn.getResponseCode();
                            if (status == HttpURLConnection.HTTP_MOVED_PERM
                                || status == HttpURLConnection.HTTP_MOVED_TEMP
                                || status == 307
                                || status == 308) {
                                String location = conn.getHeaderField("Location");
                                conn.disconnect();
                                if (location == null || location.trim().isEmpty()) {
                                    throw new IllegalStateException("Empty redirect location");
                                }
                                URL nextUrl = new URL(url, location);
                                currentUrl = nextUrl.toString();
                                redirects++;
                                continue;
                            }
                            break;
                        }

                        if (conn == null || conn.getResponseCode() != HttpURLConnection.HTTP_OK) {
                            int code = conn != null ? conn.getResponseCode() : 0;
                            throw new IllegalStateException("HTTP download failed with status " + code);
                        }

                        long totalBytes = conn.getContentLengthLong();
                        long downloadedBytes = 0;
                        int lastPercent = -1;

                        try (InputStream is = conn.getInputStream();
                             FileOutputStream fos = new FileOutputStream(tempFile)) {
                            byte[] buffer = new byte[16384];
                            int read;
                            while ((read = is.read(buffer)) != -1) {
                                fos.write(buffer, 0, read);
                                downloadedBytes += read;
                                if (totalBytes > 0) {
                                    int pct = (int) ((downloadedBytes * 100L) / totalBytes);
                                    if (pct != lastPercent && (pct % 10 == 0 || pct == 100)) {
                                        lastPercent = pct;
                                        JSONObject prog = new JSONObject();
                                        prog.put("version", cleanVersion);
                                        prog.put("progress", pct);
                                        emitApkUpdaterEvent("alkarrarOnApkUpdateProgress", prog);
                                    }
                                }
                            }
                            fos.flush();
                        }

                        if (!isValidApkFile(tempFile)) {
                            throw new IllegalStateException("Downloaded file is not a valid APK archive");
                        }

                        File[] oldFiles = updatesDir.listFiles();
                        if (oldFiles != null) {
                            for (File old : oldFiles) {
                                if (old != null && old.isFile() && !old.getName().equals(tempFile.getName())) {
                                    old.delete();
                                }
                            }
                        }

                        if (!tempFile.renameTo(targetFile)) {
                            throw new IllegalStateException("Failed to finalize APK file");
                        }

                        saveDownloadedApkMeta(targetFile.getAbsolutePath(), cleanVersion);
                        handleApkUpdateReady(cleanVersion, targetFile);
                    } catch (Throwable err) {
                        Log.e(TAG, "APK update download failed: " + err.getMessage());
                        if (tempFile != null && tempFile.exists()) {
                            tempFile.delete();
                        }
                        try {
                            JSONObject failPayload = new JSONObject();
                            failPayload.put("version", cleanVersion);
                            failPayload.put("error", err.getMessage() != null ? err.getMessage() : "Download failed");
                            emitApkUpdaterEvent("alkarrarOnApkUpdateError", failPayload);
                        } catch (Exception ignored) {}
                    } finally {
                        if (conn != null) {
                            try { conn.disconnect(); } catch (Throwable ignored) {}
                        }
                        isApkDownloading.set(false);
                    }
                }
            }, "AlkarrarApkDownloader").start();

            return true;
        }

        @JavascriptInterface
        public boolean savePrinterConfigJson(String json) {
            try {
                SharedPreferences prefs = getSharedPreferences("AlkarrarPrinterPrefs", Context.MODE_PRIVATE);
                if (json == null || json.trim().isEmpty()) {
                    prefs.edit().remove("printer_config_json").apply();
                } else {
                    prefs.edit().putString("printer_config_json", json).apply();
                }
                return true;
            } catch (Throwable e) {
                Log.w(TAG, "savePrinterConfigJson error: " + e.getMessage());
                return false;
            }
        }

        @JavascriptInterface
        public String getPrinterConfigJson() {
            try {
                SharedPreferences prefs = getSharedPreferences("AlkarrarPrinterPrefs", Context.MODE_PRIVATE);
                return prefs.getString("printer_config_json", "");
            } catch (Throwable e) {
                Log.w(TAG, "getPrinterConfigJson error: " + e.getMessage());
                return "";
            }
        }
    }

    private File getApkUpdatesDir() {
        File cacheBase = getExternalCacheDir();
        if (cacheBase == null) {
            cacheBase = getCacheDir();
        }
        return new File(cacheBase, "apk_updates");
    }

    private boolean isFileInsideDir(File targetFile, File baseDir) {
        try {
            if (targetFile == null || baseDir == null) return false;
            String baseCanonical = baseDir.getCanonicalPath();
            String targetCanonical = targetFile.getCanonicalPath();
            return targetCanonical.startsWith(baseCanonical + File.separator);
        } catch (Throwable e) {
            return false;
        }
    }

    private boolean isValidApkFile(File file) {
        if (file == null || !file.exists() || !file.isFile() || file.length() < 102400) {
            return false;
        }
        try (FileInputStream fis = new FileInputStream(file)) {
            int b0 = fis.read();
            int b1 = fis.read();
            return b0 == 0x50 && b1 == 0x4B; // ZIP/APK magic bytes "PK"
        } catch (Throwable e) {
            return false;
        }
    }

    private void saveDownloadedApkMeta(String apkPath, String version) {
        SharedPreferences prefs = getSharedPreferences(UPDATER_PREFS_NAME, Context.MODE_PRIVATE);
        prefs.edit()
            .putString(KEY_DOWNLOADED_APK_PATH, apkPath)
            .putString(KEY_DOWNLOADED_APK_VERSION, version)
            .apply();
    }

    private void handleApkUpdateReady(String version, File apkFile) {
        boolean canInstall = false;
        try {
            canInstall = (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) || getPackageManager().canRequestPackageInstalls();
        } catch (Throwable ignored) {}

        try {
            JSONObject readyPayload = new JSONObject();
            readyPayload.put("version", version);
            readyPayload.put("filePath", apkFile.getAbsolutePath());
            readyPayload.put("canInstall", canInstall);
            emitApkUpdaterEvent("alkarrarOnApkUpdateReady", readyPayload);
        } catch (Exception ignored) {}

        try {
            PrinterJavascriptInterface helper = new PrinterJavascriptInterface();
            if (canInstall) {
                helper.showNotificationWithTag(
                    "تحديث إجباري جاهز للتثبيت",
                    "تم تحميل التحديث بنجاح، اضغط على تثبيت التحديث الآن لإكمال التحديث",
                    "apk_update_" + version
                );
            } else {
                helper.showNotificationWithTag(
                    "يتوفر تحديث إجباري جديد",
                    "يرجى السماح بصلاحية التثبيت من مصادر غير معروفة لإكمال التحديث",
                    "apk_update_perm_" + version
                );
            }
        } catch (Throwable ignored) {}
    }

    private void triggerApkResumeCheck() {
        try {
            emitApkUpdaterEvent("alkarrarOnApkResumeCheck", new JSONObject());
        } catch (Throwable ignored) {}
    }

    private void emitApkUpdaterEvent(final String callbackName, final JSONObject payload) {
        try {
            if (getBridge() != null && getBridge().getWebView() != null) {
                final String jsonStr = payload != null ? payload.toString() : "{}";
                runOnUiThread(new Runnable() {
                    @Override
                    public void run() {
                        try {
                            WebView webView = getBridge().getWebView();
                            if (webView != null) {
                                webView.evaluateJavascript(
                                    "if (typeof window !== 'undefined' && typeof window." + callbackName + " === 'function') {" +
                                    "  try { window." + callbackName + "(" + jsonStr + "); } catch (e) {}" +
                                    "}",
                                    null
                                );
                            }
                        } catch (Throwable ignored) {}
                    }
                });
            }
        } catch (Throwable ignored) {}
    }
}
