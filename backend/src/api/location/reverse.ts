import { and, asc, eq, ne } from 'drizzle-orm';
import type { AsyncHandle } from '../../db/async-sqlite';
import { userPreferences, userProviders } from '../../db/schema';
import type { LocationPrecision } from '../../db/types';
import { AppError } from '../../errors';
import { logger } from '../../utils/logger';
import type { GeoCandidate } from '../providers/domains/geo/geo-provider';
import { getGeoProvider } from '../providers/domains/geo/registry';
import { coarsenE6 } from './point';

export interface ReverseResult {
  candidates: GeoCandidate[];
  attribution: string | null;
  configured: boolean;
}

export interface ReverseRequest {
  latE6: number;
  lngE6: number;
  lang: string;
  prefer?: 'fuel';
}

const CANDIDATE_LIMIT = 5;
const SENT_GRID_E6 = 100;

export function sentCoordinate(value: number, precision: LocationPrecision): number {
  return coarsenE6(Math.round(value / SENT_GRID_E6) * SENT_GRID_E6 || 0, precision);
}

function ranked(candidates: GeoCandidate[], prefer: 'fuel' | undefined): GeoCandidate[] {
  const first = (c: GeoCandidate) =>
    prefer === 'fuel' && (c.kind === 'fuel_station' || c.kind === 'charger') ? 0 : 1;
  return [...candidates]
    .sort((a, b) => first(a) - first(b) || a.distanceM - b.distanceM)
    .slice(0, CANDIDATE_LIMIT);
}

async function loadGeocoder(db: AsyncHandle, userId: string) {
  const rows = await db
    .select({
      enabled: userPreferences.locationEnabled,
      precision: userPreferences.locationPrecision,
      defaults: userPreferences.providerDefaults,
      provider: userProviders,
    })
    .from(userPreferences)
    .leftJoin(
      userProviders,
      and(
        eq(userProviders.userId, userPreferences.userId),
        eq(userProviders.domain, 'geo'),
        ne(userProviders.status, 'disabled')
      )
    )
    .where(eq(userPreferences.userId, userId))
    .orderBy(asc(userProviders.createdAt), asc(userProviders.id));
  const prefs = rows[0];
  const providers = rows.flatMap((row) => (row.provider ? [row.provider] : []));
  const defaultId = prefs?.defaults?.geo;
  return {
    enabled: prefs?.enabled === true,
    precision: (prefs?.precision ?? 'exact') as LocationPrecision,
    provider: providers.find((row) => row.id === defaultId) ?? providers[0],
  };
}

export async function reverseGeocode(
  db: AsyncHandle,
  userId: string,
  request: ReverseRequest
): Promise<ReverseResult> {
  const { enabled, precision, provider } = await loadGeocoder(db, userId);
  if (!provider) return { candidates: [], attribution: null, configured: false };
  if (!enabled) return { candidates: [], attribution: null, configured: true };
  let geocoder: Awaited<ReturnType<typeof getGeoProvider>>;
  let candidates: GeoCandidate[];
  let settingUp = true;
  try {
    geocoder = await getGeoProvider(provider);
    settingUp = false;
    candidates = await geocoder.provider.reverse({
      latE6: sentCoordinate(request.latE6, precision),
      lngE6: sentCoordinate(request.lngE6, precision),
      lang: request.lang,
      limit: CANDIDATE_LIMIT,
    });
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (settingUp) {
      logger.warn('Place finder setup failed', {
        providerType: provider.providerType,
        errorClass: error instanceof Error ? error.constructor.name : typeof error,
      });
    }
    throw new AppError("Couldn't reach the place finder. Try again later.", 502, true);
  }
  return {
    candidates: ranked(candidates, request.prefer),
    attribution: geocoder.attribution,
    configured: true,
  };
}
