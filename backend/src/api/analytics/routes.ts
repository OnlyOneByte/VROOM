import { type Context, Hono } from 'hono';
import { z } from 'zod';
import { repos } from '../../app-context';
import { CONFIG } from '../../config';
import { EXPENSE_CATEGORIES } from '../../db/types';
import { requireAuth } from '../../middleware';
import { preferencesAtCheck } from '../../middleware/auth';
import {
  authorize,
  deferrable,
  ownAccountWithCars,
  queryVehicleOrOwnAccount,
  type ResourceOf,
  vehicleOrOwnAccount,
} from '../../permissions/authorize';
import { carAtCheck, memberCarsAtCheck } from '../../permissions/grants';
import { DEFAULT_LOCALE, isValidLocale } from '../../utils/money';
import { isValidTimeZone } from '../../utils/time-zone';
import { zValidator } from '../../utils/validation';
import {
  type ReadableVehicle,
  readableVehiclesFor,
  seesFinancials,
  vehicleAccess,
} from '../../utils/vehicle-access';
import { currencyAtCheck, moneyScaleAtCheck } from '../settings/money-scale';
import { DEFAULT_CURRENCY } from '../settings/repository';
import { QUERY_ANNOTATIONS } from './annotations';
import {
  analyticsQueryToApi,
  analyticsSummaryToApi,
  bucketItemsToApi,
  crossVehicleToApi,
  financingToApi,
  fuelAdvancedToApi,
  fuelStatsToApi,
  insuranceToApi,
  quickStatsToApi,
  vehicleExpensesToApi,
  vehicleTcoToApi,
} from './api-transform';
import {
  isValidQueryCombination,
  QUERY_COMPARES,
  QUERY_ENERGIES,
  QUERY_GROUP_BYS,
  QUERY_INCLUDES,
  QUERY_INTERVALS,
  QUERY_METRICS,
} from './query-repository';
import type { AnalyticsPreload } from './repository';
import { knownVehicleNames } from './vehicle-scope';

const routes = new Hono();

const timeZone = z.string().max(64).refine(isValidTimeZone, 'Unknown time zone').optional();
const locale = z.string().max(35).refine(isValidLocale, 'Unknown locale').optional();
const vehicleIds = z
  .string()
  .max(4000)
  .transform((value) =>
    value
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
  )
  .pipe(z.array(z.string().min(1).max(64)).max(50))
  .optional();
const includeArchived = z
  .enum(['1'])
  .optional()
  .transform((value) => value === '1');
const timeZoneQuerySchema = z.object({ timeZone, vehicleIds, includeArchived });

const MIN_YEAR = CONFIG.validation.vehicle.minYear;

function latestAllowedYear(): number {
  return new Date().getUTCFullYear() + 1;
}

function endOfLatestAllowedYearSeconds(): number {
  return Date.UTC(latestAllowedYear() + 1, 0, 1) / 1000;
}

const SMALLEST_LIKELY_MILLISECONDS = 100_000_000_000;

const epochSeconds = z.coerce
  .number()
  .int()
  .positive()
  .refine(
    (seconds) => seconds < SMALLEST_LIKELY_MILLISECONDS,
    'Dates are epoch seconds, not milliseconds'
  )
  .refine(
    (seconds) =>
      seconds >= SMALLEST_LIKELY_MILLISECONDS || seconds <= endOfLatestAllowedYearSeconds(),
    'Dates can be at most the end of next year'
  );

const fuelEfficiencyQuerySchema = z.object({
  vehicleId: z.string().optional(),
  since: epochSeconds.optional(),
});

const year = z.coerce
  .number()
  .int()
  .min(MIN_YEAR, `Year must be ${MIN_YEAR} or later`)
  .refine((y) => y <= latestAllowedYear(), 'Year is too far in the future')
  .optional();

function startBeforeEnd(range: { startDate: number; endDate: number }): boolean {
  return range.startDate < range.endDate;
}

const RANGE_ORDER_ERROR = { message: 'startDate must be before endDate', path: ['endDate'] };

const vehicleIdQuerySchema = z.object({
  vehicleId: z.string(),
  timeZone,
});

const dateRangeFields = {
  startDate: epochSeconds,
  endDate: epochSeconds,
  timeZone,
};

const dateRangeQuerySchema = z
  .object({ ...dateRangeFields, vehicleIds, includeArchived })
  .refine(startBeforeEnd, RANGE_ORDER_ERROR);

const yearToDateFields = { ...dateRangeFields, ytdStart: epochSeconds.optional() };

const yearToDateQuerySchema = z.object(yearToDateFields).refine(startBeforeEnd, RANGE_ORDER_ERROR);

const summaryQuerySchema = z
  .object({ ...yearToDateFields, vehicleIds, includeArchived })
  .refine(startBeforeEnd, RANGE_ORDER_ERROR);

const dateRangeVehicleQuerySchema = z
  .object({ ...dateRangeFields, vehicleId: z.string().optional(), vehicleIds })
  .refine(startBeforeEnd, RANGE_ORDER_ERROR);

const dateRangeRequiredVehicleQuerySchema = z
  .object({ ...dateRangeFields, vehicleId: z.string() })
  .refine(startBeforeEnd, RANGE_ORDER_ERROR);

const yearVehicleQuerySchema = z.object({
  year,
  vehicleId: z.string(),
  timeZone,
});

const csv = z
  .string()
  .max(4000)
  .transform((value) =>
    value
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean)
  );

const jsonList = z
  .string()
  .max(8000)
  .transform((value, ctx) => {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      ctx.addIssue({ code: 'custom', message: 'keys must be a JSON array of strings' });
      return z.NEVER;
    }
  })
  .pipe(z.array(z.string().max(200)).max(200));

const insightsQuerySchema = z
  .object({
    start: epochSeconds,
    end: epochSeconds,
    vehicleIds: csv.pipe(z.array(z.string().min(1).max(64)).min(1).max(50)).optional(),
    timeZone,
    locale,
  })
  .refine((q) => q.start < q.end, { message: 'start must be before end', path: ['end'] });

const analyticsQuerySchema = z
  .object({
    metric: z.enum(QUERY_METRICS),
    interval: z.enum(QUERY_INTERVALS).default('month'),
    groupBy: z.enum(QUERY_GROUP_BYS).default('none'),
    vehicleIds: csv.pipe(z.array(z.string().min(1).max(64)).min(1).max(50)).optional(),
    categories: csv.pipe(z.array(z.enum(EXPENSE_CATEGORIES)).min(1)).optional(),
    start: epochSeconds.optional(),
    end: epochSeconds.optional(),
    include: z.enum(QUERY_INCLUDES).default('running'),
    compare: z.enum(QUERY_COMPARES).default('none'),
    energy: z.enum(QUERY_ENERGIES).default('fuel'),
    timeZone,
    annotations: csv.pipe(z.array(z.enum(QUERY_ANNOTATIONS)).min(1)).optional(),
    includeArchived,
  })
  .refine((q) => q.start == null || q.end == null || q.start < q.end, {
    message: 'start must be before end',
    path: ['end'],
  })
  .refine((q) => isValidQueryCombination(q.metric, q.groupBy), {
    message: 'This metric cannot be grouped that way',
    path: ['groupBy'],
  });

const bucketItemsSchema = z
  .object({
    start: epochSeconds,
    end: epochSeconds,
    vehicleIds,
    categories: csv.pipe(z.array(z.enum(EXPENSE_CATEGORIES)).min(1)).optional(),
    include: z.enum(QUERY_INCLUDES).default('running'),
    metric: z.enum(QUERY_METRICS).default('cost'),
    energy: z.enum(QUERY_ENERGIES).default('fuel'),
    groupBy: z.enum(QUERY_GROUP_BYS).default('none'),
    keys: jsonList.optional(),
    includeArchived,
  })
  .refine((q) => q.start < q.end, { message: 'start must be before end', path: ['end'] })
  .refine((q) => isValidQueryCombination(q.metric, q.groupBy), {
    message: 'metric cannot be grouped this way',
    path: ['groupBy'],
  });

const fromVehicleQuery = queryVehicleOrOwnAccount();

const fromVehicleQueryOrMine: ResourceOf = deferrable(
  (c) => vehicleOrOwnAccount(c.req.query('vehicleId'), c),
  () => 'mine'
);

function ownerPreload(c: Context, ownerId: string): AnalyticsPreload {
  if (ownerId !== c.get('user').id) return {};
  const preferences = preferencesAtCheck(c);
  const loaded = memberCarsAtCheck(c);
  const owned = loaded
    ?.flatMap((id) => carAtCheck(c, id) ?? [])
    .filter((car) => car.vehicle.userId === ownerId);
  return {
    ...(preferences !== undefined && { preferences }),
    ...(owned && { vehicles: new Map(owned.map((car) => [car.vehicle.id, car.vehicle])) }),
  };
}

interface QueryCoverage {
  vehicleIds: string[];
  otherCurrency: Array<{ vehicleId: string; currency: string }>;
  unavailable: number;
}

function withFinancials(scope: ReadableVehicle[], coverage: QueryCoverage): QueryCoverage {
  const shown = new Set(scope.filter((v) => !v.hideFinancials).map((v) => v.vehicleId));
  return { ...coverage, vehicleIds: coverage.vehicleIds.filter((id) => shown.has(id)) };
}

async function currenciesFor(
  c: Context,
  readable: readonly ReadableVehicle[]
): Promise<(userId: string) => string> {
  const userId = c.get('user').id;
  const known = new Map<string, string | null>([[userId, currencyAtCheck(c, userId)]]);
  for (const v of readable) {
    if (!known.get(v.ownerId)) known.set(v.ownerId, currencyAtCheck(c, v.ownerId, v.vehicleId));
  }
  if ([...known.values()].some((currency) => currency === null)) {
    return repos().preferences.currencies(known.keys());
  }
  return (id) => known.get(id) ?? DEFAULT_CURRENCY;
}

function preloadOf(c: Context, scope: readonly ReadableVehicle[]): AnalyticsPreload {
  const preferences = preferencesAtCheck(c);
  const cars = scope.map((v) => carAtCheck(c, v.vehicleId)?.vehicle);
  const vehicles = cars.every((car) => car !== undefined)
    ? new Map(cars.map((car) => [car.id, car]))
    : undefined;
  return { ...(preferences !== undefined && { preferences }), ...(vehicles && { vehicles }) };
}

async function queryScope(
  c: Context,
  vehicleIds: string[] | undefined,
  includeArchived: boolean
): Promise<{ scope: ReadableVehicle[]; coverage: QueryCoverage; preload: AnalyticsPreload }> {
  if (vehicleIds && vehicleIds.length === 0) {
    return {
      scope: [],
      coverage: { vehicleIds: [], otherCurrency: [], unavailable: 0 },
      preload: preloadOf(c, []),
    };
  }
  const userId = c.get('user').id;
  const readable = await readableVehiclesFor(c, vehicleIds, includeArchived);
  const currencyOf = await currenciesFor(c, readable);
  const scope = readable.filter((v) => currencyOf(v.ownerId) === currencyOf(userId));
  const otherCurrency = readable
    .filter((v) => currencyOf(v.ownerId) !== currencyOf(userId))
    .map((v) => ({ vehicleId: v.vehicleId, currency: currencyOf(v.ownerId) }));
  const asked = new Set(vehicleIds ?? []);
  return {
    scope,
    coverage: {
      vehicleIds: scope.map((v) => v.vehicleId),
      otherCurrency,
      unavailable: asked.size === 0 ? 0 : asked.size - readable.length,
    },
    preload: preloadOf(c, scope),
  };
}

const ownAccountWithQueryCars: ResourceOf = deferrable(
  (c) => ({ kind: 'account', userId: c.get('user').id }),
  (c) => {
    const ids = (c.req.query('vehicleIds') ?? '')
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    return ids.length > 0 ? ids : 'mine';
  }
);

routes.use('*', requireAuth);

routes.get(
  '/query/items',
  zValidator('query', bucketItemsSchema),
  authorize(ownAccountWithQueryCars),
  async (c) => {
    const user = c.get('user');
    const query = c.req.valid('query');
    const { scope, coverage, preload } = await queryScope(
      c,
      query.vehicleIds,
      query.includeArchived
    );
    const names = preload.vehicles && knownVehicleNames(scope, preload.vehicles);
    const data = await repos().analyticsQuery.items(user.id, query, scope, names);
    return c.json({
      success: true,
      data: {
        ...bucketItemsToApi(data, await moneyScaleAtCheck(c, user.id)),
        coverage,
      },
    });
  }
);

routes.get(
  '/insights',
  zValidator('query', insightsQuerySchema),
  authorize(ownAccountWithCars),
  async (c) => {
    const user = c.get('user');
    const { start, end, vehicleIds: ids, timeZone: zone, locale: lang } = c.req.valid('query');
    const query = {
      start,
      end,
      vehicleIds: ids,
      timeZone: zone ?? 'UTC',
      locale: lang ?? DEFAULT_LOCALE,
    };
    const data = await repos().analyticsInsights.insights(user.id, query, ownerPreload(c, user.id));
    return c.json({ success: true, data });
  }
);

routes.get(
  '/query',
  zValidator('query', analyticsQuerySchema),
  authorize(ownAccountWithQueryCars),
  async (c) => {
    const user = c.get('user');
    const query = c.req.valid('query');
    const { scope, coverage, preload } = await queryScope(
      c,
      query.vehicleIds,
      query.includeArchived
    );
    const data = await repos().analyticsQuery.query(user.id, query, scope, preload);
    return c.json({
      success: true,
      data: {
        ...analyticsQueryToApi(data, await moneyScaleAtCheck(c, user.id)),
        coverage,
      },
    });
  }
);

routes.get(
  '/summary',
  zValidator('query', summaryQuerySchema),
  authorize(ownAccountWithQueryCars),
  async (c) => {
    const user = c.get('user');
    const { startDate, endDate, ytdStart, timeZone, vehicleIds, includeArchived } =
      c.req.valid('query');
    const { scope, coverage, preload } = await queryScope(c, vehicleIds, includeArchived);
    const data = await repos().analytics.getSummary(
      user.id,
      { start: startDate, end: endDate },
      ytdStart,
      timeZone,
      vehicleIds,
      scope,
      preload
    );
    return c.json({
      success: true,
      data: {
        ...analyticsSummaryToApi(data, await moneyScaleAtCheck(c, user.id)),
        coverage,
      },
    });
  }
);

routes.get(
  '/quick-stats',
  zValidator('query', yearToDateQuerySchema),
  authorize(ownAccountWithCars),
  async (c) => {
    const user = c.get('user');
    const { startDate, endDate, ytdStart, timeZone } = c.req.valid('query');
    const data = await repos().analytics.getQuickStats(
      user.id,
      { start: startDate, end: endDate },
      ytdStart,
      timeZone,
      ownerPreload(c, user.id)
    );
    return c.json({
      success: true,
      data: quickStatsToApi(data, await moneyScaleAtCheck(c, user.id)),
    });
  }
);

routes.get(
  '/fuel-stats',
  zValidator('query', dateRangeVehicleQuerySchema),
  authorize(fromVehicleQueryOrMine),
  async (c) => {
    const user = c.get('user');
    const { startDate, endDate, vehicleId, vehicleIds, timeZone } = c.req.valid('query');

    const scopeId = vehicleId ? (await vehicleAccess(c, vehicleId)).ownerId : user.id;

    const data = await repos().analytics.getFuelStats(
      scopeId,
      { start: startDate, end: endDate },
      vehicleId ?? vehicleIds,
      timeZone,
      ownerPreload(c, scopeId)
    );
    return c.json({
      success: true,
      data: fuelStatsToApi(data, await moneyScaleAtCheck(c, scopeId, vehicleId)),
    });
  }
);

routes.get(
  '/cross-vehicle',
  zValidator('query', dateRangeQuerySchema),
  authorize(ownAccountWithQueryCars),
  async (c) => {
    const user = c.get('user');
    const { startDate, endDate, timeZone, vehicleIds, includeArchived } = c.req.valid('query');
    const { scope, coverage, preload } = await queryScope(c, vehicleIds, includeArchived);
    const data = await repos().analytics.getCrossVehicle(
      user.id,
      { start: startDate, end: endDate },
      timeZone,
      vehicleIds,
      scope,
      preload
    );
    return c.json({
      success: true,
      data: {
        ...crossVehicleToApi(data, await moneyScaleAtCheck(c, user.id)),
        coverage,
      },
    });
  }
);

routes.get(
  '/financing',
  zValidator('query', timeZoneQuerySchema),
  authorize(ownAccountWithQueryCars),
  async (c) => {
    const user = c.get('user');
    const { timeZone, vehicleIds, includeArchived } = c.req.valid('query');
    const { scope, coverage, preload } = await queryScope(c, vehicleIds, includeArchived);
    const data = await repos().analytics.getFinancing(
      user.id,
      timeZone,
      vehicleIds,
      scope,
      preload
    );
    return c.json({
      success: true,
      data: {
        ...financingToApi(data, await moneyScaleAtCheck(c, user.id)),
        coverage: withFinancials(scope, coverage),
      },
    });
  }
);

routes.get(
  '/insurance',
  zValidator('query', timeZoneQuerySchema),
  authorize(ownAccountWithQueryCars),
  async (c) => {
    const user = c.get('user');
    const { timeZone, vehicleIds, includeArchived } = c.req.valid('query');
    const { scope, coverage, preload } = await queryScope(c, vehicleIds, includeArchived);
    const data = await repos().analytics.getInsurance(
      user.id,
      timeZone,
      vehicleIds,
      scope,
      preload
    );
    return c.json({
      success: true,
      data: {
        ...insuranceToApi(data, await moneyScaleAtCheck(c, user.id)),
        coverage: withFinancials(scope, coverage),
      },
    });
  }
);

routes.get(
  '/fuel-advanced',
  zValidator('query', dateRangeVehicleQuerySchema),
  authorize(fromVehicleQueryOrMine),
  async (c) => {
    const user = c.get('user');
    const { startDate, endDate, vehicleId, vehicleIds, timeZone } = c.req.valid('query');

    const access = vehicleId ? await vehicleAccess(c, vehicleId) : null;
    const scopeId = access ? access.ownerId : user.id;

    const data = await repos().analytics.getFuelAdvanced(
      scopeId,
      { start: startDate, end: endDate },
      vehicleId ?? vehicleIds,
      timeZone,
      access ? !seesFinancials(access) : false,
      ownerPreload(c, scopeId)
    );
    return c.json({
      success: true,
      data: fuelAdvancedToApi(data, await moneyScaleAtCheck(c, scopeId, vehicleId)),
    });
  }
);

routes.get(
  '/vehicle-health',
  zValidator('query', vehicleIdQuerySchema),
  authorize(fromVehicleQuery),
  async (c) => {
    const { vehicleId, timeZone } = c.req.valid('query');
    const scopeId = (await vehicleAccess(c, vehicleId)).ownerId;
    const data = await repos().analytics.getVehicleHealth(
      scopeId,
      vehicleId,
      timeZone,
      carAtCheck(c, vehicleId)?.vehicle
    );
    return c.json({ success: true, data });
  }
);

routes.get(
  '/vehicle-tco',
  zValidator('query', yearVehicleQuerySchema),
  authorize(fromVehicleQuery),
  async (c) => {
    const { vehicleId, year, timeZone } = c.req.valid('query');
    const access = await vehicleAccess(c, vehicleId);
    const data = await repos().analytics.getVehicleTCO(
      access.ownerId,
      vehicleId,
      year,
      timeZone,
      !seesFinancials(access),
      carAtCheck(c, vehicleId)?.vehicle
    );
    return c.json({
      success: true,
      data: vehicleTcoToApi(data, await moneyScaleAtCheck(c, access.ownerId, vehicleId)),
    });
  }
);

routes.get(
  '/vehicle-expenses',
  zValidator('query', dateRangeRequiredVehicleQuerySchema),
  authorize(fromVehicleQuery),
  async (c) => {
    const { vehicleId, startDate, endDate, timeZone } = c.req.valid('query');
    const access = await vehicleAccess(c, vehicleId);
    const data = await repos().analytics.getVehicleExpenses(
      access.ownerId,
      vehicleId,
      { start: startDate, end: endDate },
      timeZone,
      !seesFinancials(access)
    );
    return c.json({
      success: true,
      data: vehicleExpensesToApi(data, await moneyScaleAtCheck(c, access.ownerId, vehicleId)),
    });
  }
);

routes.get(
  '/fuel-efficiency',
  zValidator('query', fuelEfficiencyQuerySchema),
  authorize(fromVehicleQuery),
  async (c) => {
    const user = c.get('user');
    const { vehicleId, since } = c.req.valid('query');

    const scopeId = vehicleId ? (await vehicleAccess(c, vehicleId)).ownerId : user.id;

    const fuelEfficiencyTrend = await repos().analytics.getFuelEfficiencyTrend(
      scopeId,
      vehicleId,
      since
    );

    return c.json({ success: true, data: { fuelEfficiencyTrend } });
  }
);

export { routes };
