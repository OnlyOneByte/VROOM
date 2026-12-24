import { createHash, createHmac, randomBytes } from 'node:crypto';
import { repos } from '../../app-context';
import { CONFIG } from '../../config';
import type { NewCommunityStat } from '../../db/schema';
import { isElectricFuelType } from '../../db/types';
import { DistanceUnit, type UnitPreferences, VolumeUnit } from '../../types';
import {
  computeEfficiencyPoint,
  sameEnergyPairs,
  sortByVehicleThenDate,
} from '../../utils/analytics-charts';
import { markJobRun, markJobStarted, markJobStopped } from '../../utils/job-status';
import { logger } from '../../utils/logger';
import { minorUnitScale } from '../../utils/money';
import { canonicalScale, convertDistance, convertVolume } from '../../utils/unit-conversions';
import { communityStatsJobEnabled } from '../admin/server-features';
import FUEL_ECONOMY from './fuel-economy-ratings.json';
import { COMMUNITY_SCHEMA_VERSION, type CommunityStatsRepository } from './repository';
import USD_RATE_TABLE from './usd-rates.json';

export { COMMUNITY_SCHEMA_VERSION };

export type CommunityMetric = 'efficiency' | 'running_cost' | 'maintenance' | 'insurance';
export type CommunityUnit = 'km_per_l' | 'km_per_kwh' | 'cents_per_km' | 'cents_per_year';

const NOISE_RELEASE_VERSION = 1;
export const COMMUNITY_WINDOW_MS = 365 * 24 * 60 * 60 * 1000;
export const LOCAL_SCOPE = 'local';
const MIN_EFFICIENCY_INTERVALS = 3;
const MIN_RUNNING_COST_KM = 500;
const RECENT_ACTIVITY_MS = 90 * 24 * 60 * 60 * 1000;
const PUBLISHED_N_STEP = 5;
export const EPSILON_COUNT = 0.5;
export const EPSILON_SUM = 0.5;
const AGE_BANDS: [maxAge: number, band: string][] = [
  [2, '0-2'],
  [5, '3-5'],
  [9, '6-9'],
  [14, '10-14'],
];
const OLDEST_AGE_BAND = '15+';
export const AGE_BAND_LABELS: readonly string[] = [
  ...AGE_BANDS.map(([, band]) => band),
  OLDEST_AGE_BAND,
];

export interface Band {
  lo: number;
  hi: number;
  step: number;
}

export const PLAUSIBLE_BANDS: Record<'km_per_l' | 'km_per_kwh', Band> = {
  km_per_l: { lo: 2, hi: 60, step: 0.1 },
  km_per_kwh: { lo: 1.5, hi: 13, step: 0.1 },
};

type MoneyMetric = Exclude<CommunityMetric, 'efficiency'>;

export const MONEY_BANDS_USD_CENTS: Record<MoneyMetric, Band> = {
  running_cost: { lo: 1, hi: 30, step: 0.1 },
  maintenance: { lo: 0, hi: 240_000, step: 1000 },
  insurance: { lo: 30_000, hi: 600_000, step: 1000 },
};

const USD_RATES: Record<string, number> = USD_RATE_TABLE;
export const RATED_MARGIN = 0.2;
const RATINGS: Record<string, number[]> = FUEL_ECONOMY.ratings;

export interface CommunityExpense {
  date: Date;
  category: string;
  expenseAmount: number;
  mileage: number | null;
  volume: number | null;
  fuelType: string | null;
  missedFillup: boolean;
  sourceType: string | null;
}

export interface CommunityVehicle {
  ownerId: string;
  vehicleId: string;
  catalogModelId: string | null;
  modelYear: number;
  vehicleType: string;
  vehicleKind: string;
  unitPreferences: UnitPreferences;
  currency: string;
  region: string | null;
  firstRecordAt: Date | null;
  lastRecordAt: Date | null;
  expenses: CommunityExpense[];
  odometerReadings: number[];
  insurancePremiums: InsurancePremium[];
}

export interface InsurancePremium {
  amount: number;
  termStart: Date;
  termEnd: Date;
}

export interface VehicleSample {
  metric: CommunityMetric;
  bucketKey: string;
  unit: CommunityUnit;
  value: number;
  fields: Pick<
    NewCommunityStat,
    'catalogModelId' | 'modelYear' | 'vehicleType' | 'ageBand' | 'region' | 'currency'
  >;
}

export type NoiseSource = (label: string) => number;

export interface AggregateOptions {
  now: Date;
  minGroup: number;
  noiseKey?: string;
  uniform?: NoiseSource;
}

export interface AggregateResult {
  rows: NewCommunityStat[];
  members: { bucketKey: string; ownerIds: string[] }[];
  published: number;
  suppressed: number;
}

export function ageBand(modelYear: number, now: Date): string {
  const age = Math.max(0, now.getUTCFullYear() - modelYear);
  return AGE_BANDS.find(([maxAge]) => age <= maxAge)?.[1] ?? OLDEST_AGE_BAND;
}

function efficiency(vehicle: CommunityVehicle): { unit: CommunityUnit; value: number } | null {
  const electricVehicle = vehicle.vehicleType === 'electric';
  const units = vehicle.unitPreferences;
  const scale = canonicalScale(units);
  const fuelRows = sortByVehicleThenDate(
    vehicle.expenses
      .filter((expense) => expense.category === 'fuel')
      .map((expense) => ({ ...expense, vehicleId: vehicle.vehicleId }))
  );
  let km = 0;
  let energy = 0;
  let intervals = 0;
  for (const [current, previous] of sameEnergyPairs(fuelRows)) {
    const electric = isElectricFuelType(current.fuelType);
    if (electric !== electricVehicle) continue;
    if (!computeEfficiencyPoint(current, previous, scale)) continue;
    const volume = current.volume ?? 0;
    km += convertDistance(
      (current.mileage ?? 0) - (previous.mileage ?? 0),
      units.distanceUnit,
      DistanceUnit.KILOMETERS
    );
    energy += electric ? volume : convertVolume(volume, units.volumeUnit, VolumeUnit.LITERS);
    intervals++;
  }
  if (intervals < MIN_EFFICIENCY_INTERVALS || energy <= 0) return null;
  return { unit: electricVehicle ? 'km_per_kwh' : 'km_per_l', value: km / energy };
}

function readings(vehicle: CommunityVehicle): number[] {
  return [
    ...vehicle.expenses.flatMap((expense) => (expense.mileage ? [expense.mileage] : [])),
    ...vehicle.odometerReadings,
  ];
}

function distanceKm(vehicle: CommunityVehicle): number {
  const all = readings(vehicle);
  if (all.length < 2) return 0;
  return convertDistance(
    Math.max(...all) - Math.min(...all),
    vehicle.unitPreferences.distanceUnit,
    DistanceUnit.KILOMETERS
  );
}

function sumCents(vehicle: CommunityVehicle, include: (expense: CommunityExpense) => boolean) {
  return vehicle.expenses.filter(include).reduce((sum, expense) => sum + expense.expenseAmount, 0);
}

const isInsurance = (expense: CommunityExpense) => expense.sourceType === 'insurance_term';

export function premiumInWindow(premiums: InsurancePremium[], now: Date): number {
  const windowStart = now.getTime() - COMMUNITY_WINDOW_MS;
  return premiums.reduce((sum, { amount, termStart, termEnd }) => {
    const termMs = termEnd.getTime() - termStart.getTime();
    if (termMs <= 0) return sum;
    const overlapMs =
      Math.min(termEnd.getTime(), now.getTime()) - Math.max(termStart.getTime(), windowStart);
    return overlapMs > 0 ? sum + amount * (overlapMs / termMs) : sum;
  }, 0);
}
const isMaintenance = (expense: CommunityExpense) =>
  expense.category === 'maintenance' && !isInsurance(expense);
const isRunningCost = (expense: CommunityExpense) =>
  (expense.category === 'fuel' || expense.category === 'maintenance') && !isInsurance(expense);

function costBeforeWindowDistance(vehicle: CommunityVehicle): number {
  const all = readings(vehicle);
  if (all.length === 0) return 0;
  const lowest = Math.min(...all);
  return sumCents(
    vehicle,
    (expense) =>
      expense.category === 'fuel' &&
      !isInsurance(expense) &&
      expense.mileage !== null &&
      expense.mileage > 0 &&
      expense.mileage <= lowest
  );
}

export function vehicleSamples(vehicle: CommunityVehicle, now: Date): VehicleSample[] {
  const samples: VehicleSample[] = [];
  const { vehicleType, vehicleKind, currency, region, modelYear, catalogModelId } = vehicle;
  const band = ageBand(modelYear, now);
  const ownedWholeWindow =
    vehicle.firstRecordAt !== null &&
    vehicle.lastRecordAt !== null &&
    vehicle.firstRecordAt.getTime() <= now.getTime() - COMMUNITY_WINDOW_MS &&
    vehicle.lastRecordAt.getTime() >= now.getTime() - RECENT_ACTIVITY_MS;

  const fuel = catalogModelId ? efficiency(vehicle) : null;
  if (fuel && catalogModelId) {
    samples.push({
      metric: 'efficiency',
      bucketKey: `efficiency|${catalogModelId}|${modelYear}|${vehicleType}`,
      unit: fuel.unit,
      value: fuel.value,
      fields: { catalogModelId, modelYear, vehicleType },
    });
  }

  const km = distanceKm(vehicle);
  if (km >= MIN_RUNNING_COST_KM) {
    samples.push({
      metric: 'running_cost',
      bucketKey: `running_cost|${vehicleType}|${vehicleKind}|${currency}|${region ?? '-'}`,
      unit: 'cents_per_km',
      value: (sumCents(vehicle, isRunningCost) - costBeforeWindowDistance(vehicle)) / km,
      fields: { vehicleType, currency, region },
    });
  }

  if (ownedWholeWindow) {
    samples.push({
      metric: 'maintenance',
      bucketKey: `maintenance|${band}|${vehicleType}|${vehicleKind}|${currency}`,
      unit: 'cents_per_year',
      value: sumCents(vehicle, isMaintenance),
      fields: { ageBand: band, vehicleType, currency },
    });
  }

  if (ownedWholeWindow && region && vehicle.insurancePremiums.length > 0) {
    samples.push({
      metric: 'insurance',
      bucketKey: `insurance|${currency}|${region}|${band}`,
      unit: 'cents_per_year',
      value: premiumInWindow(vehicle.insurancePremiums, now),
      fields: { ageBand: band, region, currency },
    });
  }

  return samples;
}

type BandFields = Partial<
  Pick<VehicleSample['fields'], 'catalogModelId' | 'modelYear' | 'vehicleType' | 'currency'>
>;

function efficiencyBand(unit: CommunityUnit): Band {
  return unit === 'km_per_kwh' ? PLAUSIBLE_BANDS.km_per_kwh : PLAUSIBLE_BANDS.km_per_l;
}

export function ratedEfficiencyBand(fields: BandFields, unit: CommunityUnit): Band | null {
  const [min, max] =
    RATINGS[`${fields.catalogModelId}|${fields.modelYear}|${fields.vehicleType}`] ?? [];
  if (min === undefined || max === undefined) return null;
  const plausible = efficiencyBand(unit);
  return {
    lo: Math.max(plausible.lo, Math.round(min * (1 - RATED_MARGIN) * 10) / 10),
    hi: Math.min(plausible.hi, Math.round(max * (1 + RATED_MARGIN) * 10) / 10),
    step: plausible.step,
  };
}

export function moneyBand(metric: MoneyMetric, currency: string | null | undefined): Band | null {
  const rate = currency ? USD_RATES[currency] : undefined;
  if (!currency || rate === undefined) return null;
  const factor = (rate * minorUnitScale(currency)) / 100;
  const base = MONEY_BANDS_USD_CENTS[metric];
  return {
    lo: base.lo * factor,
    hi: base.hi * factor,
    step: 10 ** Math.round(Math.log10(base.step * factor)),
  };
}

export function bandFor(
  metric: CommunityMetric,
  unit: CommunityUnit,
  fields: BandFields = {}
): Band | null {
  if (metric !== 'efficiency') return moneyBand(metric, fields.currency);
  return ratedEfficiencyBand(fields, unit) ?? efficiencyBand(unit);
}

export function median(values: number[]): number {
  return quantile(
    [...values].sort((a, b) => a - b),
    0.5
  );
}

function quantile(sorted: number[], q: number): number {
  const position = (sorted.length - 1) * q;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const low = sorted[lower] ?? 0;
  const high = sorted[upper] ?? low;
  return low + (high - low) * (position - lower);
}

export function keyedUniform(noiseKey: string): NoiseSource {
  return (label) => {
    const digest = createHmac('sha256', noiseKey).update(label).digest();
    const high = digest.readUInt32BE(0) >>> 6;
    const low = digest.readUInt32BE(4) >>> 6;
    return (high * 2 ** 26 + low + 0.5) / 2 ** 52;
  };
}

function laplace(scale: number, u: number): number {
  const centred = u - 0.5;
  return -scale * Math.sign(centred) * Math.log(1 - 2 * Math.abs(centred));
}

function roundToStep(value: number, step: number): number {
  return Math.round(Math.round(value / step) * step * 1000) / 1000;
}

export function noiseScaleFor(band: { lo: number; hi: number }, nPublished: number): number {
  return (band.hi - band.lo) / (nPublished * EPSILON_SUM);
}

export function publishedCount(n: number): number {
  return Math.max(0, Math.floor(n / PUBLISHED_N_STEP) * PUBLISHED_N_STEP);
}

function dataDigest(values: number[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

interface Bucket {
  sample: VehicleSample;
  byOwner: Map<string, number[]>;
}

function collectBuckets(vehicles: CommunityVehicle[], now: Date): Bucket[] {
  const buckets = new Map<string, Bucket>();
  for (const vehicle of vehicles) {
    for (const sample of vehicleSamples(vehicle, now)) {
      const band = bandFor(sample.metric, sample.unit, sample.fields);
      if (!band) continue;
      const outside = sample.value < band.lo || sample.value > band.hi;
      if (outside && sample.metric === 'efficiency') continue;
      const bucket = buckets.get(sample.bucketKey) ?? { sample, byOwner: new Map() };
      const ownerValues = bucket.byOwner.get(vehicle.ownerId) ?? [];
      ownerValues.push(sample.value);
      bucket.byOwner.set(vehicle.ownerId, ownerValues);
      buckets.set(sample.bucketKey, bucket);
    }
  }
  return [...buckets.values()];
}

function publishBucket(
  { sample, byOwner }: Bucket,
  options: AggregateOptions,
  uniform: NoiseSource
): NewCommunityStat | null {
  const band = bandFor(sample.metric, sample.unit, sample.fields);
  if (!band) return null;
  const ownerValues = [...byOwner.values()]
    .map((values) => Math.min(Math.max(roundToStep(median(values), band.step), band.lo), band.hi))
    .sort((a, b) => a - b);
  const release = `${NOISE_RELEASE_VERSION}|${band.lo}|${band.hi}|${EPSILON_COUNT}|${EPSILON_SUM}`;
  const draw = (label: string) =>
    uniform(`${sample.bucketKey}|${release}|${dataDigest(ownerValues)}|${label}`);
  const noisyCount = byOwner.size + laplace(1 / EPSILON_COUNT, draw('count'));
  if (noisyCount < options.minGroup) return null;
  const noisySum =
    ownerValues.reduce((sum, value) => sum + (value - band.lo), 0) +
    laplace((band.hi - band.lo) / EPSILON_SUM, draw('sum'));
  const mean = Math.min(Math.max(band.lo + noisySum / noisyCount, band.lo), band.hi);
  const { fields } = sample;
  return {
    scope: LOCAL_SCOPE,
    metric: sample.metric,
    bucketKey: sample.bucketKey,
    catalogModelId: fields.catalogModelId ?? null,
    modelYear: fields.modelYear ?? null,
    vehicleType: fields.vehicleType ?? null,
    ageBand: fields.ageBand ?? null,
    region: fields.region ?? null,
    currency: fields.currency ?? null,
    unit: sample.unit,
    nPublished: publishedCount(noisyCount),
    mean: roundToStep(mean, band.step),
    computedAt: options.now,
    schemaVersion: COMMUNITY_SCHEMA_VERSION,
  };
}

export function aggregate(
  vehicles: CommunityVehicle[],
  options: AggregateOptions
): AggregateResult {
  const uniform =
    options.uniform ?? keyedUniform(options.noiseKey ?? randomBytes(32).toString('hex'));
  const rows: NewCommunityStat[] = [];
  const members: AggregateResult['members'] = [];
  const buckets = collectBuckets(vehicles, options.now);
  for (const bucket of buckets) {
    const row = publishBucket(bucket, options, uniform);
    if (!row) continue;
    rows.push(row);
    members.push({ bucketKey: row.bucketKey, ownerIds: [...bucket.byOwner.keys()] });
  }
  return { rows, members, published: rows.length, suppressed: buckets.length - rows.length };
}

export function memberTagger(noiseKey: string): (ownerId: string) => string {
  return (ownerId) => createHmac('sha256', noiseKey).update(`member|${ownerId}`).digest('hex');
}

export function releaseDue(lastRelease: Date | null, now: Date): boolean {
  return (
    lastRelease === null ||
    now.getTime() - lastRelease.getTime() >= CONFIG.communityStats.releasePeriodMs
  );
}

export async function refreshCommunityStats(
  repository: CommunityStatsRepository = repos().communityStats,
  now: Date = new Date(),
  uniform?: NoiseSource
): Promise<AggregateResult | null> {
  const started = performance.now();
  const noiseKey = await repository.noiseKey(LOCAL_SCOPE);
  const tagOf = memberTagger(noiseKey);
  const due =
    releaseDue(await repository.lastRefreshedAt(LOCAL_SCOPE), now) ||
    (await repository.releaseOutdated(LOCAL_SCOPE));
  if (!due) {
    const withdrawn = await repository.withdrawLeavers(LOCAL_SCOPE, tagOf);
    logger.info(`community stats kept until the next release: ${withdrawn} buckets withdrawn`);
    return null;
  }
  const input = await repository.loadOptedIn(new Date(now.getTime() - COMMUNITY_WINDOW_MS), now);
  const result = aggregate(input.vehicles, {
    now,
    minGroup: CONFIG.communityStats.minGroup,
    noiseKey,
    uniform,
  });
  const members = result.members.flatMap(({ bucketKey, ownerIds }) =>
    ownerIds.map((ownerId) => ({ bucketKey, memberTag: tagOf(ownerId) }))
  );
  await repository.replaceScope(LOCAL_SCOPE, result.rows, members, now);
  const ms = Math.round(performance.now() - started);
  logger.info(
    `community stats refreshed: ${result.published} buckets published, ${result.suppressed} below the threshold, ${input.optedInOwners} opted-in owners, ${ms} ms`
  );
  if (ms > CONFIG.communityStats.slowRunWarnMs) {
    logger.warn(`community stats refresh took ${ms} ms`);
  }
  return result;
}

let timer: ReturnType<typeof setTimeout> | null = null;

export function refreshFailureSummary(error: unknown): string {
  const root = error instanceof Error && error.cause instanceof Error ? error.cause : error;
  if (!(root instanceof Error)) return 'unknown error';
  return root === error ? root.name : `${root.name}: ${root.message}`;
}

export async function refreshSafely(
  repository: CommunityStatsRepository = repos().communityStats
): Promise<void> {
  try {
    await refreshCommunityStats(repository);
    markJobRun('community_stats', true);
  } catch (error) {
    markJobRun('community_stats', false);
    logger.error('community stats refresh failed', { error: refreshFailureSummary(error) });
  }
}

let generation = 0;
let started = false;
let inFlight: Promise<void> | null = null;

function refreshOnce(): Promise<void> {
  inFlight ??= refreshSafely().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

function scheduleNext(delayMs: number, run: number): void {
  if (run !== generation) return;
  timer = setTimeout(() => {
    timer = null;
    void refreshOnce().finally(() => {
      scheduleNext(
        CONFIG.communityStats.refreshIntervalMs +
          Math.floor(Math.random() * CONFIG.communityStats.maxJitterMs),
        run
      );
    });
  }, delayMs);
}

export function communityStatsJobScheduled(): boolean {
  return timer !== null;
}

export function firstRunDelayMs(newest: Date | null, now: Date): number {
  if (!newest) return 0;
  return Math.max(0, newest.getTime() + CONFIG.communityStats.refreshIntervalMs - now.getTime());
}

export async function startCommunityStatsJob(): Promise<void> {
  if (!communityStatsJobEnabled() || started) return;
  started = true;
  const run = ++generation;
  markJobStarted('community_stats');
  try {
    const newest = await repos().communityStats.lastRefreshedAt(LOCAL_SCOPE);
    scheduleNext(firstRunDelayMs(newest, new Date()), run);
  } catch (error) {
    if (run === generation) started = false;
    markJobRun('community_stats', false);
    throw error;
  }
}

export function stopCommunityStatsJob(): void {
  generation++;
  started = false;
  if (timer) clearTimeout(timer);
  timer = null;
  markJobStopped('community_stats');
}
