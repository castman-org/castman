import { DEFAULT_STUN_URLS, type IceServersResponse } from "@niocast/shared";

/** Maximum time to reuse cached TURN credentials (4h out of 6h default TTL). */
export const MAX_ICE_CACHE_TTL_MS = 4 * 60 * 60 * 1000;
/** Brief cache window for STUN-only fallback so TURN is retried soon after recovery. */
export const STUN_FALLBACK_CACHE_TTL_MS = 20_000;
/** Fraction of TTL after which we serve cached ICE immediately and refresh silently. */
export const ICE_SOFT_REFRESH_RATIO = 0.6;
/** Ratio of server-reported TURN TTL used for safe client-side expiry. */
export const SERVER_TTL_SAFETY_RATIO = 0.75;

export function buildDefaultStunFallback(): IceServersResponse {
  return {
    iceServers: [{ urls: [...DEFAULT_STUN_URLS] }],
    hasTurn: false,
    provider: "stun-only",
  };
}

interface CacheEntry {
  value: IceServersResponse;
  fetchedAt: number;
  softRefreshAt: number;
  expiresAt: number;
  hardExpiresAt: number;
}

export interface IceFetchOptions {
  forceRefresh?: boolean;
  waitTimeoutMs?: number;
}

/**
 * Single-flight ICE/TURN credential cache for WebRTC startup acceleration.
 *
 * Pre-fetches TURN credentials as soon as the room initializes so clicking
 * "Start Cast" / receiving an Offer incurs 0ms HTTP wait, while silently
 * refreshing credentials before expiry and degrading quickly to domestic STUN
 * when cross-border requests stall.
 */
export class IceServerCache {
  private readonly fetcher: (roomId: string) => Promise<IceServersResponse>;
  private readonly now: () => number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<IceServersResponse>>();

  constructor(
    fetcher: (roomId: string) => Promise<IceServersResponse>,
    now: () => number = () => Date.now(),
  ) {
    this.fetcher = fetcher;
    this.now = now;
  }

  peek(roomId: string): IceServersResponse | null {
    const entry = this.cache.get(roomId);
    if (!entry) return null;
    return this.now() < entry.hardExpiresAt ? entry.value : null;
  }

  invalidate(roomId?: string): void {
    if (roomId) {
      this.cache.delete(roomId);
      this.inflight.delete(roomId);
    } else {
      this.cache.clear();
      this.inflight.clear();
    }
  }

  /**
   * Non-blocking background prefetch. Safe to call repeatedly; deduplicates
   * in-flight fetches and skips when a warm cache entry already exists.
   */
  prefetch(roomId: string): void {
    const clean = roomId.trim();
    if (!clean) return;
    const entry = this.cache.get(clean);
    const current = this.now();
    if (entry && entry.value.hasTurn && current < entry.softRefreshAt) {
      return;
    }
    void this.startOrReuseFetch(clean).catch(() => {
      // ignore background prefetch failures; fallback handled on getOrFetch
    });
  }

  async getOrFetch(
    roomId: string,
    options: IceFetchOptions = {},
  ): Promise<IceServersResponse> {
    const clean = roomId.trim() || "default";
    const current = this.now();
    const cached = this.cache.get(clean);

    if (!options.forceRefresh && cached && current < cached.expiresAt) {
      if (current >= cached.softRefreshAt) {
        void this.startOrReuseFetch(clean).catch(() => {});
      }
      return cached.value;
    }

    const fetchPromise = this.startOrReuseFetch(clean);

    try {
      if (options.waitTimeoutMs && options.waitTimeoutMs > 0) {
        return await this.raceWithTimeout(fetchPromise, options.waitTimeoutMs);
      }
      return await fetchPromise;
    } catch {
      // If a previously fetched TURN credential hasn't hit its hard server TTL, reuse it!
      if (cached && cached.value.hasTurn && this.now() < cached.hardExpiresAt) {
        return cached.value;
      }
      return buildDefaultStunFallback();
    }
  }

  private startOrReuseFetch(roomId: string): Promise<IceServersResponse> {
    const existing = this.inflight.get(roomId);
    if (existing) return existing;

    let promise!: Promise<IceServersResponse>;
    promise = (async () => {
      try {
        const result = await this.fetcher(roomId);
        const fetchedAt = this.now();
        this.storeEntry(roomId, result, fetchedAt);
        return result;
      } finally {
        if (this.inflight.get(roomId) === promise) {
          this.inflight.delete(roomId);
        }
      }
    })();

    this.inflight.set(roomId, promise);
    return promise;
  }

  private storeEntry(
    roomId: string,
    value: IceServersResponse,
    fetchedAt: number,
  ): void {
    if (!value.hasTurn) {
      // Never overwrite a still-valid TURN credential with a transient stun-only fallback
      const prev = this.cache.get(roomId);
      if (prev && prev.value.hasTurn && fetchedAt < prev.hardExpiresAt) {
        return;
      }
      this.cache.set(roomId, {
        value,
        fetchedAt,
        softRefreshAt: fetchedAt + STUN_FALLBACK_CACHE_TTL_MS,
        expiresAt: fetchedAt + STUN_FALLBACK_CACHE_TTL_MS,
        hardExpiresAt: fetchedAt + STUN_FALLBACK_CACHE_TTL_MS,
      });
      return;
    }

    const serverTtlMs =
      typeof value.ttl === "number" && value.ttl > 0
        ? value.ttl * 1000
        : 6 * 60 * 60 * 1000;
    const usableTtlMs = Math.min(
      Math.floor(serverTtlMs * SERVER_TTL_SAFETY_RATIO),
      MAX_ICE_CACHE_TTL_MS,
    );
    const softTtlMs = Math.floor(usableTtlMs * ICE_SOFT_REFRESH_RATIO);
    // Keep 95% of server TTL as emergency grace window during cross-border outages
    const hardTtlMs = Math.floor(serverTtlMs * 0.95);

    this.cache.set(roomId, {
      value,
      fetchedAt,
      softRefreshAt: fetchedAt + softTtlMs,
      expiresAt: fetchedAt + usableTtlMs,
      hardExpiresAt: fetchedAt + Math.max(usableTtlMs, hardTtlMs),
    });
  }

  private raceWithTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`ICE fetch timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      promise.then(
        (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  }
}
