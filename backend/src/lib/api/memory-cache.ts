type CacheEntry<T> = {
  expiresAt: number;
  promise: Promise<T>;
};

export function createMemoryCache<T>(defaultTtlMs = 60_000, maxEntries = 200) {
  const store = new Map<string, CacheEntry<T>>();

  function prune() {
    if (store.size <= maxEntries) return;
    const now = Date.now();
    for (const [key, entry] of store) {
      if (entry.expiresAt <= now || store.size > Math.floor(maxEntries * 0.8)) {
        store.delete(key);
      }
    }
  }

  async function getOrLoad(
    key: string,
    loader: () => Promise<T>,
    options: { fresh?: boolean; ttlMs?: number } = {},
  ): Promise<{ value: T; hit: boolean }> {
    const now = Date.now();
    const existing = store.get(key);
    if (!options.fresh && existing && existing.expiresAt > now) {
      return { value: await existing.promise, hit: true };
    }
    const ttlMs = options.ttlMs ?? defaultTtlMs;
    const promise = loader();
    const entry: CacheEntry<T> = { expiresAt: now + ttlMs, promise };
    store.set(key, entry);
    prune();
    try {
      const value = await promise;
      return { value, hit: false };
    } catch (error) {
      if (store.get(key) === entry) store.delete(key);
      throw error;
    }
  }

  function invalidatePrefix(prefix: string) {
    for (const key of store.keys()) {
      if (key.startsWith(prefix)) store.delete(key);
    }
  }

  return { getOrLoad, invalidatePrefix, store };
}
