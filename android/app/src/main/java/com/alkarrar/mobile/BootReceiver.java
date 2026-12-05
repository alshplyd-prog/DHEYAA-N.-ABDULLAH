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

            // Run native push & pull immediately in background even if Android 12+ blocks FGS launch
            if (hasInternet(appCtx)) {
                final PendingResult pendingResult = goAsync();
                new Thread(new Runnable() {
                    @Override
                    public void run() {
                        try {
                            ForegroundSyncService.performNativeStorageSync(appCtx);
                            int pulled = ForegroundSyncService.performNativeServerPullSync(appCtx, true);
                            if (pulled == 1) {
                                Intent pullIntent = new Intent("com.alkarrar.mobile.BACKGROUND_PULL_COMPLETE");
                                pullIntent.setPackage(appCtx.getPackageName());
                                appCtx.sendBroadcast(pullIntent);
                            }
                        } catch (Throwable t) {
                            Log.w(TAG, "BootReceiver background sync error: " + t.getMessage());
                        } finally {
                            try {
                                pendingResult.finish();
                            } catch (Throwable ignored) {}
                        }
                    }
                }).start();
            }
        }
    }
}
