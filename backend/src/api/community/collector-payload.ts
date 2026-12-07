import type { CommunityStat } from '../../db/schema';
import { ValidationError } from '../../errors';
import { assertSafeOutboundUrl, type PrivateEndpointPolicy } from '../../utils/outbound-url';
import { COMMUNITY_SCHEMA_VERSION, type CommunityUnit } from './aggregator';
import { COLLECTOR_PROTOCOL_VERSION, type UserBand, userBand } from './collector-protocol';

export const MAX_UPLOAD_BUCKETS = 4000;
export const MAX_STATS_BUCKETS = 20_000;
const MIN_UPLOAD_N = 10;

const UNITS: readonly CommunityUnit[] = [
  'km_per_l',
  'km_per_kwh',
  'cents_per_km',
  'cents_per_year',
];
const VEHICLE_TYPES = new Set(['gas', 'electric', 'hybrid']);
const VEHICLE_KINDS = new Set(['car', 'motorcycle', 'van', 'truck', 'rv', 'other']);
const AGE_BANDS = new Set(['0-2', '3-5', '6-9', '10-14', '15+']);
const MODEL_RE = /^[a-z0-9]+(?:-[a-z0-9]+){0,7}$/;
const CURRENCY_RE = /^[A-Z]{3}$/;
const REGION_RE = /^[A-Z]{2}(?:-[A-Z0-9]{1,3})?$/;
const SOFTWARE_RE = /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[0-9A-Za-z.]{1,16})?$/;

export const COLLECTOR_URL_LABEL = 'Community collector address';

export function collectorOrigin(raw: string, policy: PrivateEndpointPolicy): string {
  const url = assertSafeOutboundUrl(raw.trim(), COLLECTOR_URL_LABEL, policy);
  if (url.protocol !== 'https:') {
    throw new ValidationError(`${COLLECTOR_URL_LABEL} must use https`);
  }
  if ((url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    throw new ValidationError(
      `${COLLECTOR_URL_LABEL} must be the collector's address alone, such as https://stats.example.org`
    );
  }
  return url.origin;
}

type Part = (value: string) => boolean;

const model: Part = (value) => value.length <= 64 && MODEL_RE.test(value);
const year: Part = (value) => /^(19|20)\d{2}$/.test(value);
const type: Part = (value) => VEHICLE_TYPES.has(value);
const kind: Part = (value) => VEHICLE_KINDS.has(value);
const currency: Part = (value) => CURRENCY_RE.test(value);
const region: Part = (value) => REGION_RE.test(value);
const optionalRegion: Part = (value) => value === '-' || region(value);
const age: Part = (value) => AGE_BANDS.has(value);

const METRIC_KEYS: Record<string, { parts: Part[]; units: CommunityUnit[] }> = {
  efficiency: { parts: [model, year, type], units: ['km_per_l', 'km_per_kwh'] },
  running_cost: { parts: [type, kind, currency, optionalRegion], units: ['cents_per_km'] },
  maintenance: { parts: [age, type, kind, currency], units: ['cents_per_year'] },
  insurance: { parts: [currency, region, age], units: ['cents_per_year'] },
};

export function sharableBucketKey(key: string, unit: string): boolean {
  if (key.length > 160 || !(UNITS as readonly string[]).includes(unit)) return false;
  const [metric = '', ...rest] = key.split('|');
  const spec = METRIC_KEYS[metric];
  if (!spec?.units.includes(unit as CommunityUnit) || rest.length !== spec.parts.length) {
    return false;
  }
  if (metric === 'efficiency' && (rest[2] === 'electric') !== (unit === 'km_per_kwh')) {
    return false;
  }
  return spec.parts.every((check, index) => check(rest[index] ?? ''));
}

export interface UploadBucket {
  k: string;
  u: CommunityUnit;
  n: number;
  m: number;
}

export interface CollectorSubmission {
  v: number;
  schemaVersion: number;
  software: string;
  users: UserBand;
  buckets: UploadBucket[];
}

type PublishedRow = Pick<CommunityStat, 'bucketKey' | 'unit' | 'nPublished' | 'mean'> &
  Partial<Pick<CommunityStat, 'schemaVersion'>>;

function uploadable(row: PublishedRow): boolean {
  if (row.schemaVersion !== undefined && row.schemaVersion !== COMMUNITY_SCHEMA_VERSION) {
    return false;
  }
  return (
    sharableBucketKey(row.bucketKey, row.unit) &&
    row.nPublished >= MIN_UPLOAD_N &&
    row.nPublished % 5 === 0 &&
    Number.isFinite(row.mean) &&
    row.mean >= 0
  );
}

export function buildSubmission(
  rows: readonly PublishedRow[],
  optedInOwners: number,
  software: string
): CollectorSubmission | null {
  if (!SOFTWARE_RE.test(software)) return null;
  const seen = new Set<string>();
  const buckets: UploadBucket[] = [];
  for (const row of rows) {
    if (seen.has(row.bucketKey) || !uploadable(row)) continue;
    seen.add(row.bucketKey);
    buckets.push({
      k: row.bucketKey,
      u: row.unit as CommunityUnit,
      n: row.nPublished,
      m: row.mean,
    });
    if (buckets.length === MAX_UPLOAD_BUCKETS) break;
  }
  if (buckets.length === 0) return null;
  return {
    v: COLLECTOR_PROTOCOL_VERSION,
    schemaVersion: COMMUNITY_SCHEMA_VERSION,
    software,
    users: userBand(optedInOwners),
    buckets,
  };
}

export interface GlobalBucket {
  unit: CommunityUnit;
  mean: number;
  n: number;
  instances: number;
}

export interface GlobalStats {
  generatedAt: string;
  buckets: Map<string, GlobalBucket>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const positiveInteger = (value: unknown, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= max;

function parseGlobalBucket(raw: unknown): [string, GlobalBucket] | null {
  if (!isRecord(raw)) return null;
  const { k, u, m, n, i } = raw;
  if (typeof k !== 'string' || typeof u !== 'string' || !sharableBucketKey(k, u)) return null;
  if (typeof m !== 'number' || !Number.isFinite(m) || m < 0) return null;
  if (!positiveInteger(n, 100_000_000) || !positiveInteger(i, 1_000_000)) return null;
  return [k, { unit: u as CommunityUnit, mean: m, n, instances: i }];
}

export function parseStatsFile(text: string): GlobalStats | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  const { v, schemaVersion, generatedAt, buckets } = raw;
  if (v !== COLLECTOR_PROTOCOL_VERSION || schemaVersion !== COMMUNITY_SCHEMA_VERSION) return null;
  if (typeof generatedAt !== 'string' || Number.isNaN(Date.parse(generatedAt))) return null;
  if (!Array.isArray(buckets) || buckets.length > MAX_STATS_BUCKETS) return null;
  const parsed = new Map<string, GlobalBucket>();
  for (const item of buckets) {
    const entry = parseGlobalBucket(item);
    if (!entry) return null;
    parsed.set(entry[0], entry[1]);
  }
  return { generatedAt: new Date(generatedAt).toISOString(), buckets: parsed };
}
