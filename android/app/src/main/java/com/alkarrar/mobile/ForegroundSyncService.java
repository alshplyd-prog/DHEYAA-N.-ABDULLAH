package com.alkarrar.mobile;

import android.Manifest;
import android.app.AlarmManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.media.AudioAttributes;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.NetworkRequest;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.lang.ref.WeakReference;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONObject;

public class ForegroundSyncService extends Service {
    private static final String TAG = "ForegroundSyncService";
    private static final String CHANNEL_ID = "alkarrar_sync_channel";
    private static final int NOTIFICATION_ID = 9981;

    private static final String[] CANDIDATE_SYNC_URLS = {
        "http://72.62.158.128:3000/api/sync/batch"
    };

    private static final String MAIN_NOTIF_CHANNEL_ID = "alkarrar_main_channel_v2";
    private static final String LEGACY_MAIN_NOTIF_CHANNEL_ID = "alkarrar_main_channel";
    private static final java.util.concurrent.atomic.AtomicInteger bgNotifIdCounter = new java.util.concurrent.atomic.AtomicInteger(6000);

    private static WeakReference<WebView> activeActivityWebView = null;
    private static ForegroundSyncService instance = null;
    private static volatile boolean isAppUiForeground = false;

    private ConnectivityManager connectivityManager;
    private ConnectivityManager.NetworkCallback networkCallback;
    private PowerManager.WakeLock wakeLock;
    private android.net.wifi.WifiManager.WifiLock wifiLock;
    private Handler mainHandler;
    private Handler periodicHandler;
    private Runnable periodicRunnable;
    private ExecutorService executorService;
    private boolean isSyncing = false;
    private boolean pendingSync = false;
    private boolean pendingForcePull = false;
    private String pendingReason = null;
    private volatile boolean wasNetworkValidated = false;

    public static ForegroundSyncService getInstance() {
        return instance;
    }

    public static void setAppUiForeground(boolean fg) {
        isAppUiForeground = fg;
    }

    public static void setActiveWebView(WebView webView) {
        if (webView != null) {
            activeActivityWebView = new WeakReference<>(webView);
            Log.i(TAG, "Active Activity WebView registered.");
        }
    }

    public static void startSyncService(Context context) {
        try {
            Intent serviceIntent = new Intent(context, ForegroundSyncService.class);
            context.startService(serviceIntent);
        } catch (Throwable e) {
            Log.d(TAG, "Silent startSyncService note: " + e.getMessage());
        }
    }

    public static void triggerSyncNow(final Context context) {
        if (instance != null) {
            instance.triggerImmediateSync("Direct triggerSyncNow", false);
        } else if (context != null) {
            final Context appCtx = context.getApplicationContext();
            new Thread(new Runnable() {
                @Override
                public void run() {
                    try {
                        performNativeStorageSync(appCtx);
                        int pulled = performNativeServerPullSync(appCtx, false);
                        if (pulled == 1) {
                            Intent pullIntent = new Intent("com.alkarrar.mobile.BACKGROUND_PULL_COMPLETE");
                            pullIntent.setPackage(appCtx.getPackageName());
                            appCtx.sendBroadcast(pullIntent);
                        }
                    } catch (Throwable ignored) {}
                }
            }).start();
            startSyncService(appCtx);
        }
    }

    public static void triggerUploadOnlyNow(final Context context) {
        if (instance != null) {
            instance.triggerImmediateSync("UploadOnly", false);
        } else if (context != null) {
            final Context appCtx = context.getApplicationContext();
            new Thread(new Runnable() {
                @Override
                public void run() {
                    try {
                        performNativeStorageSync(appCtx);
                    } catch (Throwable ignored) {}
                }
            }).start();
        }
    }

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        mainHandler = new Handler(Looper.getMainLooper());
        periodicHandler = new Handler(Looper.getMainLooper());
        executorService = Executors.newSingleThreadExecutor();

        createNotificationChannel();
        startInForeground("يراقب الاتصال للمزامنة الفورية عند توفر الإنترنت");
        registerNetworkListener();
        startPeriodicSyncLoop();
        scheduleRepeatingAlarmHeartbeat(20000);
        try {
            SyncWorker.enqueuePeriodicWork(this);
            if (!isInternetAvailable()) {
                SyncWorker.enqueueConnectedSyncOnReconnect(this);
            }
        } catch (Throwable ignored) {}

        Log.i(TAG, "ForegroundSyncService created and initialized successfully.");
    }

    private void scheduleRepeatingAlarmHeartbeat(long delayMs) {
        try {
            AlarmManager alarmManager = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
            if (alarmManager == null) return;

            Intent intent = new Intent(this, BootReceiver.class);
            intent.setAction(BootReceiver.ACTION_ALARM_SYNC);
            PendingIntent pendingIntent = PendingIntent.getBroadcast(
                this,
                9982,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0)
            );

            long triggerAt = SystemClock.elapsedRealtime() + delayMs;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                if (alarmManager.canScheduleExactAlarms()) {
                    alarmManager.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pendingIntent);
                } else {
                    alarmManager.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pendingIntent);
                }
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                alarmManager.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pendingIntent);
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.KITKAT) {
                alarmManager.setExact(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pendingIntent);
            } else {
                alarmManager.set(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pendingIntent);
            }
        } catch (Throwable e) {
            try {
                AlarmManager fallbackAm = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
                if (fallbackAm != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                    Intent intent = new Intent(this, BootReceiver.class);
                    intent.setAction(BootReceiver.ACTION_ALARM_SYNC);
                    PendingIntent pendingIntent = PendingIntent.getBroadcast(
                        this,
                        9982,
                        intent,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
                    );
                    fallbackAm.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + delayMs, pendingIntent);
                }
            } catch (Throwable ignored) {}
            Log.w(TAG, "scheduleRepeatingAlarmHeartbeat fallback: " + e.getMessage());
        }
    }

    private void createNotificationChannel() {
        try {
            NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager != null) {
                manager.cancel(NOTIFICATION_ID);
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    manager.deleteNotificationChannel(CHANNEL_ID);
                }
            }
        } catch (Throwable ignored) {}
    }

    private void startInForeground(String statusText) {
        try {
            NotificationManager manager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager != null) {
                manager.cancel(NOTIFICATION_ID);
            }
        } catch (Throwable ignored) {}
    }

    public void updateNotification(String statusText) {
        // Persistent field-sync notification intentionally hidden per user preference
    }

    // Native Java HTTP sync (performNativeStorageSync & performNativeServerPullSync) handles
    // background push/pull directly without spawning a second heavy Chromium WebView.

    private void registerNetworkListener() {
        try {
            connectivityManager = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (connectivityManager == null) return;

            NetworkRequest request = new NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build();

            networkCallback = new ConnectivityManager.NetworkCallback() {
                @Override
                public void onAvailable(Network network) {
                    super.onAvailable(network);
                    wasNetworkValidated = false;
                    Log.i(TAG, "⚡ Network connected! Executing instant auto-sync (push & pull)...");
                    mainHandler.post(new Runnable() {
                        @Override
                        public void run() {
                            updateNotification("تم الاتصال بالإنترنت - جاري المزامنة وجلب البيانات...");
                            triggerImmediateSync("Network OnAvailable", true);
                        }
                    });
                    // Lightweight retry after 3 seconds only if server version changed or initial attempt missed DNS
                    mainHandler.postDelayed(new Runnable() {
                        @Override
                        public void run() {
                            if (isInternetAvailable()) {
                                triggerImmediateSync("Network Settled Retry", false);
                            }
                        }
                    }, 3000);
                }

                @Override
                public void onCapabilitiesChanged(Network network, NetworkCapabilities networkCapabilities) {
                    super.onCapabilitiesChanged(network, networkCapabilities);
                    if (networkCapabilities != null
                            && networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                            && networkCapabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)) {
                        if (!wasNetworkValidated) {
                            wasNetworkValidated = true;
                            Log.i(TAG, "✅ Network validated! Running full push & pull sync...");
                            mainHandler.post(new Runnable() {
                                @Override
                                public void run() {
                                    triggerImmediateSync("Network Validated", true);
                                }
                            });
                        }
                    }
                }

                @Override
                public void onLost(Network network) {
                    super.onLost(network);
                    wasNetworkValidated = false;
                    Log.i(TAG, "Network disconnected. Standing by for reconnection...");
                    try {
                        SyncWorker.enqueueConnectedSyncOnReconnect(ForegroundSyncService.this);
                    } catch (Throwable ignored) {}
                    mainHandler.post(new Runnable() {
                        @Override
                        public void run() {
                            updateNotification("يراقب الاتصال للمزامنة الفورية عند توفر الإنترنت");
                        }
                    });
                }
            };

            connectivityManager.registerNetworkCallback(request, networkCallback);
        } catch (Throwable e) {
            Log.w(TAG, "Could not register network callback: " + e.getMessage());
        }
    }

    private void startPeriodicSyncLoop() {
        periodicRunnable = new Runnable() {
            @Override
            public void run() {
                try {
                    if (isInternetAvailable()) {
                        triggerImmediateSync("Periodic Loop (30s)", false);
                    }
                    scheduleRepeatingAlarmHeartbeat(30000);
                } catch (Throwable ignored) {}
                periodicHandler.postDelayed(this, 30000); // Lightweight check every 30 seconds
            }
        };
        periodicHandler.postDelayed(periodicRunnable, 30000);
    }

    private boolean isInternetAvailable() {
        try {
            if (connectivityManager == null) {
                connectivityManager = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            }
            if (connectivityManager != null) {
                Network activeNet = connectivityManager.getActiveNetwork();
                if (activeNet != null) {
                    NetworkCapabilities caps = connectivityManager.getNetworkCapabilities(activeNet);
                    return caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
                }
            }
        } catch (Throwable ignored) {}
        return false;
    }

    public synchronized void triggerImmediateSync(final String reason) {
        boolean force = reason != null && (
            reason.contains("Network") ||
            reason.contains("Direct") ||
            reason.contains("onStartCommand") ||
            reason.contains("Page Finished") ||
            reason.contains("HEARTBEAT") ||
            reason.contains("ALARM")
        );
        triggerImmediateSync(reason, force);
    }

    public synchronized void triggerImmediateSync(final String reason, final boolean forceFullPull) {
        if (isSyncing) {
            pendingSync = true;
            if (forceFullPull) {
                pendingForcePull = true;
            }
            if (reason != null) {
                pendingReason = reason;
            }
            Log.d(TAG, "Sync in progress, queued follow-up sync (" + reason + ", forcePull=" + forceFullPull + ")");
            return;
        }
        isSyncing = true;
        Log.i(TAG, "🚀 Starting Sync triggered by: " + reason + " (forcePull=" + forceFullPull + ")");

        acquirePartialWakeLock();

        // 1. Trigger upload flush in UI WebView if active
        mainHandler.post(new Runnable() {
            @Override
            public void run() {
                try {
                    if (isAppUiForeground && activeActivityWebView != null && activeActivityWebView.get() != null) {
                        WebView uiView = activeActivityWebView.get();
                        uiView.evaluateJavascript(
                            "if (typeof window !== 'undefined' && typeof window.alkarrarFlushQueue === 'function') { window.alkarrarFlushQueue(); }",
                            null
                        );
                    }
                } catch (Throwable ignored) {}

                try {
                    Intent syncIntent = new Intent("com.alkarrar.mobile.INTERNET_RESTORED");
                    syncIntent.setPackage(getPackageName());
                    sendBroadcast(syncIntent);
                } catch (Throwable ignored) {}
            }
        });

        // 2. Native Direct HTTP Push & Pull in Background Thread
        final boolean isUploadOnly = "UploadOnly".equals(reason);
        final boolean isForegroundUiWithWebView =
            isAppUiForeground && activeActivityWebView != null && activeActivityWebView.get() != null;
        final boolean skipPushForActiveUi =
            isForegroundUiWithWebView && !isUploadOnly && reason != null &&
            (reason.contains("Periodic") || reason.contains("onStartCommand"));
        executorService.execute(new Runnable() {
            @Override
            public void run() {
                int syncedCount = 0;
                int pullStatus = 0;
                try {
                    if (!skipPushForActiveUi) {
                        syncedCount = performNativeStorageSync(ForegroundSyncService.this);
                    }
                    boolean skipPullForForegroundBoot = isAppUiForeground && reason != null &&
                        (reason.contains("onStartCommand") || reason.contains("Periodic"));
                    if (!isUploadOnly && !skipPullForForegroundBoot) {
                        pullStatus = performNativeServerPullSync(ForegroundSyncService.this, forceFullPull);
                    }
                } catch (Throwable e) {
                    Log.w(TAG, "Native storage sync/pull error: " + e.getMessage());
                } finally {
                    releasePartialWakeLock();
                    final int count = syncedCount;
                    final int pulled = pullStatus;
                    final boolean shouldFollowUp;
                    final boolean followUpForce;
                    final String followUpReason;
                    synchronized (ForegroundSyncService.this) {
                        isSyncing = false;
                        shouldFollowUp = pendingSync;
                        followUpForce = pendingForcePull;
                        followUpReason = pendingReason != null ? pendingReason : "Queued Follow-Up";
                        pendingSync = false;
                        pendingForcePull = false;
                        pendingReason = null;
                    }
                    mainHandler.post(new Runnable() {
                        @Override
                        public void run() {
                            if (pulled == 1) {
                                notifyWebViewsPulledSnapshotReady();
                            }
                            if (count > 0 || pulled == 1) {
                                updateNotification("تمت مزامنة وجلب البيانات بنجاح ✓");
                                mainHandler.postDelayed(new Runnable() {
                                    @Override
                                    public void run() {
                                        updateNotification("يراقب الاتصال للمزامنة الفورية عند توفر الإنترنت");
                                    }
                                }, 4000);
                            } else {
                                updateNotification("يراقب الاتصال للمزامنة الفورية عند توفر الإنترنت");
                            }
                        }
                    });
                    if (shouldFollowUp) {
                        triggerImmediateSync(followUpReason, followUpForce);
                    }
                }
            }
        });
    }

    private void notifyWebViewsPulledSnapshotReady() {
        try {
            if (activeActivityWebView != null && activeActivityWebView.get() != null) {
                WebView uiView = activeActivityWebView.get();
                uiView.evaluateJavascript(
                    "if (typeof window !== 'undefined' && typeof window.alkarrarOnBackgroundPull === 'function') { window.alkarrarOnBackgroundPull(); }",
                    null
                );
            }
        } catch (Throwable ignored) {}

        try {
            Intent pullIntent = new Intent("com.alkarrar.mobile.BACKGROUND_PULL_COMPLETE");
            pullIntent.setPackage(getPackageName());
            sendBroadcast(pullIntent);
        } catch (Throwable ignored) {}
    }

    private static final String FILE_NAME_QUEUE = "alkarrar_offline_queue.json";
    private static final String FILE_NAME_PULLED_SNAPSHOT = "alkarrar_background_pulled_snapshot.json";
    private static final String PREFS_ALKARRAR = "AlkarrarSync";
    private static final String PREFS_CAPACITOR_STORAGE = "CapacitorStorage";
    private static final String PREFS_CAPACITOR_PREFERENCES = "CapacitorPreferences";
    private static final String KEY_PENDING_QUEUE = "alkarrar_offline_pending_queue";
    private static final String KEY_SERVER_URL = "alkarrar_backend_server_url";
    private static final String KEY_NATIVE_SYNCED_IDS = "alkarrar_native_synced_ids";
    private static final String KEY_PULLED_SNAPSHOT = "alkarrar_background_pulled_snapshot";
    private static final String KEY_PULLED_AT = "alkarrar_background_pulled_at";
    private static final String KEY_LAST_SYNC_VERSION = "alkarrar_last_pulled_sync_version";
    private static final String KEY_CURRENT_REP_JSON = "alkarrar_current_rep_json";
    private static final String KEY_NATIVE_NOTIFIED_IDS = "alkarrar_native_notified_ids";
    private static final String KEY_NATIVE_NOTIFIED_SEEDED = "alkarrar_native_notified_seeded";

    public static synchronized void recordNativeSyncedIds(Context context, java.util.Collection<String> ids) {
        if (context == null || ids == null || ids.isEmpty()) return;
        try {
            SharedPreferences prefs = context.getSharedPreferences(PREFS_ALKARRAR, Context.MODE_PRIVATE);
            String existingRaw = prefs.getString(KEY_NATIVE_SYNCED_IDS, "[]");
            JSONArray existingArr = new JSONArray(existingRaw != null ? existingRaw : "[]");
            java.util.LinkedHashSet<String> set = new java.util.LinkedHashSet<>();
            for (int i = 0; i < existingArr.length(); i++) {
                String v = existingArr.optString(i, "");
                if (!v.isEmpty()) set.add(v);
            }
            for (String id : ids) {
                if (id != null && !id.isEmpty()) set.add(id);
            }
            JSONArray out = new JSONArray();
            int skip = Math.max(0, set.size() - 2000);
            int idx = 0;
            for (String id : set) {
                if (idx++ >= skip) out.put(id);
            }
            prefs.edit().putString(KEY_NATIVE_SYNCED_IDS, out.toString()).commit();
        } catch (Throwable ignored) {}
    }

    public static synchronized String consumeNativeSyncedIds(Context context) {
        if (context == null) return "[]";
        try {
            SharedPreferences prefs = context.getSharedPreferences(PREFS_ALKARRAR, Context.MODE_PRIVATE);
            String raw = prefs.getString(KEY_NATIVE_SYNCED_IDS, "[]");
            if (raw != null && !raw.equals("[]")) {
                prefs.edit().putString(KEY_NATIVE_SYNCED_IDS, "[]").commit();
                return raw;
            }
        } catch (Throwable ignored) {}
        return "[]";
    }

    public static synchronized void persistPendingQueueFromWeb(Context context, String queueJson, String serverUrl) {
        if (context == null || queueJson == null) return;
        try {
            // Strip any IDs already recorded as synced natively so WebView snapshots cannot resurrect them
            String filteredQueueJson = queueJson;
            try {
                SharedPreferences alkPrefs = context.getSharedPreferences(PREFS_ALKARRAR, Context.MODE_PRIVATE);
                String rawSynced = alkPrefs.getString(KEY_NATIVE_SYNCED_IDS, "[]");
                if (rawSynced != null && rawSynced.startsWith("[") && !rawSynced.equals("[]")) {
                    JSONArray syncedArr = new JSONArray(rawSynced);
                    if (syncedArr.length() > 0 && queueJson.trim().startsWith("[")) {
                        java.util.HashSet<String> syncedSet = new java.util.HashSet<>();
                        for (int i = 0; i < syncedArr.length(); i++) {
                            String sid = syncedArr.optString(i, "");
                            if (!sid.isEmpty()) syncedSet.add(sid);
                        }
                        JSONArray rawQueueArr = new JSONArray(queueJson);
                        JSONArray cleanQueueArr = new JSONArray();
                        for (int i = 0; i < rawQueueArr.length(); i++) {
                            JSONObject obj = rawQueueArr.optJSONObject(i);
                            if (obj != null) {
                                String oid = obj.optString("id", "");
                                String st = obj.optString("status", "pending");
                                if (!syncedSet.contains(oid) && !"synced".equals(st)) {
                                    cleanQueueArr.put(obj);
                                }
                            }
                        }
                        filteredQueueJson = cleanQueueArr.toString();
                    }
                }
            } catch (Throwable ignored) {}

            // 1. Write atomically to internal files directory
            File file = new File(context.getFilesDir(), FILE_NAME_QUEUE);
            File tempFile = new File(context.getFilesDir(), FILE_NAME_QUEUE + ".tmp");
            try (FileOutputStream fos = new FileOutputStream(tempFile)) {
                fos.write(filteredQueueJson.getBytes("UTF-8"));
                fos.flush();
            }
            if (tempFile.exists()) {
                tempFile.renameTo(file);
            }

            // 2. Mirror across all SharedPreferences and key variations
            String[] prefNames = { PREFS_ALKARRAR, PREFS_CAPACITOR_STORAGE, PREFS_CAPACITOR_PREFERENCES };
            String[] keyNames = {
                KEY_PENDING_QUEUE,
                "CapacitorStorage." + KEY_PENDING_QUEUE,
                "CapacitorPreferences." + KEY_PENDING_QUEUE,
                "_cap_" + KEY_PENDING_QUEUE
            };

            for (String pName : prefNames) {
                try {
                    SharedPreferences prefs = context.getSharedPreferences(pName, Context.MODE_PRIVATE);
                    SharedPreferences.Editor editor = prefs.edit();
                    for (String k : keyNames) {
                        editor.putString(k, filteredQueueJson);
                    }
                    if (serverUrl != null && !serverUrl.trim().isEmpty()) {
                        editor.putString(KEY_SERVER_URL, serverUrl.trim());
                        editor.putString("CapacitorStorage." + KEY_SERVER_URL, serverUrl.trim());
                        editor.putString("CapacitorPreferences." + KEY_SERVER_URL, serverUrl.trim());
                    }
                    editor.commit();
                } catch (Throwable ignored) {}
            }
        } catch (Throwable e) {
            Log.w(TAG, "persistPendingQueueFromWeb error: " + e.getMessage());
        }
    }

    public static synchronized String readNativePendingQueue(Context context) {
        if (context == null) return "[]";
        try {
            // 1. First check atomic JSON file (>= 2 handles "[]" empty array cleanly)
            File file = new File(context.getFilesDir(), FILE_NAME_QUEUE);
            if (file.exists() && file.length() >= 2) {
                try (FileInputStream fis = new FileInputStream(file);
                     ByteArrayOutputStream baos = new ByteArrayOutputStream()) {
                    byte[] buf = new byte[2048];
                    int len;
                    while ((len = fis.read(buf)) != -1) {
                        baos.write(buf, 0, len);
                    }
                    String content = baos.toString("UTF-8").trim();
                    if (content.startsWith("[") && content.endsWith("]")) {
                        return content;
                    }
                } catch (Throwable ignored) {}
            }

            // 2. Check SharedPreferences with multiple prefixes
            String[] prefNames = { PREFS_ALKARRAR, PREFS_CAPACITOR_STORAGE, PREFS_CAPACITOR_PREFERENCES };
            String[] keyNames = {
                KEY_PENDING_QUEUE,
                "CapacitorStorage." + KEY_PENDING_QUEUE,
                "CapacitorPreferences." + KEY_PENDING_QUEUE,
                "_cap_" + KEY_PENDING_QUEUE
            };

            for (String pName : prefNames) {
                try {
                    SharedPreferences prefs = context.getSharedPreferences(pName, Context.MODE_PRIVATE);
                    for (String k : keyNames) {
                        String val = prefs.getString(k, null);
                        if (val != null && val.trim().startsWith("[") && val.trim().endsWith("]")) {
                            return val.trim();
                        }
                    }
                } catch (Throwable ignored) {}
            }
        } catch (Throwable e) {
            Log.w(TAG, "readNativePendingQueue error: " + e.getMessage());
        }
        return "[]";
    }

    public static synchronized void writeNativePendingQueue(Context context, String queueJson) {
        if (context == null || queueJson == null) return;
        persistPendingQueueFromWeb(context, queueJson, null);
    }

    /**
     * Reads pending actions from atomic file or SharedPreferences and uploads them directly via Native HTTP
     */
    public static int performNativeStorageSync(Context context) {
        int uploadedCount = 0;
        if (context == null) {
            context = instance;
        }
        if (context == null) return 0;
        try {
            String queueJson = readNativePendingQueue(context);
            if (queueJson == null || queueJson.trim().isEmpty() || queueJson.equals("[]")) {
                return 0;
            }

            JSONArray queue = new JSONArray(queueJson);
            if (queue.length() == 0) return 0;

            JSONArray pendingItems = new JSONArray();
            for (int i = 0; i < queue.length(); i++) {
                JSONObject item = queue.optJSONObject(i);
                if (item != null) {
                    String status = item.optString("status", "pending");
                    String id = item.optString("id", "");
                    if (!"synced".equals(status) && !id.startsWith("__meta_")) {
                        pendingItems.put(item);
                    }
                }
            }

            if (pendingItems.length() == 0) return 0;

            Log.i(TAG, "Native sync found " + pendingItems.length() + " total pending actions. Uploading in chunks...");

            // Read custom server URL if configured, ignoring stale local or AI Studio temporary URLs
            SharedPreferences prefs = context.getSharedPreferences(PREFS_ALKARRAR, Context.MODE_PRIVATE);
            String customServerUrl = prefs.getString(KEY_SERVER_URL, null);
            if (customServerUrl == null) {
                SharedPreferences capPrefs = context.getSharedPreferences(PREFS_CAPACITOR_STORAGE, Context.MODE_PRIVATE);
                customServerUrl = capPrefs.getString(KEY_SERVER_URL, null);
            }
            if (customServerUrl != null) {
                String lowerCustom = customServerUrl.toLowerCase().replaceAll("/+$", "");
                if (lowerCustom.contains("localhost") || lowerCustom.contains("127.0.0.1") ||
                    lowerCustom.equals("http://72.62.158.128") ||
                    lowerCustom.contains("ais-dev-") || lowerCustom.contains("ais-pre-") ||
                    lowerCustom.contains("5x4c6bq6p4ul7njqnkzon5") ||
                    lowerCustom.contains("asc5xuvnur4hlmpl5rfxpz")) {
                    customServerUrl = null;
                }
            }

            java.util.List<String> targetUrls = new java.util.ArrayList<>();
            if (customServerUrl != null && (customServerUrl.startsWith("http://") || customServerUrl.startsWith("https://"))) {
                String cleanCustomBatch = customServerUrl.replaceAll("/+$", "") + "/api/sync/batch";
                targetUrls.add(cleanCustomBatch);
            }
            for (String u : CANDIDATE_SYNC_URLS) {
                if (!targetUrls.contains(u)) {
                    targetUrls.add(u);
                }
            }

            java.util.Set<String> totalSyncedIds = new java.util.HashSet<>();
            int CHUNK_SIZE = 45;
            boolean networkUnreachable = false;

            for (int b = 0; b < pendingItems.length() && !networkUnreachable; b += CHUNK_SIZE) {
                JSONArray chunk = new JSONArray();
                for (int k = b; k < Math.min(b + CHUNK_SIZE, pendingItems.length()); k++) {
                    chunk.put(pendingItems.get(k));
                }

                java.util.Set<String> chunkVerifiedIds = new java.util.HashSet<>();
                JSONObject batchPayload = new JSONObject();
                batchPayload.put("actions", chunk);
                batchPayload.put("timestamp", System.currentTimeMillis());
                byte[] out = batchPayload.toString().getBytes("UTF-8");

                boolean batchReachedServer = false;
                boolean batchHadGatewayOrNetworkError = false;

                // Try Batch POST to candidate URLs
                for (String targetUrl : targetUrls) {
                    HttpURLConnection conn = null;
                    try {
                        URL url = new URL(targetUrl);
                        conn = (HttpURLConnection) url.openConnection();
                        conn.setRequestMethod("POST");
                        conn.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
                        conn.setRequestProperty("Accept", "application/json");
                        conn.setConnectTimeout(5000);
                        conn.setReadTimeout(10000);
                        conn.setDoOutput(true);

                        OutputStream os = conn.getOutputStream();
                        os.write(out);
                        os.flush();
                        os.close();

                        int code = conn.getResponseCode();
                        String contentType = conn.getContentType();
                        if (code == 502 || code == 503 || code == 504) {
                            batchHadGatewayOrNetworkError = true;
                            conn.disconnect();
                            continue;
                        }
                        if (code >= 200 && code < 300 && (contentType == null || !contentType.toLowerCase().contains("text/html"))) {
                            batchReachedServer = true;
                            java.io.InputStream is = conn.getInputStream();
                            java.io.ByteArrayOutputStream baos = new java.io.ByteArrayOutputStream();
                            byte[] buf = new byte[1024];
                            int l;
                            while ((l = is.read(buf)) != -1) {
                                baos.write(buf, 0, l);
                            }
                            is.close();
                            String respText = baos.toString("UTF-8");
                            JSONObject respJson = new JSONObject(respText);
                            if (respJson.has("processedIds")) {
                                JSONArray arr = respJson.optJSONArray("processedIds");
                                if (arr != null) {
                                    for (int p = 0; p < arr.length(); p++) {
                                        chunkVerifiedIds.add(arr.optString(p));
                                    }
                                }
                            } else if (respJson.optBoolean("success", false)) {
                                for (int p = 0; p < chunk.length(); p++) {
                                    JSONObject itm = chunk.optJSONObject(p);
                                    if (itm != null && itm.has("id")) {
                                        chunkVerifiedIds.add(itm.optString("id"));
                                    }
                                }
                            }

                            if (chunkVerifiedIds.size() > 0) {
                                Log.i(TAG, "Chunk sync verified via " + targetUrl + " (" + code + "), count: " + chunkVerifiedIds.size());
                                conn.disconnect();
                                break;
                            }
                        } else if (code >= 400 && code < 500) {
                            batchReachedServer = true;
                        }
                        conn.disconnect();
                    } catch (Throwable e) {
                        batchHadGatewayOrNetworkError = true;
                        if (conn != null) {
                            try { conn.disconnect(); } catch (Throwable ignored) {}
                        }
                        Log.w(TAG, "Chunk Batch POST exception for " + targetUrl + ": " + e.getMessage());
                    }
                }

                if (!batchReachedServer && batchHadGatewayOrNetworkError) {
                    networkUnreachable = true;
                    Log.w(TAG, "Server unreachable during native batch sync, aborting remaining chunks fast.");
                    break;
                }

                // Fallback for unverified items in this chunk ONLY when batch reached server
                JSONArray unverifiedInChunk = new JSONArray();
                for (int i = 0; i < chunk.length(); i++) {
                    JSONObject item = chunk.optJSONObject(i);
                    if (item != null) {
                        String aId = item.optString("id", "");
                        if (!chunkVerifiedIds.contains(aId)) {
                            unverifiedInChunk.put(item);
                        }
                    }
                }

                if (batchReachedServer && unverifiedInChunk.length() > 0) {
                    String primaryBaseUrl = targetUrls.size() > 0 ? targetUrls.get(0).replaceAll("/api/sync/batch.*", "") : "http://72.62.158.128:3000";
                    for (int i = 0; i < unverifiedInChunk.length(); i++) {
                        JSONObject item = unverifiedInChunk.optJSONObject(i);
                        if (item == null) continue;
                        String actionId = item.optString("id", null);
                        String actionType = item.optString("type", "");
                        JSONObject payload = item.optJSONObject("payload");
                        if (payload == null) continue;

                        String docId = payload.optString("id", actionId);
                        String table = null;
                        String customEp = null;
                        boolean isDelete = actionType.startsWith("DELETE_");
                        boolean isUpdate = actionType.startsWith("UPDATE_") || actionType.startsWith("RESOLVE_") || actionType.startsWith("REJECT_");

                        if ("REORDER_FUNDS".equals(actionType)) {
                            customEp = primaryBaseUrl + "/api/funds/reorder";
                            isDelete = false;
                            isUpdate = false;
                        } else if ("REORDER_CUSTOMER_LISTS".equals(actionType)) {
                            customEp = primaryBaseUrl + "/api/customer-lists/reorder";
                            isDelete = false;
                            isUpdate = false;
                        } else if (actionType.contains("CONTRACT") || actionType.contains("SALE")) {
                            table = "contracts";
                        } else if (actionType.contains("PAYMENT") && !actionType.contains("CONFLICT")) {
                            table = "payments";
                        } else if (actionType.contains("INVENTORY")) {
                            table = "inventory";
                        } else if (actionType.contains("REP")) {
                            table = "reps";
                        } else if (actionType.contains("FUND_TX") || actionType.contains("FUND_TRANSACTION")) {
                            table = "fund-transactions";
                        } else if (actionType.contains("FUND")) {
                            table = "funds";
                        } else if (actionType.contains("CUSTOMER_LIST")) {
                            table = "customer-lists";
                        } else if (actionType.contains("EMPLOYEE_TX") || actionType.contains("EMPLOYEE_TRANSACTION")) {
                            table = "employee-transactions";
                        } else if (actionType.contains("EMPLOYEE")) {
                            table = "employees";
                        } else if (actionType.contains("CONFLICT")) {
                            table = "payment-conflicts";
                        } else if (actionType.contains("APPOINTMENT")) {
                            table = "appointments";
                        }

                        if (table != null || customEp != null) {
                            HttpURLConnection sConn = null;
                            try {
                                String ep = customEp != null ? customEp : (primaryBaseUrl + "/api/" + table);
                                if (customEp == null && (isDelete || isUpdate) && docId != null && !docId.isEmpty()) {
                                    ep += "/" + java.net.URLEncoder.encode(docId, "UTF-8");
                                }
                                String httpMethod = isDelete ? "DELETE" : (isUpdate && docId != null && !docId.isEmpty() ? "PUT" : "POST");
                                URL sUrl = new URL(ep);
                                sConn = (HttpURLConnection) sUrl.openConnection();
                                sConn.setRequestMethod(httpMethod);
                                sConn.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
                                sConn.setRequestProperty("Accept", "application/json");
                                sConn.setConnectTimeout(5000);
                                sConn.setReadTimeout(8000);

                                if (!isDelete) {
                                    sConn.setDoOutput(true);
                                    byte[] rowBytes = payload.toString().getBytes("UTF-8");
                                    OutputStream sOs = sConn.getOutputStream();
                                    sOs.write(rowBytes);
                                    sOs.flush();
                                    sOs.close();
                                }

                                int sCode = sConn.getResponseCode();
                                String sCt = sConn.getContentType();
                                sConn.disconnect();
                                if ((sCode >= 200 && sCode < 300 && (sCt == null || !sCt.toLowerCase().contains("text/html")))
                                        || sCode == 409
                                        || (isDelete && (sCode == 404 || sCode == 410))) {
                                    if (actionId != null) {
                                        chunkVerifiedIds.add(actionId);
                                    }
                                } else if (isUpdate && (sCode == 404 || sCode == 405) && customEp == null) {
                                    // Fallback PUT -> POST once if update target doesn't exist yet on server
                                    HttpURLConnection postConn = null;
                                    try {
                                        URL postUrl = new URL(primaryBaseUrl + "/api/" + table);
                                        postConn = (HttpURLConnection) postUrl.openConnection();
                                        postConn.setRequestMethod("POST");
                                        postConn.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
                                        postConn.setRequestProperty("Accept", "application/json");
                                        postConn.setConnectTimeout(5000);
                                        postConn.setReadTimeout(8000);
                                        postConn.setDoOutput(true);
                                        byte[] rowBytes = payload.toString().getBytes("UTF-8");
                                        OutputStream pOs = postConn.getOutputStream();
                                        pOs.write(rowBytes);
                                        pOs.flush();
                                        pOs.close();
                                        int pCode = postConn.getResponseCode();
                                        String pCt = postConn.getContentType();
                                        if ((pCode >= 200 && pCode < 300 && (pCt == null || !pCt.toLowerCase().contains("text/html"))) || pCode == 409) {
                                            if (actionId != null) {
                                                chunkVerifiedIds.add(actionId);
                                            }
                                        }
                                        postConn.disconnect();
                                    } catch (Throwable pErr) {
                                        if (postConn != null) {
                                            try { postConn.disconnect(); } catch (Throwable ignored) {}
                                        }
                                    }
                                } else if (sCode == 502 || sCode == 503 || sCode == 504) {
                                    networkUnreachable = true;
                                    break;
                                }
                            } catch (Throwable sErr) {
                                if (sConn != null) {
                                    try { sConn.disconnect(); } catch (Throwable ignored) {}
                                }
                                networkUnreachable = true;
                                Log.w(TAG, "Chunk fallback error for " + (table != null ? table : customEp) + ": " + sErr.getMessage());
                                break;
                            }
                        }
                    }
                }

                // Persist incremental progress immediately and strip synced items so queue shrinks cleanly
                if (chunkVerifiedIds.size() > 0) {
                    totalSyncedIds.addAll(chunkVerifiedIds);
                    uploadedCount += chunkVerifiedIds.size();
                    recordNativeSyncedIds(context, chunkVerifiedIds);

                    JSONArray updatedQueue = new JSONArray();
                    for (int i = 0; i < queue.length(); i++) {
                        JSONObject item = queue.optJSONObject(i);
                        if (item != null) {
                            String id = item.optString("id", "");
                            String st = item.optString("status", "pending");
                            if (!totalSyncedIds.contains(id) && !"synced".equals(st)) {
                                updatedQueue.put(item);
                            }
                        }
                    }
                    writeNativePendingQueue(context, updatedQueue.toString());
                    if (instance != null) {
                        instance.updateNotification("تمت مزامنة " + totalSyncedIds.size() + " من " + pendingItems.length() + " عملية في الخلفية ✓");
                    }
                }
            }
        } catch (Throwable e) {
            Log.e(TAG, "Error in performNativeStorageSync: " + e.getMessage());
        }
        return uploadedCount;
    }

    public static synchronized void saveCurrentRepFromWeb(Context context, String repJson) {
        if (context == null) return;
        try {
            SharedPreferences prefs = context.getSharedPreferences(PREFS_ALKARRAR, Context.MODE_PRIVATE);
            if (repJson == null || repJson.trim().isEmpty()) {
                prefs.edit().remove(KEY_CURRENT_REP_JSON).commit();
            } else {
                prefs.edit().putString(KEY_CURRENT_REP_JSON, repJson.trim()).commit();
            }
        } catch (Throwable ignored) {}
    }

    public static synchronized void markNativeTagNotified(Context context, String tag) {
        if (context == null || tag == null || tag.trim().isEmpty()) return;
        try {
            String cleanTag = tag.trim();
            SharedPreferences prefs = context.getSharedPreferences(PREFS_ALKARRAR, Context.MODE_PRIVATE);
            String rawIds = prefs.getString(KEY_NATIVE_NOTIFIED_IDS, "[]");
            JSONArray idArr = new JSONArray(rawIds != null ? rawIds : "[]");
            java.util.LinkedHashSet<String> notifiedIds = new java.util.LinkedHashSet<>();
            for (int i = 0; i < idArr.length(); i++) {
                String v = idArr.optString(i, "");
                if (!v.isEmpty()) notifiedIds.add(v);
            }
            boolean changed = notifiedIds.add(cleanTag);
            if (cleanTag.startsWith("conflict_")) {
                changed = notifiedIds.add(cleanTag.substring("conflict_".length())) || changed;
            }
            if (changed) {
                JSONArray out = new JSONArray();
                int skip = Math.max(0, notifiedIds.size() - 5000);
                int idx = 0;
                for (String id : notifiedIds) {
                    if (idx++ >= skip) out.put(id);
                }
                prefs.edit().putString(KEY_NATIVE_NOTIFIED_IDS, out.toString()).commit();
            }
        } catch (Throwable ignored) {}
    }

    public static synchronized String readNativePulledSnapshot(Context context) {
        if (context == null) return "";
        try {
            File file = new File(context.getFilesDir(), FILE_NAME_PULLED_SNAPSHOT);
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
            SharedPreferences prefs = context.getSharedPreferences(PREFS_ALKARRAR, Context.MODE_PRIVATE);
            String prefsSnapshot = prefs.getString(KEY_PULLED_SNAPSHOT, null);
            if (prefsSnapshot != null && prefsSnapshot.trim().startsWith("{")) {
                return prefsSnapshot.trim();
            }
        } catch (Throwable ignored) {}
        return "";
    }

    public static synchronized long getNativePulledSnapshotTimestamp(Context context) {
        if (context == null) return 0L;
        try {
            SharedPreferences prefs = context.getSharedPreferences(PREFS_ALKARRAR, Context.MODE_PRIVATE);
            return prefs.getLong(KEY_PULLED_AT, 0L);
        } catch (Throwable ignored) {}
        return 0L;
    }

    public static int performNativeServerPullSync(Context context) {
        return performNativeServerPullSync(context, true);
    }

    public static int performNativeServerPullSync(Context context, boolean forceFullPull) {
        if (context == null) context = instance;
        if (context == null) return 0;
        try {
            SharedPreferences prefs = context.getSharedPreferences(PREFS_ALKARRAR, Context.MODE_PRIVATE);
            String customServerUrl = prefs.getString(KEY_SERVER_URL, null);
            if (customServerUrl == null) {
                SharedPreferences capPrefs = context.getSharedPreferences(PREFS_CAPACITOR_STORAGE, Context.MODE_PRIVATE);
                customServerUrl = capPrefs.getString(KEY_SERVER_URL, null);
            }
            if (customServerUrl != null) {
                String lowerCustom = customServerUrl.toLowerCase().replaceAll("/+$", "");
                if (lowerCustom.contains("localhost") || lowerCustom.contains("127.0.0.1") ||
                    lowerCustom.equals("http://72.62.158.128") ||
                    lowerCustom.contains("ais-dev-") || lowerCustom.contains("ais-pre-")) {
                    customServerUrl = null;
                }
            }

            java.util.List<String> baseUrls = new java.util.ArrayList<>();
            for (String u : CANDIDATE_SYNC_URLS) {
                String base = u.replaceAll("/api/sync/batch.*", "");
                if (!baseUrls.contains(base)) {
                    baseUrls.add(base);
                }
            }
            if (customServerUrl != null && (customServerUrl.startsWith("http://") || customServerUrl.startsWith("https://"))) {
                String cleanBase = customServerUrl.replaceAll("/+$", "");
                if (!baseUrls.contains(cleanBase)) {
                    baseUrls.add(0, cleanBase);
                }
            }

            // Lightweight syncVersion check on 15s periodic polling to avoid redundant heavy /api/sync/all downloads when unchanged
            String latestVersionStr = null;
            File existingSnapFile = new File(context.getFilesDir(), FILE_NAME_PULLED_SNAPSHOT);
            if (!forceFullPull && existingSnapFile.exists() && existingSnapFile.length() > 10) {
                long lastPulledAt = prefs.getLong(KEY_PULLED_AT, 0L);
                String lastVer = prefs.getString(KEY_LAST_SYNC_VERSION, "");
                for (String base : baseUrls) {
                    try {
                        URL vUrl = new URL(base + "/api/sync/version");
                        HttpURLConnection vConn = (HttpURLConnection) vUrl.openConnection();
                        vConn.setRequestMethod("GET");
                        vConn.setRequestProperty("Accept", "application/json");
                        vConn.setConnectTimeout(6000);
                        vConn.setReadTimeout(6000);
                        int vCode = vConn.getResponseCode();
                        if (vCode >= 200 && vCode < 300) {
                            InputStream vis = vConn.getInputStream();
                            ByteArrayOutputStream vBaos = new ByteArrayOutputStream();
                            byte[] vBuf = new byte[512];
                            int vl;
                            while ((vl = vis.read(vBuf)) != -1) vBaos.write(vBuf, 0, vl);
                            vis.close();
                            vConn.disconnect();
                            JSONObject vJson = new JSONObject(vBaos.toString("UTF-8"));
                            if (vJson.has("syncVersion")) {
                                long sv = vJson.optLong("syncVersion", 0L);
                                if (sv > 0L) {
                                    latestVersionStr = String.valueOf(sv);
                                    if (!lastVer.isEmpty() && latestVersionStr.equals(lastVer) && (System.currentTimeMillis() - lastPulledAt) < 90000L) {
                                        return 2; // Already up to date
                                    }
                                }
                            }
                            break;
                        }
                        vConn.disconnect();
                    } catch (Throwable ignored) {}
                }
            }

            // Retry up to 2 times for transient reconnection socket delays
            for (int attempt = 0; attempt < 2; attempt++) {
                if (attempt > 0) {
                    try { Thread.sleep(1500); } catch (InterruptedException ignored) {}
                }
                for (String base : baseUrls) {
                    String targetUrl = base + "/api/sync/all";
                    try {
                        URL url = new URL(targetUrl);
                        HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                        conn.setRequestMethod("GET");
                        conn.setRequestProperty("Accept", "application/json");
                        conn.setConnectTimeout(15000);
                        conn.setReadTimeout(25000);

                        int code = conn.getResponseCode();
                        String contentType = conn.getContentType();
                        if (code >= 200 && code < 300 && (contentType == null || !contentType.toLowerCase().contains("text/html"))) {
                            java.io.InputStream is = conn.getInputStream();
                            java.io.ByteArrayOutputStream baos = new java.io.ByteArrayOutputStream();
                            byte[] buf = new byte[4096];
                            int l;
                            while ((l = is.read(buf)) != -1) {
                                baos.write(buf, 0, l);
                            }
                            is.close();
                            conn.disconnect();

                            String respText = baos.toString("UTF-8");
                            if (respText != null && respText.trim().startsWith("{")) {
                                JSONObject root = new JSONObject(respText);
                                if (root.optBoolean("success", false) || root.has("contracts")) {
                                    long pulledNow = System.currentTimeMillis();
                                    File file = new File(context.getFilesDir(), FILE_NAME_PULLED_SNAPSHOT);
                                    File tempFile = new File(context.getFilesDir(), FILE_NAME_PULLED_SNAPSHOT + ".tmp");
                                    try (FileOutputStream fos = new FileOutputStream(tempFile)) {
                                        fos.write(respText.getBytes("UTF-8"));
                                        fos.flush();
                                    }
                                    if (tempFile.exists()) {
                                        tempFile.renameTo(file);
                                    }

                                    long rootSyncVersion = root.optLong("syncVersion", 0L);
                                    if ((latestVersionStr == null || latestVersionStr.isEmpty()) && rootSyncVersion > 0L) {
                                        latestVersionStr = String.valueOf(rootSyncVersion);
                                    }

                                    SharedPreferences.Editor ed = prefs.edit()
                                        .remove(KEY_PULLED_SNAPSHOT)
                                        .putLong(KEY_PULLED_AT, pulledNow);
                                    if (latestVersionStr != null && !latestVersionStr.isEmpty()) {
                                        ed.putString(KEY_LAST_SYNC_VERSION, latestVersionStr);
                                    }
                                    ed.commit();

                                    // Dispatch native OS notifications for new sales/appointments/debts/conflicts when app is closed
                                    if (!isAppUiForeground) {
                                        dispatchNativeNotificationsFromPull(context, root, prefs);
                                    }

                                    Log.i(TAG, "Successfully pulled and cached server snapshot from " + targetUrl);
                                    return 1;
                                }
                            }
                        }
                        conn.disconnect();
                    } catch (Throwable e) {
                        Log.w(TAG, "Pull sync attempt " + (attempt + 1) + " failed for " + targetUrl + ": " + e.getMessage());
                    }
                }
            }
        } catch (Throwable e) {
            Log.w(TAG, "performNativeServerPullSync error: " + e.getMessage());
        }
        return 0;
    }

    private static boolean canPostNativeNotification(Context context) {
        try {
            if (!NotificationManagerCompat.from(context).areNotificationsEnabled()) return false;
            if (Build.VERSION.SDK_INT >= 33) {
                return ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
            }
            return true;
        } catch (Throwable e) {
            return false;
        }
    }

    private static void postNativeBusinessNotification(Context context, String title, String body, String tagKey) {
        try {
            if (!canPostNativeNotification(context)) return;
            NotificationManager manager = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
            if (manager == null) return;

            Uri soundUri = Uri.parse("android.resource://" + context.getPackageName() + "/" + R.raw.superqi_transfer);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                try {
                    manager.deleteNotificationChannel(LEGACY_MAIN_NOTIF_CHANNEL_ID);
                } catch (Throwable ignored) {}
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

            Intent intent = context.getPackageManager().getLaunchIntentForPackage(context.getPackageName());
            if (intent == null) {
                intent = new Intent(context, MainActivity.class);
            }
            intent.setFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            int notifId = (tagKey != null && !tagKey.isEmpty())
                ? ((tagKey.hashCode() & 0x7fffffff) % 1000000 + 10000)
                : bgNotifIdCounter.incrementAndGet();
            PendingIntent pendingIntent = PendingIntent.getActivity(
                context,
                notifId,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0)
            );

            NotificationCompat.Builder builder = new NotificationCompat.Builder(context, MAIN_NOTIF_CHANNEL_ID)
                .setContentTitle(title)
                .setContentText(body)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(body))
                .setSmallIcon(R.mipmap.ic_launcher)
                .setAutoCancel(true)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setSound(soundUri)
                .setDefaults(Notification.DEFAULT_VIBRATE | Notification.DEFAULT_LIGHTS)
                .setContentIntent(pendingIntent);

            manager.notify(tagKey, notifId, builder.build());
        } catch (Throwable e) {
            Log.w(TAG, "postNativeBusinessNotification error: " + e.getMessage());
        }
    }

    private static String normalizeListKey(String s) {
        return s == null ? "" : s.trim().toLowerCase(Locale.ROOT);
    }

    private static synchronized void dispatchNativeNotificationsFromPull(Context context, JSONObject root, SharedPreferences prefs) {
        try {
            boolean seeded = prefs.getBoolean(KEY_NATIVE_NOTIFIED_SEEDED, false);
            String rawIds = prefs.getString(KEY_NATIVE_NOTIFIED_IDS, "[]");
            JSONArray idArr = new JSONArray(rawIds != null ? rawIds : "[]");
            java.util.LinkedHashSet<String> notifiedIds = new java.util.LinkedHashSet<>();
            for (int i = 0; i < idArr.length(); i++) {
                String v = idArr.optString(i, "");
                if (!v.isEmpty()) notifiedIds.add(v);
            }

            JSONArray contracts = root.optJSONArray("contracts");
            JSONArray payments = root.optJSONArray("payments");
            JSONArray appointments = root.optJSONArray("appointments");
            JSONArray conflicts = root.optJSONArray("paymentConflicts");
            JSONArray empTxs = root.optJSONArray("employeeTransactions");
            JSONArray customerLists = root.optJSONArray("customerLists");
            JSONArray serverReps = root.optJSONArray("reps");

            if (!seeded) {
                if (contracts != null) {
                    for (int i = 0; i < contracts.length(); i++) {
                        JSONObject c = contracts.optJSONObject(i);
                        if (c != null && !c.optString("id", "").isEmpty()) notifiedIds.add(c.optString("id"));
                    }
                }
                if (payments != null) {
                    for (int i = 0; i < payments.length(); i++) {
                        JSONObject p = payments.optJSONObject(i);
                        if (p != null && !p.optString("id", "").isEmpty()) notifiedIds.add(p.optString("id"));
                    }
                }
                if (appointments != null) {
                    for (int i = 0; i < appointments.length(); i++) {
                        JSONObject a = appointments.optJSONObject(i);
                        if (a != null && !a.optString("id", "").isEmpty()) notifiedIds.add(a.optString("id"));
                    }
                }
                if (conflicts != null) {
                    for (int i = 0; i < conflicts.length(); i++) {
                        JSONObject c = conflicts.optJSONObject(i);
                        if (c != null && !c.optString("id", "").isEmpty()) {
                            notifiedIds.add(c.optString("id") + "_" + c.optString("status", ""));
                        }
                    }
                }
                if (empTxs != null) {
                    for (int i = 0; i < empTxs.length(); i++) {
                        JSONObject t = empTxs.optJSONObject(i);
                        if (t != null && !t.optString("id", "").isEmpty()) notifiedIds.add(t.optString("id"));
                    }
                }
                JSONArray seedOut = new JSONArray();
                for (String id : notifiedIds) seedOut.put(id);
                prefs.edit()
                    .putBoolean(KEY_NATIVE_NOTIFIED_SEEDED, true)
                    .putString(KEY_NATIVE_NOTIFIED_IDS, seedOut.toString())
                    .commit();
                return;
            }

            // Read logged-in representative permissions if saved (check AlkarrarSync + CapacitorStorage fallbacks)
            JSONObject currentRep = null;
            try {
                String repJson = prefs.getString(KEY_CURRENT_REP_JSON, null);
                if (repJson == null || !repJson.trim().startsWith("{")) {
                    String[] pNames = { PREFS_CAPACITOR_STORAGE, PREFS_CAPACITOR_PREFERENCES };
                    String[] kNames = { "sami_app_logged_rep", "CapacitorStorage.sami_app_logged_rep", "CapacitorPreferences.sami_app_logged_rep", "_cap_sami_app_logged_rep" };
                    for (String pName : pNames) {
                        SharedPreferences cp = context.getSharedPreferences(pName, Context.MODE_PRIVATE);
                        for (String kName : kNames) {
                            String candidate = cp.getString(kName, null);
                            if (candidate != null && candidate.trim().startsWith("{")) {
                                repJson = candidate.trim();
                                prefs.edit().putString(KEY_CURRENT_REP_JSON, repJson).commit();
                                break;
                            }
                        }
                        if (repJson != null && repJson.trim().startsWith("{")) break;
                    }
                }
                if (repJson != null && repJson.trim().startsWith("{")) {
                    currentRep = new JSONObject(repJson.trim());
                }
            } catch (Throwable ignored) {}

            if (currentRep == null) {
                return;
            }

            String repId = currentRep.optString("id", "");
            String repName = currentRep.optString("name", "");
            String role = currentRep.optString("role", "");
            JSONArray allowedArr = currentRep.optJSONArray("allowedListIds");

            // Refresh latest rep role & allowedListIds from pulled server reps if present
            if (serverReps != null) {
                for (int i = 0; i < serverReps.length(); i++) {
                    JSONObject sr = serverReps.optJSONObject(i);
                    if (sr == null) continue;
                    String srId = sr.optString("id", "");
                    String srName = sr.optString("name", "");
                    if ((!repId.isEmpty() && repId.equals(srId))
                        || (!repName.isEmpty() && normalizeListKey(repName).equals(normalizeListKey(srName)))) {
                        String srRole = sr.optString("role", role);
                        if (!srRole.isEmpty()) role = srRole;
                        JSONArray srAllowed = sr.optJSONArray("allowedListIds");
                        if (srAllowed == null) srAllowed = sr.optJSONArray("allowed_list_ids");
                        if (srAllowed != null) allowedArr = srAllowed;
                        break;
                    }
                }
            }

            boolean isAdmin = "admin".equals(role) || "rep-1".equals(repId) || repName.contains("ضياء");
            boolean isSupervisor = "supervisor".equals(role);
            Set<String> allowedLists = new HashSet<>();
            boolean hasAllLists = isAdmin;

            if (!hasAllLists && allowedArr != null) {
                for (int j = 0; j < allowedArr.length(); j++) {
                    String lid = allowedArr.optString(j, "").trim();
                    if ("all".equals(lid)) {
                        hasAllLists = true;
                        break;
                    }
                    if (!lid.isEmpty()) allowedLists.add(lid);
                }
            }
            if (!hasAllLists && isSupervisor && allowedLists.isEmpty()) {
                hasAllLists = true;
            }

            boolean isAdminOrUnrestrictedSupervisor = isAdmin || (isSupervisor && hasAllLists);

            // Build lookup maps to resolve listId from contractId / customerName / listName
            Map<String, String> listNameToId = new HashMap<>();
            if (customerLists != null) {
                for (int i = 0; i < customerLists.length(); i++) {
                    JSONObject l = customerLists.optJSONObject(i);
                    if (l == null) continue;
                    String lid = l.optString("id", "").trim();
                    String lname = normalizeListKey(l.optString("name", ""));
                    if (!lid.isEmpty() && !lname.isEmpty()) {
                        listNameToId.put(lname, lid);
                    }
                }
            }

            Map<String, String> contractIdToListId = new HashMap<>();
            Map<String, String> contractNameToListId = new HashMap<>();
            Map<String, String> contractIdToCustomerName = new HashMap<>();
            if (contracts != null) {
                for (int i = 0; i < contracts.length(); i++) {
                    JSONObject c = contracts.optJSONObject(i);
                    if (c == null) continue;
                    String cid = c.optString("id", "").trim();
                    String cName = c.optString("customerName", c.optString("customer_name", "")).trim();
                    String lid = c.optString("listId", c.optString("list_id", "")).trim();
                    if (lid.isEmpty()) {
                        String lName = normalizeListKey(c.optString("listName", c.optString("list_name", "")));
                        if (!lName.isEmpty() && listNameToId.containsKey(lName)) {
                            lid = listNameToId.get(lName);
                        }
                    }
                    if (!cid.isEmpty() && !cName.isEmpty()) {
                        contractIdToCustomerName.put(cid, cName);
                    }
                    if (!lid.isEmpty()) {
                        if (!cid.isEmpty()) contractIdToListId.put(cid, lid);
                        String normCName = normalizeListKey(cName);
                        if (!normCName.isEmpty()) contractNameToListId.put(normCName, lid);
                    }
                }
            }

            boolean changed = false;

            // 1. New Sales / Contracts -> Anyone who has access to the list
            if (contracts != null) {
                for (int i = 0; i < contracts.length(); i++) {
                    JSONObject c = contracts.optJSONObject(i);
                    if (c == null) continue;
                    String cid = c.optString("id", "");
                    if (cid.isEmpty() || notifiedIds.contains(cid)) continue;
                    notifiedIds.add(cid);
                    changed = true;

                    String cListId = c.optString("listId", c.optString("list_id", "")).trim();
                    if (cListId.isEmpty()) {
                        String lName = normalizeListKey(c.optString("listName", c.optString("list_name", "")));
                        if (!lName.isEmpty() && listNameToId.containsKey(lName)) {
                            cListId = listNameToId.get(lName);
                        }
                    }
                    boolean hasAccess = hasAllLists || (!cListId.isEmpty() && allowedLists.contains(cListId));
                    if (hasAccess) {
                        String cName = c.optString("customerName", c.optString("customer_name", "زبون"));
                        String itemName = c.optString("itemName", c.optString("item_name", "مادة"));
                        String rName = c.optString("repName", c.optString("rep_name", "المندوب"));
                        long price = Math.round(c.optDouble("totalPrice", c.optDouble("total_price", 0)));
                        long inst = Math.round(c.optDouble("dailyInstallment", c.optDouble("daily_installment", 0)));
                        postNativeBusinessNotification(
                            context,
                            "🛍️ إشعار مبيع جديد",
                            "\"" + cName + "\" - القسط: " + String.format(Locale.US, "%,d", inst) + " د.ع - بقيمة (" + String.format(Locale.US, "%,d", price) + " د.ع) - " + itemName + " (" + rName + ")",
                            "sale_" + cid
                        );
                    }
                }
            }

            // 2. Installment Payments notifications disabled per user preference
            if (payments != null) {
                for (int i = 0; i < payments.length(); i++) {
                    JSONObject p = payments.optJSONObject(i);
                    if (p == null) continue;
                    String pid = p.optString("id", "");
                    if (!pid.isEmpty() && !notifiedIds.contains(pid)) {
                        notifiedIds.add(pid);
                        changed = true;
                    }
                }
            }

            // 3. New Appointments -> Anyone who has access to the customer's list
            if (appointments != null) {
                for (int i = 0; i < appointments.length(); i++) {
                    JSONObject a = appointments.optJSONObject(i);
                    if (a == null) continue;
                    String aid = a.optString("id", "");
                    if (aid.isEmpty() || notifiedIds.contains(aid)) continue;
                    notifiedIds.add(aid);
                    changed = true;

                    String aContractId = a.optString("contractId", a.optString("contract_id", "")).trim();
                    String cName = a.optString("customerName", a.optString("customer_name", "زبون")).trim();
                    String aListId = a.optString("listId", a.optString("list_id", "")).trim();
                    if (aListId.isEmpty()) {
                        String lName = normalizeListKey(a.optString("listName", a.optString("list_name", "")));
                        if (!lName.isEmpty() && listNameToId.containsKey(lName)) {
                            aListId = listNameToId.get(lName);
                        }
                    }
                    if (aListId.isEmpty() && !aContractId.isEmpty() && contractIdToListId.containsKey(aContractId)) {
                        aListId = contractIdToListId.get(aContractId);
                    }
                    if (aListId.isEmpty() && !cName.isEmpty()) {
                        String normCust = normalizeListKey(cName);
                        if (contractNameToListId.containsKey(normCust)) {
                            aListId = contractNameToListId.get(normCust);
                        }
                    }

                    boolean hasAccess = hasAllLists || (!aListId.isEmpty() && allowedLists.contains(aListId));
                    if (hasAccess) {
                        String dateStr = a.optString("appointmentDate", a.optString("appointment_date", ""));
                        String timeStr = a.optString("appointmentTime", a.optString("appointment_time", ""));
                        String noteStr = a.optString("note", "");
                        String body = "\"" + cName + "\" - بتاريخ " + dateStr
                            + (!timeStr.isEmpty() ? (" الساعة " + timeStr) : "")
                            + (!noteStr.isEmpty() ? (" (" + noteStr + ")") : "");
                        postNativeBusinessNotification(context, "📅 إشعار موعد جديد", body, "new_appt_" + aid);
                    }
                }
            }

            // 4. Payment Conflicts (pending_review & resolved) -> Anyone who has access to the list or assigned rep
            if (conflicts != null) {
                for (int i = 0; i < conflicts.length(); i++) {
                    JSONObject c = conflicts.optJSONObject(i);
                    if (c == null) continue;
                    String cid = c.optString("id", "");
                    String status = c.optString("status", "");
                    if (cid.isEmpty() || (!"pending_review".equals(status) && !"resolved".equals(status))) continue;
                    String key = cid + "_" + status;
                    String prefixedKey = "conflict_" + key;
                    if (notifiedIds.contains(key) || notifiedIds.contains(prefixedKey)) continue;
                    notifiedIds.add(key);
                    notifiedIds.add(prefixedKey);
                    changed = true;

                    // Skip replaying old conflicts (> 24h) if a client missed seeding
                    try {
                        String tsStr = "resolved".equals(status)
                            ? c.optString("resolvedAt", c.optString("resolved_at", c.optString("createdAt", c.optString("created_at", ""))))
                            : c.optString("createdAt", c.optString("created_at", ""));
                        if (tsStr != null && !tsStr.isEmpty()) {
                            java.text.SimpleDateFormat sdf = new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US);
                            sdf.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
                            String normTs = tsStr.length() >= 19 ? tsStr.substring(0, 19) : tsStr;
                            java.util.Date parsed = sdf.parse(normTs);
                            if (parsed != null && (System.currentTimeMillis() - parsed.getTime()) > 24L * 60L * 60L * 1000L) {
                                continue;
                            }
                        }
                    } catch (Throwable ignored) {}

                    String cRep = c.optString("repName", c.optString("rep_name", "")).trim();
                    String cContractId = c.optString("contractId", c.optString("contract_id", "")).trim();
                    String cName = c.optString("customerName", c.optString("customer_name", "زبون")).trim();
                    String cListId = c.optString("listId", c.optString("list_id", "")).trim();
                    if (cListId.isEmpty()) {
                        String cListName = normalizeListKey(c.optString("listName", c.optString("list_name", "")));
                        if (!cListName.isEmpty() && listNameToId.containsKey(cListName)) {
                            cListId = listNameToId.get(cListName);
                        }
                    }
                    if (cListId.isEmpty() && !cContractId.isEmpty() && contractIdToListId.containsKey(cContractId)) {
                        cListId = contractIdToListId.get(cContractId);
                    }
                    if (cListId.isEmpty() && !cName.isEmpty()) {
                        String normCust = normalizeListKey(cName);
                        if (contractNameToListId.containsKey(normCust)) {
                            cListId = contractNameToListId.get(normCust);
                        }
                    }

                    boolean isMyConflict = !repName.isEmpty() && normalizeListKey(repName).equals(normalizeListKey(cRep));
                    boolean hasAccess = hasAllLists || isMyConflict || (!cListId.isEmpty() && allowedLists.contains(cListId));
                    if (hasAccess) {
                        if ("pending_review".equals(status)) {
                            postNativeBusinessNotification(
                                context,
                                "تنبيه تعارض الدفعات",
                                "دفعة معلقة للزبون \"" + cName + "\" تتجاوز المتبقي مضافة بواسطة " + (cRep.isEmpty() ? "المندوب" : cRep),
                                "conflict_" + cid + "_" + status
                            );
                        } else {
                            long accepted = Math.round(c.optDouble("acceptedAmount", c.optDouble("accepted_amount", c.optDouble("actualRemainingBalance", c.optDouble("actual_remaining_balance", 0)))));
                            long attempted = Math.round(c.optDouble("attemptedAmount", c.optDouble("attempted_amount", 0)));
                            long excess = (c.has("excessAmount") || c.has("excess_amount"))
                                ? Math.round(c.optDouble("excessAmount", c.optDouble("excess_amount", 0)))
                                : Math.max(0L, attempted - accepted);
                            postNativeBusinessNotification(
                                context,
                                "🔔 إشعار تسوية وتصفية دفعة",
                                "تمت تسوية حساب \"" + cName + "\" (المقبول: " + String.format(Locale.US, "%,d", accepted) + " د.ع | الفائض بحوزة " + (cRep.isEmpty() ? "المندوب" : cRep) + ": " + String.format(Locale.US, "%,d", excess) + " د.ع)",
                                "conflict_" + cid + "_" + status
                            );
                        }
                    }
                }
            }

            // 5. Employee / Rep Debts & Repayments -> STRICTLY only the owning account (never admin/supervisor for other accounts)
            if (empTxs != null) {
                JSONArray employeesArr = root.optJSONArray("employees");
                Map<String, String> empIdToName = new HashMap<>();
                Map<String, String> empIdToRepId = new HashMap<>();
                if (employeesArr != null) {
                    for (int i = 0; i < employeesArr.length(); i++) {
                        JSONObject e = employeesArr.optJSONObject(i);
                        if (e == null) continue;
                        String eid = e.optString("id", "").trim();
                        String eName = e.optString("name", "").trim();
                        String eRepId = e.optString("repId", e.optString("rep_id", "")).trim();
                        if (!eid.isEmpty()) {
                            if (!eName.isEmpty()) empIdToName.put(eid, eName);
                            if (!eRepId.isEmpty()) empIdToRepId.put(eid, eRepId);
                        }
                    }
                }
                String normMyName = normalizeListKey(repName).replace('أ', 'ا').replace('إ', 'ا').replace('آ', 'ا').replace('ة', 'ه').replace('ى', 'ي');
                for (int i = 0; i < empTxs.length(); i++) {
                    JSONObject t = empTxs.optJSONObject(i);
                    if (t == null) continue;
                    String tid = t.optString("id", "");
                    if (tid.isEmpty() || notifiedIds.contains(tid)) continue;
                    notifiedIds.add(tid);
                    changed = true;

                    String empId = t.optString("employeeId", t.optString("employee_id", "")).trim();
                    String empName = t.optString("employeeName", t.optString("employee_name", "")).trim();
                    if (empName.isEmpty() && !empId.isEmpty() && empIdToName.containsKey(empId)) {
                        empName = empIdToName.get(empId);
                    }
                    String linkedRepId = !empId.isEmpty() && empIdToRepId.containsKey(empId) ? empIdToRepId.get(empId) : "";
                    String normEmpName = normalizeListKey(empName).replace('أ', 'ا').replace('إ', 'ا').replace('آ', 'ا').replace('ة', 'ه').replace('ى', 'ي');

                    boolean isTarget = (!normMyName.isEmpty() && normMyName.equals(normEmpName))
                        || (!repId.isEmpty() && (
                            repId.equals(empId)
                            || ("rep-emp-" + repId).equals(empId)
                            || ("rep_" + repId).equals(empId)
                            || (!linkedRepId.isEmpty() && repId.equals(linkedRepId))
                        ));
                    if (isTarget) {
                        long amt = Math.round(t.optDouble("amount", 0));
                        String type = t.optString("type", "");
                        String note = t.optString("notes", t.optString("note", ""));
                        String fmtAmt = String.format(Locale.US, "%,d", amt);
                        if ("loan".equals(type)) {
                            postNativeBusinessNotification(
                                context,
                                "💸 إشعار دين / سلفة",
                                "تم تسجيل سلفة/دين بمبلغ (" + fmtAmt + " د.ع)" + (!empName.isEmpty() ? (" لـ \"" + empName + "\"") : "") + (!note.isEmpty() ? (" - " + note) : ""),
                                "emp_debt_" + tid
                            );
                        } else {
                            postNativeBusinessNotification(
                                context,
                                "💵 إشعار راجع دين",
                                "تم تسجيل سداد/راجع دين بمبلغ (" + fmtAmt + " د.ع)" + (!empName.isEmpty() ? (" من \"" + empName + "\"") : "") + (!note.isEmpty() ? (" - " + note) : ""),
                                "emp_repay_" + tid
                            );
                        }
                    }
                }
            }

            if (changed) {
                JSONArray out = new JSONArray();
                int skip = Math.max(0, notifiedIds.size() - 5000);
                int idx = 0;
                for (String id : notifiedIds) {
                    if (idx++ >= skip) out.put(id);
                }
                prefs.edit().putString(KEY_NATIVE_NOTIFIED_IDS, out.toString()).commit();
            }
        } catch (Throwable e) {
            Log.w(TAG, "dispatchNativeNotificationsFromPull error: " + e.getMessage());
        }
    }

    private void acquirePartialWakeLock() {
        try {
            PowerManager powerManager = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (powerManager != null) {
                if (wakeLock == null) {
                    wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Alkarrar:SyncWakeLock");
                    wakeLock.setReferenceCounted(false);
                }
                if (!wakeLock.isHeld()) {
                    wakeLock.acquire(25 * 1000L); // Short bounded hold during active sync only
                }
            }
        } catch (Throwable e) {
            Log.w(TAG, "WakeLock acquisition warning: " + e.getMessage());
        }
    }

    private void releasePartialWakeLock() {
        try {
            if (wakeLock != null && wakeLock.isHeld()) {
                wakeLock.release();
            }
        } catch (Throwable ignored) {}
    }

    private void acquireWifiLock() {
        try {
            android.net.wifi.WifiManager wifiManager = (android.net.wifi.WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
            if (wifiManager != null) {
                if (wifiLock == null) {
                    int mode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.HONEYCOMB_MR1
                        ? android.net.wifi.WifiManager.WIFI_MODE_FULL_HIGH_PERF
                        : android.net.wifi.WifiManager.WIFI_MODE_FULL;
                    wifiLock = wifiManager.createWifiLock(mode, "Alkarrar:WifiSyncLock");
                    wifiLock.setReferenceCounted(false);
                }
                if (!wifiLock.isHeld()) {
                    wifiLock.acquire();
                }
            }
        } catch (Throwable e) {
            Log.w(TAG, "WifiLock acquisition warning: " + e.getMessage());
        }
    }

    private void releaseWifiLock() {
        try {
            if (wifiLock != null && wifiLock.isHeld()) {
                wifiLock.release();
            }
        } catch (Throwable ignored) {}
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        startInForeground("يراقب الاتصال للمزامنة الفورية عند توفر الإنترنت");
        String triggerSource = (intent != null && intent.getAction() != null) ? intent.getAction() : "onStartCommand";
        triggerImmediateSync(triggerSource, !isAppUiForeground);
        scheduleRepeatingAlarmHeartbeat(30000);
        return START_STICKY; // Restart service automatically if memory pressured
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        Log.i(TAG, "Application task removed / closed by user. Triggering immediate background sync & persistence...");
        try {
            acquirePartialWakeLock();
            new Thread(new Runnable() {
                @Override
                public void run() {
                    try {
                        performNativeStorageSync(getApplicationContext());
                    } catch (Throwable e) {
                        Log.w(TAG, "onTaskRemoved sync error: " + e.getMessage());
                    }
                }
            }).start();
        } catch (Throwable ignored) {}

        // Schedule immediate WorkManager sync to guarantee background completion
        try {
            SyncWorker.enqueueImmediateWork(getApplicationContext());
            SyncWorker.enqueueConnectedSyncOnReconnect(getApplicationContext());
        } catch (Throwable ignored) {}

        // Keep service active / restart cleanly via BootReceiver broadcast on Android 8+
        try {
            Intent restartIntent = new Intent(getApplicationContext(), BootReceiver.class);
            restartIntent.setAction(BootReceiver.ACTION_ALARM_SYNC);
            PendingIntent pendingIntent = PendingIntent.getBroadcast(
                getApplicationContext(),
                1001,
                restartIntent,
                PendingIntent.FLAG_ONE_SHOT | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? PendingIntent.FLAG_IMMUTABLE : 0)
            );
            AlarmManager alarmManager = (AlarmManager) getSystemService(Context.ALARM_SERVICE);
            if (alarmManager != null) {
                alarmManager.set(
                    AlarmManager.ELAPSED_REALTIME,
                    SystemClock.elapsedRealtime() + 1500,
                    pendingIntent
                );
            }
        } catch (Throwable ignored) {}

        super.onTaskRemoved(rootIntent);
    }

    public void onTimeout(int startId) {
        handleServiceTimeout();
    }

    public void onTimeout(int startId, int fgsType) {
        handleServiceTimeout();
    }

    private void handleServiceTimeout() {
        Log.w(TAG, "ForegroundService timeout reached. Handing over to WorkManager & AlarmManager...");
        try {
            SyncWorker.enqueueConnectedSyncOnReconnect(getApplicationContext());
            SyncWorker.enqueuePeriodicWork(getApplicationContext());
            scheduleRepeatingAlarmHeartbeat(30000);
        } catch (Throwable ignored) {}
        try {
            stopSelf();
        } catch (Throwable ignored) {}
    }

    @Override
    public void onDestroy() {
        super.onDestroy();
        try {
            if (periodicHandler != null && periodicRunnable != null) {
                periodicHandler.removeCallbacks(periodicRunnable);
            }
            if (connectivityManager != null && networkCallback != null) {
                connectivityManager.unregisterNetworkCallback(networkCallback);
            }
            if (wakeLock != null && wakeLock.isHeld()) {
                wakeLock.release();
            }
            releaseWifiLock();
        } catch (Throwable ignored) {}

        // Enqueue WorkManager & AlarmManager so background sync remains active without background startService errors
        try {
            SyncWorker.enqueueImmediateWork(getApplicationContext());
            SyncWorker.enqueueWork(getApplicationContext());
            scheduleRepeatingAlarmHeartbeat(30000);
        } catch (Throwable ignored) {}
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
