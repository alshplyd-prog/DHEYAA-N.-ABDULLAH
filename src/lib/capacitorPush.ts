import { Capacitor } from '@capacitor/core';
import { LocalNotifications } from '@capacitor/local-notifications';
import { fetchWithFallback } from './apiConfig';

export interface PushNotificationPayload {
  title?: string;
  body?: string;
  data?: any;
}

const CHANNEL_ID = 'alkarrar_main_channel_v2';
let isChannelCreated = false;
let isListenerRegistered = false;
const notifiedTagsCache = new Map<string, number>();

function getAndroidBridge(): any {
  if (typeof window === 'undefined') return null;
  return (window as any).AndroidInterface || (window as any).AndroidPrinter || (window as any).Android || null;
}

/**
 * Initializes native notification channels and permissions, or Web/PWA Service Worker Push
 */
export async function initCapacitorPush(
  onNotification?: (notification: PushNotificationPayload) => void,
  onToken?: (token: string) => void,
  currentRep?: any
): Promise<boolean> {
  try {
    if (Capacitor.isNativePlatform()) {
      // 1. Create Android Notification Channel with high importance for lock screen & banner alerts
      if (!isChannelCreated) {
        try {
          await LocalNotifications.deleteChannel({ id: 'alkarrar_main_channel' }).catch(() => {});
          await LocalNotifications.createChannel({
            id: CHANNEL_ID,
            name: 'تنبيهات الكرار للتقسيط',
            description: 'إشعارات وتنبيهات المبيعات والمواعيد والتعارضات المالية والديون',
            importance: 5, // High importance (heads-up banner and sound on lockscreen)
            visibility: 1, // Public visibility (shows on lockscreen)
            sound: 'superqi_transfer.wav',
            vibration: true,
            lights: true,
            lightColor: '#0d9488',
          });
          isChannelCreated = true;
        } catch (chanErr) {
          console.warn('[Push] Channel creation notice:', chanErr);
        }
      }

      // 2. Request local notification permissions if not already granted
      try {
        const perm = await LocalNotifications.checkPermissions();
        if (perm.display !== 'granted') {
          const reqRes = await LocalNotifications.requestPermissions();
          console.log('[Push] Notification permission requested:', reqRes?.display);
        }
      } catch (permErr) {
        console.warn('[Push] Permission check notice:', permErr);
      }

      // Also request permissions via Android bridge if available and not yet granted
      try {
        const bridge = getAndroidBridge();
        if (bridge) {
          const hasPerm = typeof bridge.hasNotificationPermission === 'function' ? bridge.hasNotificationPermission() : false;
          if (!hasPerm && typeof bridge.requestNotificationPermission === 'function') {
            bridge.requestNotificationPermission();
          } else if (!hasPerm && typeof bridge.requestPermissions === 'function') {
            bridge.requestPermissions();
          }
        }
      } catch (e) {}

      // 3. Register click listener once to bring app to front or navigate
      if (!isListenerRegistered) {
        try {
          await LocalNotifications.addListener('localNotificationActionPerformed', (notification) => {
            if (onNotification) {
              onNotification({
                title: notification.notification.title,
                body: notification.notification.body,
                data: notification.notification.extra,
              });
            }
          });
          isListenerRegistered = true;
        } catch (listenerErr) {
          // Listener might already be active
        }
      }

      return true;
    } else {
      // In Web / PWA browser: ensure service worker is active for web notifications & push subscription
      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
        try {
          const regs = await navigator.serviceWorker.getRegistrations().catch(() => []);
          if (!regs || regs.length === 0) {
            await navigator.serviceWorker.register('/sw.js').catch(() => null);
          }
          await registerWebPushSubscription(currentRep);
        } catch (swErr) {
          console.warn('[Push] Web SW init notice:', swErr);
        }
      }
      return true;
    }
  } catch (err) {
    console.warn('[Push] initCapacitorPush error:', err);
    return false;
  }
}

function urlBase64ToUint8Array(base64String: string) {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/\-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

export async function registerWebPushSubscription(currentRep?: any): Promise<void> {
  if (typeof window === 'undefined' || Capacitor.isNativePlatform()) return;
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return;
  if (!('Notification' in window) || Notification.permission !== 'granted') return;

  try {
    const regs = await navigator.serviceWorker.getRegistrations().catch(() => []);
    if (!regs || regs.length === 0) {
      await navigator.serviceWorker.register('/sw.js').catch(() => null);
    }
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const keyRes = await fetchWithFallback('/api/push-vapid-public-key').then(r => r.json()).catch(() => null);
      if (!keyRes || !keyRes.publicKey) return;
      const applicationServerKey = urlBase64ToUint8Array(keyRes.publicKey);
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey,
      });
    }

    if (sub) {
      await fetchWithFallback('/api/push-subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          subscription: sub,
          repId: currentRep?.id || null,
          repName: currentRep?.name || null,
          role: currentRep?.role || null,
          allowedListIds: currentRep?.allowedListIds || [],
        }),
      }).catch(() => {});
    }
  } catch (err) {
    console.warn('[Push] registerWebPushSubscription notice:', err);
  }
}

/**
 * Checks if external device notifications are currently granted
 */
export async function isExternalNotificationEnabled(): Promise<boolean> {
  try {
    const androidBridge = getAndroidBridge();
    if (androidBridge && typeof androidBridge.hasNotificationPermission === 'function') {
      try {
        if (androidBridge.hasNotificationPermission()) {
          return true;
        }
      } catch (e) {}
    }

    if (Capacitor.isNativePlatform()) {
      const perm = await LocalNotifications.checkPermissions();
      return perm.display === 'granted';
    }

    if (typeof window !== 'undefined' && 'Notification' in window) {
      return Notification.permission === 'granted';
    }
  } catch (e) {
    console.warn('[Push] isExternalNotificationEnabled check error:', e);
  }
  return false;
}

/**
 * Requests external device notification permission from the operating system
 */
export async function requestExternalNotificationPermission(currentRep?: any): Promise<boolean> {
  try {
    const androidBridge = getAndroidBridge();

    if (Capacitor.isNativePlatform()) {
      let granted = false;
      try {
        const res = await LocalNotifications.requestPermissions();
        granted = res.display === 'granted';
      } catch (e) {}

      if (!granted && androidBridge && typeof androidBridge.requestNotificationPermission === 'function') {
        try {
          androidBridge.requestNotificationPermission();
          await new Promise((r) => setTimeout(r, 400));
        } catch (e) {}
      }

      await initCapacitorPush(undefined, undefined, currentRep);
      return await isExternalNotificationEnabled();
    }

    if (androidBridge && typeof androidBridge.hasNotificationPermission === 'function') {
      if (!androidBridge.hasNotificationPermission() && typeof androidBridge.requestNotificationPermission === 'function') {
        androidBridge.requestNotificationPermission();
        await new Promise((r) => setTimeout(r, 400));
      }
      if (androidBridge.hasNotificationPermission()) return true;
    }

    if (typeof window !== 'undefined' && 'Notification' in window) {
      const perm = Notification.permission === 'granted'
        ? 'granted'
        : await Notification.requestPermission().catch(() => 'denied');
      if (perm === 'granted') {
        await registerWebPushSubscription(currentRep);
        return true;
      }
      return false;
    }
  } catch (e) {
    console.warn('[Push] requestExternalNotificationPermission error:', e);
  }
  return false;
}

/**
 * Sends a single, deduplicated external notification to the device (APK Lockscreen/Notification bar or Web/PWA)
 */
export async function sendExternalNotification(
  title: string,
  body: string,
  options?: {
    id?: number;
    tag?: string;
    data?: any;
    vibrate?: number[];
    icon?: string;
    badge?: string;
  }
): Promise<boolean> {
  try {
    // Deduplication check: prevent firing identical notifications within 3 seconds
    const notifTag = options?.tag || `${title}_${body}`;
    const now = Date.now();
    const lastSent = notifiedTagsCache.get(notifTag);
    if (lastSent && now - lastSent < 3000) {
      return false; // Throttled burst duplicate
    }
    notifiedTagsCache.set(notifTag, now);
    if (notifiedTagsCache.size > 250) {
      for (const [k, t] of notifiedTagsCache.entries()) {
        if (now - t > 60000) notifiedTagsCache.delete(k);
      }
    }

    // 1. Native Capacitor Android / iOS (APK) or Android Javascript Interface
    try {
      const androidBridge = getAndroidBridge();
      if (androidBridge) {
        if (typeof androidBridge.showNotificationWithTag === 'function') {
          const ok = androidBridge.showNotificationWithTag(title || 'الكرار للتقسيط', body || '', notifTag);
          if (ok) return true;
        }
        if (typeof androidBridge.showNotification === 'function') {
          const ok = androidBridge.showNotification(title || 'الكرار للتقسيط', body || '');
          if (ok) return true;
        }
      }
    } catch (bridgeErr) {}

    if (Capacitor.isNativePlatform()) {
      try {
        if (!isChannelCreated) {
          try {
            await LocalNotifications.deleteChannel({ id: 'alkarrar_main_channel' }).catch(() => {});
            await LocalNotifications.createChannel({
              id: CHANNEL_ID,
              name: 'تنبيهات الكرار للتقسيط',
              description: 'إشعارات وتنبيهات المبيعات والمواعيد والتعارضات المالية والديون',
              importance: 5,
              visibility: 1,
              sound: 'superqi_transfer.wav',
              vibration: true,
              lights: true,
              lightColor: '#0d9488',
            });
            isChannelCreated = true;
          } catch (chanErr) {}
        }

        let deterministicId = 0;
        if (options?.tag) {
          let hash = 0;
          for (let i = 0; i < options.tag.length; i++) {
            hash = ((hash << 5) - hash) + options.tag.charCodeAt(i);
            hash |= 0;
          }
          deterministicId = (Math.abs(hash) % 1000000) + 10000;
        }
        const notifId = options?.id ?? (deterministicId || (Math.floor(Math.random() * 2147483640) + 1));
        await LocalNotifications.schedule({
          notifications: [
            {
              id: notifId,
              title: title || 'الكرار للتقسيط',
              body: body || '',
              channelId: CHANNEL_ID,
              sound: 'superqi_transfer.wav',
              smallIcon: 'ic_launcher',
              iconColor: '#0d9488',
              schedule: { at: new Date(Date.now() + 50) }, // Schedule immediately
              extra: options?.data || {},
            },
          ],
        });
        return true;
      } catch (nativeErr) {
        console.warn('[Push] Native LocalNotifications.schedule error:', nativeErr);
      }
    }

    // 2. Web / PWA Browser on Mobile or Desktop
    const iconUrl = options?.icon || '/pwa-192x192.png';
    const badgeUrl = options?.badge || '/favicon.png';
    const webTag = options?.tag || `alkarrar-${Date.now()}`;
    const vibratePattern = options?.vibrate || [200, 100, 200];

    // Priority A: Try ServiceWorker showNotification (Works reliably in Chrome on Android & PWA)
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      try {
        let reg = await navigator.serviceWorker.ready.catch(() => null);
        if (!reg) {
          const regs = await navigator.serviceWorker.getRegistrations().catch(() => []);
          reg = regs[0] || null;
        }

        if (reg && typeof reg.showNotification === 'function') {
          await reg.showNotification(title, {
            body: body || '',
            icon: iconUrl,
            badge: badgeUrl,
            tag: webTag,
            vibrate: vibratePattern,
            data: options?.data || {},
            renotify: true,
          });
          return true;
        }

        // Priority B: Post to active controller
        if (navigator.serviceWorker.controller) {
          navigator.serviceWorker.controller.postMessage({
            type: 'SHOW_NOTIFICATION',
            payload: {
              title,
              body,
              icon: iconUrl,
              badge: badgeUrl,
              tag: webTag,
              vibrate: vibratePattern,
              data: options?.data || {},
            },
          });
          return true;
        }
      } catch (swErr) {
        console.warn('[Push] ServiceWorker showNotification error:', swErr);
      }
    }

    // Priority C: Direct new Notification (Desktop Safari / Firefox / Chrome Desktop fallback)
    if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'granted') {
      try {
        new Notification(title, {
          body: body || '',
          icon: iconUrl,
          badge: badgeUrl,
          tag: webTag,
          data: options?.data || {},
        });
        return true;
      } catch (directErr) {
        console.warn('[Push] Direct window.Notification error:', directErr);
      }
    }
  } catch (err) {
    console.warn('[Push] sendExternalNotification unexpected error:', err);
  }
  return false;
}
