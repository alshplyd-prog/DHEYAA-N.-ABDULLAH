package com.alkarrar.mobile;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.net.ConnectivityManager;
import android.net.NetworkCapabilities;
import android.os.Build;
import android.util.Log;

public class BootReceiver extends BroadcastReceiver {
    private static final String TAG = "BootReceiver";
    public static final String ACTION_ALARM_SYNC = "com.alkarrar.mobile.ACTION_ALARM_SYNC";

    private static boolean hasInternet(Context context) {
        try {
            ConnectivityManager cm = (ConnectivityManager) context.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return false;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                android.net.Network active = cm.getActiveNetwork();
                if (active == null) return false;
                NetworkCapabilities caps = cm.getNetworkCapabilities(active);
                return caps != null && caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
            } else {
                android.net.NetworkInfo info = cm.getActiveNetworkInfo();
                return info != null && info.isConnected();
            }
        } catch (Throwable e) {
            return false;
        }
    }

    @Override
    public void onReceive(final Context context, Intent intent) {
        if (context == null || intent == null) return;
        final String action = intent.getAction();
        Log.i(TAG, "Received broadcast action: " + action);

        if (Intent.ACTION_BOOT_COMPLETED.equals(action) ||
            Intent.ACTION_MY_PACKAGE_REPLACED.equals(action) ||
            "android.intent.action.QUICKBOOT_POWERON".equals(action) ||
            "com.htc.intent.action.QUICKBOOT_POWERON".equals(action) ||
            ACTION_ALARM_SYNC.equals(action) ||
            ConnectivityManager.CONNECTIVITY_ACTION.equals(action)) {

            final Context appCtx = context.getApplicationContext();

            // Always keep ForegroundSyncService & WorkManager active when possible
            try {
                ForegroundSyncService.startSyncService(appCtx);
            } catch (Throwable ignored) {}

            try {
                if (ConnectivityManager.CONNECTIVITY_ACTION.equals(action) || ACTION_ALARM_SYNC.equals(action)) {
                    SyncWorker.enqueueConnectedSyncOnReconnect(appCtx);
                } else {
                    SyncWorker.enqueueWork(appCtx);
                    SyncWorker.enqueuePeriodicWork(appCtx);
                }
            } catch (Throwable ignored) {}

            // Keep AlarmManager heartbeat alive even when service is stopped by OEM battery saver
            try {
                android.app.AlarmManager am = (android.app.AlarmManager) appCtx.getSystemService(Context.ALARM_SERVICE);
                if (am != null) {
                    Intent alarmIntent = new Intent(appCtx, BootReceiver.class);
                    alarmIntent.setAction(ACTION_ALARM_SYNC);
                    android.app.PendingIntent pi = android.app.PendingIntent.getBroadcast(
                        appCtx,
                        9982,
                        alarmIntent,
                        android.app.PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M ? android.app.PendingIntent.FLAG_IMMUTABLE : 0)
                    );
                    long triggerAt = android.os.SystemClock.elapsedRealtime() + 60000L;
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && !am.canScheduleExactAlarms()) {
                        am.setAndAllowWhileIdle(android.app.AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi);
                    } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                        am.setExactAndAllowWhileIdle(android.app.AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi);
                    } else {
                        am.set(android.app.AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi);
                    }
                }
            } catch (Throwable ignored) {}

            // Run fast background push & pull with strict <6s watchdog to avoid BroadcastReceiver ANR
            if (hasInternet(appCtx)) {
                final PendingResult pendingResult = goAsync();
                final java.util.concurrent.atomic.AtomicBoolean finished = new java.util.concurrent.atomic.AtomicBoolean(false);
                android.os.Handler timeoutHandler = new android.os.Handler(android.os.Looper.getMainLooper());
                timeoutHandler.postDelayed(new Runnable() {
                    @Override
                    public void run() {
                        if (finished.compareAndSet(false, true)) {
                            try {
                                pendingResult.finish();
                            } catch (Throwable ignored) {}
                        }
                    }
                }, 5500L);

                new Thread(new Runnable() {
                    @Override
                    public void run() {
                        try {
                            ForegroundSyncService.performNativeStorageSync(appCtx);
                            int pulled = ForegroundSyncService.performNativeServerPullSync(appCtx, false);
                            if (pulled == 1) {
                                Intent pullIntent = new Intent("com.alkarrar.mobile.BACKGROUND_PULL_COMPLETE");
                                pullIntent.setPackage(appCtx.getPackageName());
                                appCtx.sendBroadcast(pullIntent);
                            }
                        } catch (Throwable t) {
                            Log.w(TAG, "BootReceiver background sync error: " + t.getMessage());
                        } finally {
                            if (finished.compareAndSet(false, true)) {
                                try {
                                    pendingResult.finish();
                                } catch (Throwable ignored) {}
                            }
                        }
                    }
                }).start();
            }
        }
    }
}
