import { useEffect, useState } from 'react';
import { Platform } from 'react-native';

// Keeps the service worker downloads out of the way of the first load.
const START_DELAY_MS = 4000;

// Opening the installed web app always loads the latest deploy (scripts/sw.template.js). This covers
// the app left open in the background: when it comes back, compare its version with the live one.
export function useAppUpdate(): boolean {
  const [outdated, setOutdated] = useState(false);

  useEffect(() => {
    if (Platform.OS !== 'web' || __DEV__ || !('serviceWorker' in navigator)) return;
    const running = document.querySelector<HTMLMetaElement>('meta[name="app-version"]')?.content;
    let registration: ServiceWorkerRegistration | undefined;
    let active = true;

    const check = async () => {
      try {
        const response = await fetch('/version.json', { cache: 'no-store' });
        if (!response.ok) return;
        const { version } = (await response.json()) as { version: string };
        if (!active) return;
        setOutdated(version !== running);
        // This page is already the new version, so its service worker can take over without a reload.
        if (version === running) registration?.waiting?.postMessage('SKIP_WAITING');
      } catch {} // offline: try again the next time the app is opened
    };

    // Runs on start and on every return to the app, so a failed registration is tried again.
    const sync = async () => {
      try {
        if (registration) {
          await registration.update();
        } else {
          registration = await navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' });
          registration.addEventListener('updatefound', () => {
            const worker = registration?.installing;
            worker?.addEventListener('statechange', () => {
              if (worker.state === 'installed') void check();
            });
          });
        }
      } catch {} // the app works without it, only not offline
      await check();
    };

    const onVisible = () => {
      if (document.visibilityState === 'visible') void sync();
    };

    const timer = setTimeout(() => void sync(), START_DELAY_MS);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      active = false;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  return outdated;
}
