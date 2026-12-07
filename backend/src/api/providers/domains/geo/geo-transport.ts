import { AppError, ValidationError } from '../../../../errors';
import { logger } from '../../../../utils/logger';
import { fetchOutbound, type PrivateEndpointPolicy } from '../../../../utils/outbound-url';

export const GEO_USER_AGENT = 'VROOM-Car-Tracker/1.0 (self-hosted vehicle log)';
export const GEO_TIMEOUT_MS = 6_000;
const MAX_QUEUE_MS = 3_000;
const MAX_TRACKED_HOSTS = 1_000;
const METRES_PER_DEGREE = 111_320;

export class GeocoderBusyError extends AppError {
  constructor() {
    super('The place finder is busy. Try again in a moment.', 503, true);
  }
}

const nextSlot = new Map<string, number>();

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

async function waitForSlot(url: string, intervalMs: number): Promise<void> {
  if (intervalMs <= 0) return;
  const key = hostOf(url);
  const now = Date.now();
  if (nextSlot.size > MAX_TRACKED_HOSTS) {
    for (const [host, at] of nextSlot) if (at < now) nextSlot.delete(host);
  }
  const slot = Math.max(now, nextSlot.get(key) ?? 0);
  if (slot - now > MAX_QUEUE_MS) throw new GeocoderBusyError();
  nextSlot.set(key, slot + intervalMs);
  if (slot > now) await Bun.sleep(slot - now);
}

export function trimGeoBaseUrl(url: string): string {
  return url.replace(/\/+$/, '');
}

export function degrees(e6: number): string {
  return String(Number((e6 / 1_000_000).toFixed(6)));
}

export function distanceMetres(latE6: number, lngE6: number, lat: number, lng: number): number {
  const dLat = lat - latE6 / 1_000_000;
  let dLng = lng - lngE6 / 1_000_000;
  if (dLng > 180) dLng -= 360;
  if (dLng < -180) dLng += 360;
  const cosLat = Math.cos((latE6 / 1_000_000) * (Math.PI / 180));
  return Math.round(Math.hypot(dLat, dLng * cosLat) * METRES_PER_DEGREE);
}

interface GeoRequest {
  providerType: string;
  url: string;
  lang: string;
  minIntervalMs: number;
  outbound: PrivateEndpointPolicy;
  headers?: Record<string, string>;
}

function failureReason(err: unknown): string {
  const name = err instanceof Error ? err.name : '';
  return name === 'TimeoutError' || name === 'AbortError' ? 'timed out' : 'network error';
}

export async function getGeoJson<T>(req: GeoRequest): Promise<T | null> {
  await waitForSlot(req.url, req.minIntervalMs);
  let res: Response;
  try {
    res = await fetchOutbound(
      req.url,
      {
        method: 'GET',
        headers: {
          accept: 'application/json',
          'user-agent': GEO_USER_AGENT,
          'accept-language': req.lang,
          ...req.headers,
        },
        signal: AbortSignal.timeout(GEO_TIMEOUT_MS),
      },
      'Geocoder base URL',
      req.outbound
    );
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    const reason = failureReason(err);
    logger.warn(`Geocoder ${req.providerType} request failed`, { reason });
    throw new Error(`Geocoder request failed: ${reason}`);
  }

  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    logger.warn(`Geocoder ${req.providerType} non-2xx`, { status: res.status });
    throw new Error(`Geocoder returned HTTP ${res.status}`);
  }

  return (await res.json().catch(() => null)) as T | null;
}
