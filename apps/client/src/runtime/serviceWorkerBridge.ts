import type { ClientTier, FsmState } from '@webpulse/shared';

export const SW_CACHE_NAMES = {
  SHELL: 'webpulse-shell-v1',
  PREFETCH: 'webpulse-prefetch-v1',
  MEDIA: 'webpulse-media-v1',
} as const;

export interface ServiceWorkerStatus {
  supported: boolean;
  registered: boolean;
  scope: string | null;
}

/**
 * Coordinates Service Worker registration and FSM state synchronization.
 * Strictly registers ONLY on `reactive` (:4002) and `predictive` (:4003),
 * and actively unregisters if running on `naive` (:4001) to guarantee clean tier isolation.
 */
export class ServiceWorkerBridge {
  private readonly tier: ClientTier;
  private registration: ServiceWorkerRegistration | null = null;

  constructor(tier: ClientTier) {
    this.tier = tier;
  }

  public async initialize(): Promise<ServiceWorkerStatus> {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return { supported: false, registered: false, scope: null };
    }

    if (this.tier === 'naive') {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
      return { supported: true, registered: false, scope: null };
    }

    try {
      this.registration = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      return {
        supported: true,
        registered: true,
        scope: this.registration.scope,
      };
    } catch {
      return { supported: true, registered: false, scope: null };
    }
  }

  public notifyState(state: FsmState): void {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return;
    }
    const target =
      navigator.serviceWorker.controller ??
      this.registration?.active ??
      this.registration?.waiting ??
      null;
    if (!target) {
      return;
    }
    target.postMessage({
      type: 'WEBPULSE_STATE',
      state,
      tier: this.tier,
    });
  }

  public async putPrefetchResponse(url: string, response: Response): Promise<void> {
    if (typeof caches === 'undefined') return;
    try {
      const cache = await caches.open(SW_CACHE_NAMES.PREFETCH);
      await cache.put(url, response.clone());
    } catch {
      // Ignore cache quota or non-browser env errors
    }
  }

  public async getCachedPrefetch(url: string): Promise<Response | undefined> {
    if (typeof caches === 'undefined') return undefined;
    try {
      const cache = await caches.open(SW_CACHE_NAMES.PREFETCH);
      return await cache.match(url);
    } catch {
      return undefined;
    }
  }

  public async clearAllCaches(): Promise<void> {
    if (typeof caches === 'undefined') return;
    await Promise.all(
      Object.values(SW_CACHE_NAMES).map((name) => caches.delete(name)),
    );
  }
}
