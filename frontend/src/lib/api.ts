import { supabase } from "./supabase";

export class ApiError extends Error {
  constructor(message: string, readonly status: number, readonly body?: unknown) {
    super(message);
  }
}

export const apiBaseUrl = (process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:3001").replace(/\/$/, "");

type ApiRequestInit = RequestInit & { timeoutMs?: number };

// Deduplicate concurrent JWT refreshes so parallel page requests do not stampede Supabase Auth.
let refreshInFlight: Promise<string | null> | null = null;

async function refreshAccessToken(): Promise<string | null> {
  if (!supabase) return null;
  if (!refreshInFlight) {
    refreshInFlight = supabase.auth.refreshSession()
      .then(({ data }) => data.session?.access_token ?? null)
      .catch(() => null)
      .finally(() => { refreshInFlight = null; });
  }
  return refreshInFlight;
}

/**
 * Returns a valid Supabase access token, proactively refreshing when the cached
 * JWT is within 60 seconds of expiry so requests do not fail with stale-token 401s.
 */
export async function getFreshAccessToken(): Promise<string | null> {
  if (!supabase) return null;
  const { data } = await supabase.auth.getSession();
  const session = data.session;
  if (!session?.access_token) return null;
  const expiresAtMs = (session.expires_at ?? 0) * 1000;
  if (expiresAtMs > 0 && expiresAtMs < Date.now() + 60_000) {
    const refreshed = await refreshAccessToken();
    if (refreshed) return refreshed;
  }
  return session.access_token;
}

// React development checks and adjacent workspace components can ask for the
// same read at the same time. Share only in-flight GETs: this removes duplicate
// network/database work without serving stale data after a mutation.
type ReadCacheEntry = { request: Promise<unknown>; expiresAt: number };
const readCache = new Map<string, ReadCacheEntry>();

function readCacheTtl(path: string) {
  if (path.includes("/api/bootstrap")) return 30_000;
  if (path.includes("/rulebook/reference-data")) return 30_000;
  if (path.includes("/tally-health") || path.startsWith("/api/active-company")) return 5_000;
  if (path.includes("/launch-control") || path.includes("/contacts") || path.includes("/message-templates")) return 30_000;
  return 0;
}

function isTransientFailure(cause: unknown): boolean {
  if (cause instanceof ApiError) return cause.status === 502 || cause.status === 503 || cause.status === 504;
  if (cause instanceof DOMException && cause.name === "TimeoutError") return true;
  if (cause instanceof TypeError) return true;
  if (cause instanceof Error && cause.name === "TimeoutError") return true;
  return false;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function apiRequest<T>(token: string, path: string, init?: ApiRequestInit): Promise<T> {
  if (path.includes("/local-bootstrap")) path += `${path.includes("?") ? "&" : "?"}serverCapable=1`;
  const { timeoutMs = 20_000, ...requestInit } = init ?? {};
  const method = (requestInit.method ?? "GET").toUpperCase();
  const canDeduplicate = method === "GET" && !requestInit.body && !requestInit.signal;
  const requestKey = canDeduplicate ? `${token}:${apiBaseUrl}${path}` : null;
  const cached = requestKey ? readCache.get(requestKey) : null;
  if (cached && cached.expiresAt > Date.now()) return cached.request as Promise<T>;
  if (cached && cached.expiresAt <= Date.now()) readCache.delete(requestKey!);

  const executeOnce = async (authToken: string): Promise<T> => {
    const headers = new Headers(requestInit.headers);
    headers.set("Authorization", `Bearer ${authToken}`);
    if (requestInit.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = requestInit.signal ? AbortSignal.any([requestInit.signal, timeoutSignal]) : timeoutSignal;
    const response = await fetch(`${apiBaseUrl}${path}`, { ...requestInit, headers, signal });
    const isJson = response.headers.get("content-type")?.includes("application/json");
    const body = isJson ? await response.json() : null;
    if (!response.ok) {
      const message = body && typeof body === "object" && "error" in body && typeof body.error === "string"
        ? body.error
        : `Request failed (${response.status})`;
      throw new ApiError(message, response.status, body);
    }
    return body as T;
  };

  const request = (async () => {
    let activeToken = token;
    let refreshedOnce = false;
    const maxAttempts = method === "GET" ? 2 : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        return await executeOnce(activeToken);
      } catch (cause) {
        if (requestInit.signal?.aborted) throw cause;
        if (cause instanceof ApiError && cause.status === 401 && !refreshedOnce) {
          refreshedOnce = true;
          const fresh = await refreshAccessToken();
          if (fresh && fresh !== activeToken) {
            activeToken = fresh;
            return await executeOnce(activeToken);
          }
        }
        if (method === "GET" && attempt < maxAttempts && isTransientFailure(cause)) {
          await sleep(400);
          continue;
        }
        throw cause;
      }
    }
    throw new Error("Request failed");
  })();

  if (requestKey) {
    const ttl = readCacheTtl(path);
    readCache.set(requestKey, { request, expiresAt: ttl ? Date.now() + ttl : Number.POSITIVE_INFINITY });
    void request.then(() => {
      if (!ttl && readCache.get(requestKey)?.request === request) readCache.delete(requestKey);
    }, () => {
      if (readCache.get(requestKey)?.request === request) readCache.delete(requestKey);
    });
  }
  return request;
}

export function jsonBody(value: unknown) {
  return JSON.stringify(value);
}
