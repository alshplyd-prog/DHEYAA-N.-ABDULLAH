package com.alkarrar.mobile;

import android.content.Context;
import android.content.Intent;

import androidx.annotation.NonNull;
import androidx.work.BackoffPolicy;
import androidx.work.Constraints;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.OutOfQuotaPolicy;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

import java.util.concurrent.TimeUnit;

public class SyncWorker extends Worker {

    public static final String UNIQUE_WORK_NAME = "alkarrar_sync_worker";
    public static final String IMMEDIATE_WORK_NAME = "alkarrar_immediate_sync_worker";
    public static final String PERIODIC_WORK_NAME = "alkarrar_periodic_sync_worker";

    public SyncWorker(@NonNull Context context, @NonNull WorkerParameters workerParams) {
        super(context, workerParams);
    }

    @NonNull
    @Override
    public Result doWork() {
        try {
            Context appContext = getApplicationContext();
            // 1. Push any pending offline items to PostgreSQL
            ForegroundSyncService.performNativeStorageSync(appContext);

            // 2. Pull latest authoritative server snapshot (/api/sync/all) & dispatch OS notifications if closed
            int pulled = ForegroundSyncService.performNativeServerPullSync(appContext, true);

            // 3. Ensure periodic connected background sync & foreground service remain active
            enqueuePeriodicWork(appContext);
            try {
                ForegroundSyncService.startSyncService(appContext);
            } catch (Throwable ignored) {}

            if (pulled == 1) {
                try {
                    Intent pullIntent = new Intent("com.alkarrar.mobile.BACKGROUND_PULL_COMPLETE");
                    pullIntent.setPackage(appContext.getPackageName());
                    appContext.sendBroadcast(pullIntent);
                } catch (Throwable ignored) {}
                return Result.success();
            } else if (pulled == 2) {
                return Result.success();
            }

            // If network had just reconnected and wasn't fully ready yet, let WorkManager retry with backoff
            if (getRunAttemptCount() < 3) {
                return Result.retry();
            }
            return Result.success();
        } catch (Exception e) {
            if (getRunAttemptCount() < 3) {
                return Result.retry();
            }
            return Result.failure();
        }
    }

    public static void enqueueWork(@NonNull Context context) {
        if (context == null) {
            return;
        }
        Context appCtx = context.getApplicationContext();

        Constraints constraints = new Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build();

        OneTimeWorkRequest syncRequest = new OneTimeWorkRequest.Builder(SyncWorker.class)
                .setConstraints(constraints)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
                .build();

        WorkManager.getInstance(appCtx)
                .enqueueUniqueWork(UNIQUE_WORK_NAME, ExistingWorkPolicy.KEEP, syncRequest);

        enqueuePeriodicWork(appCtx);
    }

    public static void enqueueConnectedSyncOnReconnect(@NonNull Context context) {
        if (context == null) {
            return;
        }
        try {
            Context appCtx = context.getApplicationContext();
            Constraints constraints = new Constraints.Builder()
                    .setRequiredNetworkType(NetworkType.CONNECTED)
                    .build();

            OneTimeWorkRequest reconnectRequest = new OneTimeWorkRequest.Builder(SyncWorker.class)
                    .setConstraints(constraints)
                    .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                    .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 10, TimeUnit.SECONDS)
                    .build();

            WorkManager.getInstance(appCtx)
                    .enqueueUniqueWork(UNIQUE_WORK_NAME, ExistingWorkPolicy.REPLACE, reconnectRequest);

            enqueuePeriodicWork(appCtx);
        } catch (Throwable ignored) {}
    }

    public static void enqueuePeriodicWork(@NonNull Context context) {
        if (context == null) {
            return;
        }
        try {
            Constraints constraints = new Constraints.Builder()
                    .setRequiredNetworkType(NetworkType.CONNECTED)
                    .build();

            PeriodicWorkRequest periodicRequest = new PeriodicWorkRequest.Builder(SyncWorker.class, 15, TimeUnit.MINUTES)
                    .setConstraints(constraints)
                    .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
                    .build();

            WorkManager.getInstance(context.getApplicationContext())
                    .enqueueUniquePeriodicWork(PERIODIC_WORK_NAME, ExistingPeriodicWorkPolicy.KEEP, periodicRequest);
        } catch (Throwable ignored) {}
    }

    public static void enqueueImmediateWork(@NonNull Context context) {
        if (context == null) {
            return;
        }
        Context appCtx = context.getApplicationContext();

        Constraints constraints = new Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build();

        OneTimeWorkRequest immediateRequest = new OneTimeWorkRequest.Builder(SyncWorker.class)
                .setConstraints(constraints)
                .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
                .build();

        WorkManager.getInstance(appCtx)
                .enqueueUniqueWork(IMMEDIATE_WORK_NAME, ExistingWorkPolicy.REPLACE, immediateRequest);

        enqueuePeriodicWork(appCtx);
    }
}
