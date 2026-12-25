import { stringify } from 'csv-stringify/sync';
import { createInsertSchema } from 'drizzle-zod';
import { type Context, Hono, type Next } from 'hono';
import { z } from 'zod';
import { repos } from '../../app-context';
import { CONFIG } from '../../config';
import {
  type Expense,
  expenses as expensesTable,
  type NewExpense,
  type Vehicle,
} from '../../db/schema';
import { CHARGER_TYPES, EXPENSE_CATEGORIES } from '../../db/types';
import { NotFoundError, ValidationError } from '../../errors';
import {
  changeTracker,
  expenseAtCheck,
  heavyJobLimiter,
  importPreviewJobLimiter,
  rateLimiter,
  requireAuth,
} from '../../middleware';
import {
  authorize,
  bodyCarIds,
  deferrable,
  ownAccount,
  ownAccountWithCars,
  queryVehicleOrOwnAccount,
  type ResourceOf,
  requireCan,
  withActions,
} from '../../permissions/authorize';
import {
  byCreatedThenInserted,
  carAtCheck,
  loadResolver,
  readableCarsAtCheck,
  vehicleResources,
} from '../../permissions/grants';
import type { Resource } from '../../permissions/resolve';
import { neutralizeCsvRow } from '../../utils/csv-safety';
import {
  expenseDollarsToCents,
  expenseFromApi,
  expenseSummaryToApi,
  expenseToApi,
  minorUnitScale,
  parsedToMinor,
  splitConfigFromApi,
} from '../../utils/money';
import { buildPaginatedResponse, clampPagination } from '../../utils/pagination';
import { readJsonBody } from '../../utils/request-body';
import { calendarDayIn, isValidTimeZone } from '../../utils/time-zone';
import {
  commonSchemas,
  dateInput,
  MAX_ODOMETER_READING,
  ODOMETER_TOO_HIGH_MESSAGE,
  VOLUME_TOO_HIGH_MESSAGE,
  validateFuelExpenseData,
  WHOLE_DISTANCE_MESSAGE,
  zValidator,
} from '../../utils/validation';
import {
  assertMaySeeExpense,
  assertMayTouchFinancialExpense,
  carsAtCheck,
  exceptOwnArchived,
  rememberCarsAtCheck,
  resolveExpenseReadScope,
  seesFinancials,
  type VehicleAccess,
  vehicleAccess,
  writesFinancials,
} from '../../utils/vehicle-access';
import {
  assertMayClearDriver,
  attributedDriver,
  attributedDriverFor,
  memberView,
  withoutSplitTotals,
} from '../drivers/attribution';
import {
  authoredCoordinates,
  latE6Schema,
  lngE6Schema,
  PAIR_MESSAGE,
  POINT_KEYS,
  pairIsComplete,
  splitCoordinates,
  storedCoordinates,
} from '../location/point';
import { deleteStoredPhotoObjects, deleteWithPhotos } from '../photos/photo-service';
import { reminderTriggerService } from '../reminders/trigger-service';
import { currencyAtCheck, moneyScaleAtCheck } from '../settings/money-scale';
import { DEFAULT_CURRENCY } from '../settings/repository';
import { withCurrentGrants } from './current-grants';
import { assertSingleExpenseEditAllowed } from './edit-guards';
import { ownRowActions, rowActions, type SplitGroupInfo, splitActions } from './entry-actions';
import {
  buildImportPlan,
  CsvImportError,
  importCsvSchema,
  summarizeImportPlan,
  vehicleNameKey,
} from './import-csv';
import { columnMappingSchema, type TargetUnitsResolver } from './import-mapping';
import {
  detectImportFormat,
  IMPORT_DETECT_SAMPLE_LENGTH,
  importFormatList,
  toNativeImportCsv,
} from './import-mapping-presets';
import {
  clearFuelFieldsIfNotFuel,
  createSplitExpenseSchema,
  expectedUpdatedAtSchema,
  MILEAGE_NOT_POSITIVE_MESSAGE,
  type OdometerCheck,
  type SplitConfig,
  splitConfigVehicleIds,
  tagElementSchema,
  updateSplitSchema,
} from './validation';

const routes = new Hono();

interface OdometerReadingInput {
  vehicleId: string;
  mileage?: number | null;
  date: Date;
  timeZone?: string;
}

const timeZoneSchema = z.string().max(64).refine(isValidTimeZone, 'Unknown time zone').optional();

async function odometerCheck(
  { vehicleId, mileage, date, timeZone }: OdometerReadingInput,
  excludeId?: string,
  known?: Vehicle | null
): Promise<OdometerCheck | null> {
  if (mileage == null) return null;
  const vehicle = known === undefined ? await repos().vehicles.findById(vehicleId) : known;
  return {
    vehicleId,
    mileage,
    date,
    timeZone: timeZone ?? 'UTC',
    excludeId,
    initialMileage: vehicle?.initialMileage,
  };
}

async function editedOdometerCheck(
  existing: Expense,
  next: OdometerReadingInput
): Promise<OdometerCheck | null> {
  const unchanged =
    next.vehicleId === existing.vehicleId &&
    next.date.getTime() === existing.date.getTime() &&
    next.mileage === existing.mileage;
  if (unchanged) return null;
  return odometerCheck(next, existing.id);
}

const expenseCategorySchema = z.enum(EXPENSE_CATEGORIES);
const expenseCategoryListSchema = z
  .string()
  .transform((val) => [...new Set(val.split(',').map((c) => c.trim()))])
  .pipe(z.array(expenseCategorySchema).min(1));

const baseExpenseSchema = createInsertSchema(expensesTable, {
  tags: z
    .array(tagElementSchema)
    .max(
      CONFIG.validation.expense.maxTags,
      `Maximum ${CONFIG.validation.expense.maxTags} tags allowed`
    )
    .optional()
    .default([]),
  category: expenseCategorySchema,
  expenseAmount: expenseDollarsToCents((n) => n.positive('Expense amount must be positive')),
  volume: z
    .number()
    .positive('Volume must be positive')
    .max(CONFIG.validation.expense.maxVolume, VOLUME_TOO_HIGH_MESSAGE)
    .nullable()
    .optional(),
  date: dateInput,
  mileage: z
    .number()
    .int(WHOLE_DISTANCE_MESSAGE)
    .positive(MILEAGE_NOT_POSITIVE_MESSAGE)
    .max(MAX_ODOMETER_READING, ODOMETER_TOO_HIGH_MESSAGE)
    .nullable()
    .optional(),
  description: z
    .string()
    .max(
      CONFIG.validation.expense.descriptionMaxLength,
      `Description must be ${CONFIG.validation.expense.descriptionMaxLength} characters or less`
    )
    .nullish(),
  location: z
    .string()
    .max(
      CONFIG.validation.expense.locationMaxLength,
      `Location must be ${CONFIG.validation.expense.locationMaxLength} characters or less`
    )
    .nullish(),
  fuelType: z
    .string()
    .max(
      CONFIG.validation.expense.fuelTypeMaxLength,
      `Fuel type must be ${CONFIG.validation.expense.fuelTypeMaxLength} characters or less`
    )
    .nullish(),
  chargerType: z.enum(CHARGER_TYPES).nullish(),
  // Insurance and reminder links bypass this route's validation, so only financing links are accepted.
  sourceType: z.literal('financing').optional(),
  sourceId: z.string().min(1).optional(),
  clientId: z.string().min(1).max(64).optional(),
  latE6: latE6Schema.nullish(),
  lngE6: lngE6Schema.nullish(),
});

const createExpenseSchemaBase = baseExpenseSchema.omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  userId: true,
  // createdBy is server-set; accepting it from the client would allow forged authorship.
  createdBy: true,
  createdByDeletedAt: true,
  groupId: true,
  groupTotal: true,
  splitMethod: true,
  locPrecision: true,
});

const pointRefine = (data: { latE6?: number | null; lngE6?: number | null }) =>
  pairIsComplete({ lat: data.latE6, lng: data.lngE6 });
const POINT_MSG = { error: PAIR_MESSAGE, path: ['latE6'] };

const createExpenseSchema = createExpenseSchemaBase
  .extend({ forceOverwrite: z.boolean().optional(), timeZone: timeZoneSchema })
  .refine(pointRefine, POINT_MSG)
  .refine(
    (data) => {
      const hasType = !!data.sourceType;
      const hasId = !!data.sourceId;
      return hasType === hasId;
    },
    {
      error: 'sourceType and sourceId must both be provided or both omitted',
      path: ['sourceType'],
    }
  );

// Zod .default() survives .partial(), so an omitted tags field would parse to [] and wipe them.
const updateExpenseSchema = createExpenseSchemaBase
  .omit({ clientId: true })
  .partial()
  .extend({
    tags: z.array(tagElementSchema).max(CONFIG.validation.expense.maxTags).optional(),
    sourceType: z.literal('financing').nullable().optional(),
    sourceId: z.string().min(1).nullable().optional(),
    timeZone: timeZoneSchema,
    expectedUpdatedAt: expectedUpdatedAtSchema,
  })
  // Zod refinements do not survive .partial().
  .refine(pointRefine, POINT_MSG)
  .refine(
    (data) =>
      (data.sourceType === undefined) === (data.sourceId === undefined) &&
      (data.sourceType === null) === (data.sourceId === null),
    {
      error: 'sourceType and sourceId must both be provided or both omitted',
      path: ['sourceType'],
    }
  );

async function assertFinancingSourceValid(
  sourceType: string | null | undefined,
  sourceId: string | null | undefined,
  vehicleId: string
): Promise<void> {
  if (sourceType !== 'financing') return;
  const financing = await repos().financing.findByVehicleId(vehicleId);
  if (!financing?.isActive) {
    throw new ValidationError('Vehicle has no active financing');
  }
  if (sourceId !== financing.id) {
    throw new ValidationError('Source ID does not match the active financing record');
  }
}

async function assertSplitFinancingSourceValid(
  source: { sourceType?: string | null; sourceId?: string | null } | undefined,
  splitConfig: SplitConfig
): Promise<void> {
  if (source?.sourceType !== 'financing') return;
  for (const vehicleId of splitConfigVehicleIds(splitConfig)) {
    await assertFinancingSourceValid(source.sourceType, source.sourceId, vehicleId);
  }
}

async function requireSplitWriteAccess(
  c: Context,
  splitConfig: SplitConfig
): Promise<{ ownerId: string; createdBy: string | null; writesFinancials: boolean }> {
  const actingUserId = c.get('user').id;
  const vehicleIds = [...new Set(splitConfigVehicleIds(splitConfig))];
  await loadResolver(c, vehicleResources(vehicleIds));
  const accesses: VehicleAccess[] = [];
  for (const vehicleId of vehicleIds) accesses.push(await vehicleAccess(c, vehicleId));
  const [ownerId, ...otherOwners] = [...new Set(accesses.map((access) => access.ownerId))];
  if (ownerId === undefined) throw new ValidationError('Split has no vehicles');
  if (otherOwners.length > 0) {
    throw new ValidationError('A split cannot span vehicles owned by different users');
  }
  return {
    ownerId,
    createdBy: ownerId === actingUserId ? null : actingUserId,
    writesFinancials: accesses.every(writesFinancials),
  };
}

function vehicleResource(vehicleId: string, entryCreatedBy?: string | null): Resource {
  return { kind: 'vehicle', vehicleId, entryCreatedBy };
}

const requestedCars = (config: SplitConfig) =>
  splitConfigVehicleIds(config).map((vehicleId) => vehicleResource(vehicleId));

const fromQueryVehicle = queryVehicleOrOwnAccount();

const fromBodyVehicle: ResourceOf = deferrable(
  async (c) => vehicleResource((await readJsonBody<{ vehicleId: string }>(c)).vehicleId),
  (c) => bodyCarIds(c, 'vehicleId')
);

async function storedExpense(c: Context, id: string): Promise<Expense | null> {
  const loaded = expenseAtCheck(c, id);
  return loaded !== undefined ? loaded : repos().expenses.findById(id);
}

const fromExpense: ResourceOf = deferrable(
  async (c) => {
    const expense = await storedExpense(c, c.req.param('id') ?? '');
    if (!expense) throw new NotFoundError('Expense');
    return vehicleResource(expense.vehicleId, expense.createdBy ?? expense.userId);
  },
  async (c) => ({
    expenseId: c.req.param('id') ?? '',
    plus: c.req.method === 'PUT' ? await bodyCarIds(c, 'vehicleId') : [],
  })
);

const fromSplitBody: ResourceOf = deferrable(
  async (c) => {
    const { splitConfig } = await readJsonBody<{ splitConfig: SplitConfig }>(c);
    return requestedCars(splitConfig);
  },
  async (c) => {
    try {
      const { splitConfig } = await readJsonBody<{ splitConfig: SplitConfig }>(c);
      return splitConfigVehicleIds(splitConfig);
    } catch {
      return [];
    }
  }
);

function splitGroupResources({ vehicleIds, ownerId, authors }: SplitGroupInfo): Resource[] {
  const author = authors.length <= 1 ? (authors[0] ?? ownerId) : null;
  return vehicleIds.map((vehicleId) => vehicleResource(vehicleId, author));
}

const splitGroupsAtCheck = new WeakMap<Context, SplitGroupInfo>();

const fromSplitGroup: ResourceOf = async (c) => {
  const group = await repos().expenses.getSplitGroupAccessInfo(
    c.req.param('id') ?? '',
    c.get('user').id
  );
  if (!group) throw new NotFoundError('Split expense');
  splitGroupsAtCheck.set(c, group);
  return splitGroupResources(group);
};

const fromSplitGroupDeletable: ResourceOf = async (c) =>
  exceptOwnArchived(c, rememberCarsAtCheck(c, (await fromSplitGroup(c)) as Resource[]));

const fromSplitGroupAndBody: ResourceOf = async (c) => [
  ...((await fromSplitGroup(c)) as Resource[]),
  ...((await fromSplitBody(c)) as Resource[]),
];

function groupOf(siblings: readonly Expense[]): SplitGroupInfo {
  const first = siblings[0];
  return {
    vehicleIds: [...new Set(siblings.map((leg) => leg.vehicleId))],
    ownerId: first?.userId ?? '',
    authors: [...new Set(siblings.map((leg) => leg.createdBy))],
    sourceType: first?.sourceType ?? null,
    category: first?.category ?? '',
  };
}

function splitView(c: Context, siblings: readonly Expense[], scale: number) {
  const actionsFor = splitActions(c, groupOf(siblings));
  return siblings.map((leg) =>
    withActions(memberView(c, leg.vehicleId, expenseToApi(leg, scale)), actionsFor(leg))
  );
}

function rowView(c: Context, expense: Expense, scale: number) {
  const shown = withoutSplitTotals(c, expense.userId, expenseToApi(expense, scale));
  return withActions(memberView(c, expense.vehicleId, shown), rowActions(c, expense));
}

const PLAIN_DAY = /^\d{4}-\d{2}-\d{2}$/;

function plainDayFilters(
  startDate: string | undefined,
  endDate: string | undefined
): { startDateIsDay: boolean; endDateIsDay: boolean } {
  return {
    startDateIsDay: startDate !== undefined && PLAIN_DAY.test(startDate),
    endDateIsDay: endDate !== undefined && PLAIN_DAY.test(endDate),
  };
}

export const expenseQuerySchema = z.object({
  vehicleId: z.string().optional(),
  tags: z
    .string()
    .optional()
    .transform((val) => (val ? val.split(',').map((t) => t.trim()) : undefined)),
  category: expenseCategoryListSchema.optional(),
  startDate: z.coerce.date().optional(),
  endDate: z.coerce.date().optional(),
  timeZone: timeZoneSchema,
  search: z.string().trim().min(1).max(100).optional(),
  limit: z
    .string()
    .transform((val) => parseInt(val, 10))
    .pipe(z.number().int().positive())
    .optional(),
  offset: z
    .string()
    .transform((val) => parseInt(val, 10))
    .pipe(z.number().int().min(0))
    .optional(),
  sortBy: z.enum(['date', 'amount', 'category']).optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
});

routes.use('*', requireAuth);
routes.use('*', changeTracker);

function splitFromApi<T extends { splitConfig: SplitConfig; totalAmount?: number }>(
  data: T,
  scale: number
): T {
  return {
    ...data,
    splitConfig: splitConfigFromApi(data.splitConfig, scale),
    ...(data.totalAmount !== undefined && { totalAmount: parsedToMinor(data.totalAmount, scale) }),
  };
}

routes.post(
  '/split',
  zValidator('json', createSplitExpenseSchema),
  authorize(fromSplitBody),
  async (c) => {
    const data = c.req.valid('json');

    const {
      ownerId,
      createdBy,
      writesFinancials: mayTouch,
    } = await requireSplitWriteAccess(c, data.splitConfig);
    assertMayTouchFinancialExpense(mayTouch, data.sourceType);
    await assertSplitFinancingSourceValid(data, data.splitConfig);

    const payers = new Map<string, string | null>();
    for (const vehicleId of splitConfigVehicleIds(data.splitConfig)) {
      payers.set(vehicleId, (await attributedDriver(c, vehicleId, undefined)) ?? null);
    }
    const payerFor = (vehicleId: string) => payers.get(vehicleId) ?? null;
    const firstCar = splitConfigVehicleIds(data.splitConfig)[0];
    const seenCurrency = firstCar ? currencyAtCheck(c, ownerId, firstCar) : null;
    const seenScale = seenCurrency ? minorUnitScale(seenCurrency) : 0;
    const direct = seenCurrency
      ? await repos().expenses.createSplitExpenseIfCurrency(
          splitFromApi(data, seenScale),
          { ownerId, createdBy, payerFor },
          seenCurrency,
          DEFAULT_CURRENCY
        )
      : null;
    const { result: siblings, scale } = direct
      ? { result: direct, scale: seenScale }
      : await repos().preferences.writeAtCurrentScale(ownerId, (atScale) =>
          repos().expenses.createSplitExpense(splitFromApi(data, atScale), {
            ownerId,
            createdBy,
            payerFor,
          })
        );
    const first = siblings[0];
    if (!first?.groupId || first.groupTotal == null || !first.splitMethod) {
      throw new ValidationError('Split expense creation returned invalid data');
    }

    return c.json(
      {
        success: true,
        data: {
          siblings: splitView(c, siblings, scale),
          groupId: first.groupId,
          groupTotal: first.groupTotal / scale,
          splitMethod: first.splitMethod,
        },
        message: 'Split expense created successfully',
      },
      201
    );
  }
);

async function authorizeSplitEdit(c: Context, legs: readonly Expense[], config: SplitConfig) {
  const group = groupOf(legs);
  if (group.sourceType === 'insurance_term') {
    throw new ValidationError(
      'This split is managed by an insurance term. Edit the term to change how its premium is split.'
    );
  }
  await requireSplitWriteAccess(c, { method: 'even', vehicleIds: group.vehicleIds });
  for (const resource of [...splitGroupResources(group), ...requestedCars(config)])
    requireCan(c, 'vehicle.expense.write', resource);
  const { ownerId, writesFinancials: mayTouch } = await requireSplitWriteAccess(c, config);
  if (ownerId !== group.ownerId) {
    throw new ValidationError('A split cannot be moved to a vehicle owned by a different user');
  }
  assertMayTouchFinancialExpense(mayTouch, ...legs.map((leg) => leg.sourceType));
  for (const leg of legs) assertMaySeeExpense(mayTouch, leg);
  const kept = new Set(splitConfigVehicleIds(config));
  const entryOf = (leg: Expense) => vehicleResource(leg.vehicleId, leg.createdBy ?? group.ownerId);
  const removed = legs.filter((leg) => !kept.has(leg.vehicleId));
  for (const leg of removed) requireCan(c, 'vehicle.expense.delete', entryOf(leg));
}

routes.put(
  '/split/:id',
  zValidator('param', commonSchemas.idParam),
  zValidator('json', updateSplitSchema),
  authorize(fromSplitGroupAndBody),
  async (c) => {
    const { id } = c.req.valid('param');
    const data = c.req.valid('json');

    const groupInfo = splitGroupsAtCheck.get(c);
    if (!groupInfo) throw new NotFoundError('Split expense');
    const existing = await repos().expenses.getSplitExpense(id, groupInfo.ownerId);
    await authorizeSplitEdit(c, existing, data.splitConfig);
    await assertSplitFinancingSourceValid(existing[0], data.splitConfig);

    const scale = await repos().preferences.moneyScale(groupInfo.ownerId);
    const siblings = await repos().preferences.writeAtScale(groupInfo.ownerId, scale, () =>
      repos().expenses.updateSplitExpense(id, splitFromApi(data, scale), groupInfo.ownerId, {
        updatedAt: data.expectedUpdatedAt,
        authorize: withCurrentGrants(c, splitConfigVehicleIds(data.splitConfig), (legs) =>
          authorizeSplitEdit(c, legs, data.splitConfig)
        ),
      })
    );
    const first = siblings[0];
    if (!first?.groupId || first.groupTotal == null || !first.splitMethod) {
      throw new ValidationError('Split expense update returned invalid data');
    }

    return c.json({
      success: true,
      data: {
        siblings: splitView(c, siblings, scale),
        groupId: first.groupId,
        groupTotal: first.groupTotal / scale,
        splitMethod: first.splitMethod,
      },
      message: 'Split expense updated successfully',
    });
  }
);

routes.get(
  '/split/:id',
  zValidator('param', commonSchemas.idParam),
  authorize(fromSplitGroup),
  async (c) => {
    const user = c.get('user');
    const { id } = c.req.valid('param');

    const groupInfo = await repos().expenses.getSplitGroupAccessInfo(id, user.id);
    if (!groupInfo) throw new NotFoundError('Split expense');
    for (const vehicleId of groupInfo.vehicleIds) {
      const access = await vehicleAccess(c, vehicleId);
      assertMaySeeExpense(seesFinancials(access), groupInfo);
    }

    const scale = await repos().preferences.moneyScale(groupInfo.ownerId);
    const siblings = await repos().expenses.getSplitExpense(id, groupInfo.ownerId);
    const first = siblings[0];
    if (!first?.groupId || first.groupTotal == null || !first.splitMethod) {
      throw new ValidationError('Split expense data is invalid');
    }

    return c.json({
      success: true,
      data: {
        siblings: splitView(c, siblings, scale),
        groupId: first.groupId,
        groupTotal: first.groupTotal / scale,
        splitMethod: first.splitMethod,
      },
    });
  }
);

routes.delete(
  '/split/:id',
  zValidator('param', commonSchemas.idParam),
  authorize(fromSplitGroupDeletable),
  async (c) => {
    const user = c.get('user');
    const { id } = c.req.valid('param');

    const groupInfo = await repos().expenses.getSplitGroupAccessInfo(id, user.id);
    if (!groupInfo) throw new NotFoundError('Split expense');
    const { writesFinancials: mayTouch } = await requireSplitWriteAccess(c, {
      method: 'even',
      vehicleIds: groupInfo.vehicleIds,
    });
    assertMayTouchFinancialExpense(mayTouch, groupInfo.sourceType);
    assertMaySeeExpense(mayTouch, groupInfo);

    const legs = repos().expenses.splitDeleteOnCarsAtCheck(id, groupInfo.ownerId, carsAtCheck(c));
    await deleteWithPhotos(groupInfo.ownerId, legs.photoOwners, legs.deleteRows);

    return c.json({ success: true, message: 'Split expense deleted successfully' });
  }
);

const summaryQuerySchema = z.object({
  vehicleId: z.string().optional(),
  period: z.enum(['7d', '30d', '90d', '1y', 'all']).optional().default('all'),
  timeZone: timeZoneSchema,
});

routes.get(
  '/summary',
  zValidator('query', summaryQuerySchema),
  authorize(fromQueryVehicle),
  async (c) => {
    const user = c.get('user');
    const { vehicleId, period, timeZone } = c.req.valid('query');

    const scope = await resolveExpenseReadScope(vehicleId, user.id, c);
    const summary = await repos().expenses.getSummary({
      ...scope,
      vehicleId,
      period,
      timeZone,
    });

    return c.json({
      success: true,
      data: expenseSummaryToApi(summary, await moneyScaleAtCheck(c, scope.userId, vehicleId)),
    });
  }
);

const countQuerySchema = z.object({ vehicleId: z.string().optional() });

routes.get(
  '/count',
  zValidator('query', countQuerySchema),
  authorize(fromQueryVehicle),
  async (c) => {
    const { vehicleId } = c.req.valid('query');
    const scope = await resolveExpenseReadScope(vehicleId, c.get('user').id, c);
    const expenseCount = await repos().expenses.countAll({ ...scope, vehicleId });
    return c.json({ success: true, data: { expenseCount } });
  }
);

const exportQuerySchema = z.object({
  vehicleId: z.string().optional(),
  category: expenseCategoryListSchema.optional(),
  startDate: z.coerce.date().optional(),
  endDate: z.coerce.date().optional(),
  timeZone: timeZoneSchema,
  search: z.string().trim().min(1).max(100).optional(),
  tags: z
    .string()
    .optional()
    .transform((val) => (val ? val.split(',').map((t) => t.trim()) : undefined)),
});

function exportFuelCells(e: {
  volume: number | null;
  fuelType: string | null;
  chargerType: string | null;
}) {
  return { volume: e.volume ?? '', fuelType: e.fuelType ?? '', chargerType: e.chargerType ?? '' };
}

export const EXPORT_COLUMNS = [
  'date',
  'vehicle',
  'category',
  'amount',
  'currency',
  'mileage',
  'volume',
  'fuelType',
  'chargerType',
  'description',
  'location',
  'tags',
  'missedFillup',
  'createdAt',
  'day',
] as const;

routes.get(
  '/export',
  zValidator('query', exportQuerySchema),
  authorize(fromQueryVehicle),
  async (c) => {
    const user = c.get('user');
    const { vehicleId, category, startDate, endDate, timeZone, search, tags } =
      c.req.valid('query');
    const plainDays = plainDayFilters(c.req.query('startDate'), c.req.query('endDate'));

    const scope = await resolveExpenseReadScope(vehicleId, user.id, c);
    const isSharedExport = scope.userId !== user.id;
    const currency =
      currencyAtCheck(c, scope.userId, vehicleId) ||
      (await repos().preferences.getByUserId(scope.userId))?.currencyUnit ||
      'USD';
    const scale = minorUnitScale(currency);
    const [rows, vehicles, sharedVehicles] = await Promise.all([
      repos().expenses.findAll({
        ...scope,
        vehicleId,
        category,
        startDate,
        endDate,
        timeZone,
        ...plainDays,
        search,
        moneyScale: scale,
        tags,
      }),
      repos().vehicles.findByUserId(user.id),
      isSharedExport && vehicleId ? repos().vehicles.findByIds([vehicleId]) : Promise.resolve([]),
    ]);

    const vehicleName = new Map(
      [...vehicles, ...sharedVehicles].map((v) => [
        v.id,
        v.nickname || `${v.year} ${v.make} ${v.model}`,
      ])
    );

    // Safe to prefix formula characters only because nothing re-parses this export.
    const records = rows.map((e) =>
      neutralizeCsvRow({
        date: e.date instanceof Date ? e.date.toISOString() : e.date,
        day: calendarDayIn(new Date(e.date), timeZone ?? 'UTC'),
        vehicle: vehicleName.get(e.vehicleId) ?? 'Unknown Vehicle',
        category: e.category,
        amount: e.expenseAmount / scale,
        currency,
        mileage: e.mileage || '',
        ...exportFuelCells(e),
        description: e.description ?? '',
        location: e.location ?? '',
        tags: Array.isArray(e.tags) ? e.tags.join('; ') : '',
        missedFillup: e.missedFillup ? 'true' : 'false',
        createdAt: e.createdAt instanceof Date ? e.createdAt.toISOString() : (e.createdAt ?? ''),
      })
    );

    const csv = stringify(records, {
      header: true,
      columns: EXPORT_COLUMNS as unknown as string[],
      quoted: true,
      quoted_empty: false,
    });

    const stamp = new Date().toISOString().slice(0, 10);
    c.header('Content-Type', 'text/csv; charset=utf-8');
    c.header('Content-Disposition', `attachment; filename="vroom-expenses-${stamp}.csv"`);
    return c.body(`\uFEFF${csv}`);
  }
);

const importBodySchema = importCsvSchema.extend({
  mapping: columnMappingSchema.optional(),
});

async function importAccount(
  c: Context,
  userId: string
): Promise<{ ownCars: Vehicle[]; accountCurrency: string }> {
  const loaded = readableCarsAtCheck(c)?.filter((car) => car.vehicle.userId === userId);
  const ownCars = loaded
    ? loaded.sort(byCreatedThenInserted).map((car) => car.vehicle)
    : await repos().vehicles.findByUserId(userId);
  const accountCurrency =
    currencyAtCheck(c, userId, ownCars[0]?.id) ??
    (await repos().preferences.getOrCreate(userId)).currencyUnit;
  return { ownCars, accountCurrency };
}

function targetUnitsResolver(vehicles: readonly Vehicle[]): TargetUnitsResolver {
  return (vehicleName) => {
    const wanted = vehicleNameKey(vehicleName);
    const match =
      vehicles.find((v) => vehicleNameKey(v.id) === wanted) ??
      vehicles.find(
        (v) =>
          (v.nickname && vehicleNameKey(v.nickname) === wanted) ||
          vehicleNameKey(`${v.year} ${v.make} ${v.model}`) === wanted
      );
    if (!match) return {};
    return {
      distanceUnit: match.unitPreferences.distanceUnit,
      volumeUnit: match.unitPreferences.volumeUnit,
    };
  };
}

const expenseImportLimiter = rateLimiter({
  ...CONFIG.rateLimit.expenseImport,
  keyGenerator: (c) => `expenseImport:${c.get('user').id}`,
});
const importPreviewLimiter = rateLimiter({
  ...CONFIG.rateLimit.importPreview,
  keyGenerator: (c) => `importPreview:${c.get('user').id}`,
});

export async function importLimits(c: Context, next: Next) {
  const { dryRun } = await c.req.json<{ dryRun?: boolean }>();
  if (dryRun) {
    return importPreviewLimiter(c, async () => {
      const refused = await importPreviewJobLimiter(c, next);
      if (refused) c.res = refused;
    });
  }
  return expenseImportLimiter(c, async () => {
    const refused = await heavyJobLimiter(c, next);
    if (refused) c.res = refused;
  });
}

routes.post(
  '/import',
  zValidator('json', importBodySchema),
  authorize(ownAccountWithCars),
  importLimits,
  async (c) => {
    const user = c.get('user');
    const { csv, dryRun, mapping, timeZone } = c.req.valid('json');

    const { ownCars, accountCurrency } = await importAccount(c, user.id);
    const vehicles = ownCars.filter((v) => v.archivedAt == null);
    if (vehicles.length === 0) {
      throw new ValidationError('Add a vehicle before importing expenses');
    }
    const scale = minorUnitScale(accountCurrency);

    const targetUnitsFor = targetUnitsResolver(vehicles);
    const mapped = mapping
      ? toNativeImportCsv(csv, { mapping, targetUnitsFor, timeZone, scale })
      : undefined;
    const importCsv = mapped?.csv ?? csv;
    const unmappedCategories = mapped?.unmappedCategories ?? [];
    const rowErrors = mapped?.rowErrors ?? new Map<number, string>();
    const notices = mapped?.notices ?? [];
    const reimportWarning = mapped?.reimportWarning;
    const wallClockRows = mapped?.wallClockRows;

    let plan: ReturnType<typeof buildImportPlan>;
    try {
      plan = buildImportPlan(importCsv, ownCars, rowErrors, timeZone, scale, wallClockRows);
    } catch (err) {
      if (err instanceof CsvImportError) throw new ValidationError(err.message);
      throw err;
    }

    if (dryRun) {
      return c.json({
        success: true,
        data: {
          dryRun: true,
          imported: 0,
          unmappedCategories,
          notices,
          ...(reimportWarning && { reimportWarning }),
          ...summarizeImportPlan(plan, accountCurrency),
        },
      });
    }

    const readyRows = plan.rows
      .filter((row) => row.status === 'ready' && row.expense)
      .map((row) => ({
        ...(row.expense as NewExpense),
        userId: user.id,
        legacyClientId: row.legacyClientId,
        aliasClientId: row.aliasClientId,
      }));
    const { imported, duplicates } = await repos().expenses.importExpenses(readyRows, user.id, {
      seen: accountCurrency,
      fallback: DEFAULT_CURRENCY,
    });

    return c.json({
      success: true,
      data: {
        dryRun: false,
        imported,
        duplicates,
        unmappedCategories,
        notices,
        ...(reimportWarning && { reimportWarning }),
        ...summarizeImportPlan(plan, accountCurrency),
      },
    });
  }
);

const detectSourceSchema = z.object({
  sample: z.string().min(1).max(IMPORT_DETECT_SAMPLE_LENGTH),
});
routes.get('/import/formats', authorize(ownAccount), (c) =>
  c.json({ success: true, data: importFormatList() })
);

routes.post(
  '/import/detect',
  zValidator('json', detectSourceSchema),
  authorize(ownAccount),
  (c) => {
    const { sample } = c.req.valid('json');
    const format = detectImportFormat(sample);
    const defaults = format?.defaults?.(sample);
    return c.json({
      success: true,
      data: format
        ? {
            id: format.id,
            label: format.label,
            ...(format.vehicleColumn && { vehicleColumn: format.vehicleColumn }),
            ...(defaults && { defaults }),
          }
        : null,
    });
  }
);

routes.post('/', zValidator('json', createExpenseSchema), authorize(fromBodyVehicle), async (c) => {
  const user = c.get('user');
  const { forceOverwrite, timeZone, ...input } = c.req.valid('json');
  if (forceOverwrite) {
    throw new ValidationError(
      'forceOverwrite is no longer supported. Overwrite the expense with PUT /api/v1/expenses/:id.'
    );
  }
  const { coordinates, rest: body } = splitCoordinates(input, POINT_KEYS);
  const expenseData = clearFuelFieldsIfNotFuel(body);

  const access = await vehicleAccess(c, expenseData.vehicleId);
  const { ownerId } = access;
  const createdBy = ownerId === user.id ? null : user.id;
  const car = carAtCheck(c, expenseData.vehicleId);
  const vehicle = car?.vehicle ?? (await repos().vehicles.findById(expenseData.vehicleId));
  const paidByDriverId = await attributedDriverFor(
    c,
    expenseData.vehicleId,
    vehicle,
    expenseData.paidByDriverId
  );
  assertMayTouchFinancialExpense(writesFinancials(access), expenseData.sourceType);

  let createdExpense: Expense;
  let scale: number;
  try {
    await assertFinancingSourceValid(
      expenseData.sourceType,
      expenseData.sourceId,
      expenseData.vehicleId
    );

    validateFuelExpenseData(
      expenseData.category,
      expenseData.mileage,
      expenseData.volume,
      expenseData.fuelType
    );

    const odometer = await odometerCheck({ ...expenseData, timeZone }, undefined, vehicle);
    const row = (atScale: number) => ({
      ...expenseFromApi(expenseData, atScale),
      ...storedCoordinates(user.id, coordinates),
      paidByDriverId,
      userId: ownerId,
      createdBy,
    });
    const seenCurrency = car && !odometer ? (car.ownerCurrency ?? DEFAULT_CURRENCY) : null;
    const seenScale = seenCurrency ? minorUnitScale(seenCurrency) : 0;
    const direct = seenCurrency
      ? await repos().expenses.createIfCurrency(row(seenScale), seenCurrency, DEFAULT_CURRENCY)
      : null;
    ({ result: createdExpense, scale } = direct
      ? { result: direct, scale: seenScale }
      : await repos().preferences.writeAtCurrentScale(ownerId, (atScale) =>
          repos().expenses.createIdempotent(row(atScale), odometer)
        ));
  } catch (error) {
    const { clientId } = expenseData;
    if (!clientId) throw error;
    const replay = await repos().preferences.writeAtCurrentScale(ownerId, () =>
      repos().expenses.findReplay(clientId, ownerId, expenseData.vehicleId)
    );
    if (!replay.result) throw error;
    createdExpense = replay.result;
    scale = replay.scale;
  }
  assertMayTouchFinancialExpense(writesFinancials(access), createdExpense.sourceType);

  if (createdExpense.mileage != null) {
    await reminderTriggerService.recheckMileageReminders(
      ownerId,
      createdExpense.vehicleId,
      timeZone
    );
  }

  return c.json(
    {
      success: true,
      data: rowView(c, createdExpense, scale),
      message: 'Expense created successfully',
    },
    201
  );
});

routes.get('/', zValidator('query', expenseQuerySchema), authorize(fromQueryVehicle), async (c) => {
  const user = c.get('user');
  const query = c.req.valid('query');

  const scope = await resolveExpenseReadScope(query.vehicleId, user.id, c);
  const scale = await moneyScaleAtCheck(c, scope.userId, query.vehicleId);
  const { data, totalCount } = await repos().expenses.findPaginated({
    ...scope,
    vehicleId: query.vehicleId,
    category: query.category,
    startDate: query.startDate,
    endDate: query.endDate,
    timeZone: query.timeZone,
    ...plainDayFilters(c.req.query('startDate'), c.req.query('endDate')),
    tags: query.tags,
    search: query.search,
    moneyScale: scale,
    sortBy: query.sortBy,
    sortDir: query.sortDir,
    limit: query.limit,
    offset: query.offset,
  });

  const { limit, offset } = clampPagination(query);

  const rows = data.map((expense) =>
    query.vehicleId
      ? rowView(c, expense, scale)
      : withActions(expenseToApi(expense, scale), ownRowActions(c))
  );
  return c.json(buildPaginatedResponse(rows, totalCount, limit, offset));
});

routes.get(
  '/monthly-totals',
  zValidator('query', expenseQuerySchema),
  authorize(fromQueryVehicle),
  async (c) => {
    const user = c.get('user');
    const query = c.req.valid('query');

    const scope = await resolveExpenseReadScope(query.vehicleId, user.id, c);
    const scale = await repos().preferences.moneyScale(scope.userId);
    const months = await repos().expenses.getMonthlyTotals({
      ...scope,
      vehicleId: query.vehicleId,
      category: query.category,
      startDate: query.startDate,
      endDate: query.endDate,
      timeZone: query.timeZone,
      ...plainDayFilters(c.req.query('startDate'), c.req.query('endDate')),
      tags: query.tags,
      search: query.search,
      moneyScale: scale,
    });

    return c.json({
      success: true,
      data: months.map((m) => ({ ...m, amount: m.amount / scale })),
    });
  }
);

routes.get(
  '/:id',
  zValidator('param', commonSchemas.idParam),
  authorize(fromExpense),
  async (c) => {
    const { id } = c.req.valid('param');
    const expense = await storedExpense(c, id);
    if (!expense) throw new NotFoundError('Expense');
    const access = await vehicleAccess(c, expense.vehicleId);
    assertMaySeeExpense(seesFinancials(access), expense);
    return c.json({
      success: true,
      data: rowView(c, expense, await repos().preferences.moneyScale(expense.userId)),
    });
  }
);

async function scaleOf(currency: string | null, ownerId: string): Promise<number> {
  return currency ? minorUnitScale(currency) : repos().preferences.moneyScale(ownerId);
}

function editedFuelFields(update: Partial<NewExpense>, existing: Expense) {
  const pick = <K extends 'category' | 'mileage' | 'volume' | 'fuelType'>(key: K) =>
    update[key] !== undefined ? (update[key] as Expense[K]) : existing[key];
  return {
    category: pick('category'),
    mileage: pick('mileage'),
    volume: pick('volume'),
    fuelType: pick('fuelType'),
  };
}

function oneStatementEdit(
  existing: Expense,
  edit: {
    odometer: OdometerCheck | null;
    expectedUpdatedAt: Date | undefined;
    currency: string | null;
  }
): {
  updatedAt: Date | null;
  ownerId: string;
  currency: string;
  fallbackCurrency: string;
} | null {
  const { odometer, expectedUpdatedAt, currency } = edit;
  if (currency === null || odometer !== null || existing.groupId !== null) return null;
  if (expectedUpdatedAt && expectedUpdatedAt.getTime() !== existing.updatedAt?.getTime()) {
    return null;
  }
  return {
    updatedAt: existing.updatedAt,
    ownerId: existing.userId,
    currency,
    fallbackCurrency: DEFAULT_CURRENCY,
  };
}

async function payerChange(
  c: Context,
  existing: Expense,
  vehicleId: string | undefined,
  requested: string | null | undefined
): Promise<{ paidByDriverId?: string | null }> {
  const target = vehicleId ?? existing.vehicleId;
  const movedCar = target !== existing.vehicleId;
  if (movedCar) await assertMayClearDriver(c, existing.vehicleId, existing.paidByDriverId);
  const paidBy = await attributedDriver(
    c,
    target,
    requested,
    movedCar ? null : existing.paidByDriverId
  );
  if (paidBy !== undefined) return { paidByDriverId: paidBy };
  return movedCar ? { paidByDriverId: null } : {};
}

routes.put(
  '/:id',
  zValidator('param', commonSchemas.idParam),
  zValidator('json', updateExpenseSchema),
  authorize(fromExpense),
  async (c) => {
    const { id } = c.req.valid('param');
    const { timeZone, expectedUpdatedAt, ...body } = c.req.valid('json');

    const existingExpense = await storedExpense(c, id);
    if (!existingExpense) throw new NotFoundError('Expense');
    const currency = currencyAtCheck(c, existingExpense.userId, existingExpense.vehicleId);
    const scale = await scaleOf(currency, existingExpense.userId);
    const updateData = expenseFromApi(body, scale);
    const access = await vehicleAccess(c, existingExpense.vehicleId);
    assertMaySeeExpense(writesFinancials(access), existingExpense);
    assertMayTouchFinancialExpense(
      writesFinancials(access),
      existingExpense.sourceType,
      updateData.sourceType
    );
    assertSingleExpenseEditAllowed(updateData, existingExpense);
    if (
      updateData.sourceType === null &&
      existingExpense.sourceType !== null &&
      existingExpense.sourceType !== 'financing'
    ) {
      throw new ValidationError('Only a financing link can be removed from an expense');
    }

    if (updateData.vehicleId && updateData.vehicleId !== existingExpense.vehicleId) {
      await loadResolver(c, [vehicleResource(updateData.vehicleId)]);
      requireCan(c, 'vehicle.expense.write', vehicleResource(updateData.vehicleId));
      const target = await vehicleAccess(c, updateData.vehicleId);
      if (target.ownerId !== existingExpense.userId) {
        throw new ValidationError('Cannot move an expense to a vehicle owned by a different user');
      }
    }

    await assertFinancingSourceValid(
      updateData.sourceType,
      updateData.sourceId,
      updateData.vehicleId ?? existingExpense.vehicleId
    );

    const {
      category: finalCategory,
      mileage: finalMileage,
      volume: finalVolume,
      fuelType: finalFuelType,
    } = editedFuelFields(updateData, existingExpense);

    validateFuelExpenseData(finalCategory, finalMileage, finalVolume, finalFuelType);

    const { paidByDriverId: requestedPayer, ...withPoint } = updateData;
    const { coordinates, rest: withoutPayer } = splitCoordinates(withPoint, POINT_KEYS);
    const payer = await payerChange(c, existingExpense, updateData.vehicleId, requestedPayer);
    const normalizedUpdate = {
      ...clearFuelFieldsIfNotFuel({ ...withoutPayer, ...payer }, finalCategory, finalFuelType),
      ...storedCoordinates(
        c.get('user').id,
        authoredCoordinates(existingExpense, c.get('user').id, coordinates)
      ),
    };
    const odometer = await editedOdometerCheck(existingExpense, {
      vehicleId: updateData.vehicleId ?? existingExpense.vehicleId,
      date: updateData.date ?? existingExpense.date,
      mileage: finalMileage,
      timeZone,
    });

    const seen = oneStatementEdit(existingExpense, { odometer, expectedUpdatedAt, currency });
    const updatedExpense =
      (seen && (await repos().expenses.updateIfUnchanged(id, normalizedUpdate, seen))) ||
      (await repos().preferences.writeAtScale(existingExpense.userId, scale, () =>
        repos().expenses.update(
          id,
          normalizedUpdate,
          odometer,
          expectedUpdatedAt,
          existingExpense.userId
        )
      ));

    if (updatedExpense.mileage != null) {
      await reminderTriggerService.recheckMileageReminders(
        existingExpense.userId,
        updatedExpense.vehicleId,
        timeZone
      );
    }

    return c.json({
      success: true,
      data: rowView(c, updatedExpense, scale),
      message: 'Expense updated successfully',
    });
  }
);

routes.delete(
  '/:id',
  zValidator('param', commonSchemas.idParam),
  zValidator('query', z.object({ expectedUpdatedAt: expectedUpdatedAtSchema })),
  authorize(fromExpense),
  async (c) => {
    const { id } = c.req.valid('param');
    const { expectedUpdatedAt } = c.req.valid('query');

    const existingExpense = await storedExpense(c, id);
    if (!existingExpense) throw new NotFoundError('Expense');
    const access = await vehicleAccess(c, existingExpense.vehicleId);
    assertMaySeeExpense(writesFinancials(access), existingExpense);
    assertMayTouchFinancialExpense(writesFinancials(access), existingExpense.sourceType);
    if (existingExpense.groupId) {
      throw new ValidationError(
        "This expense is part of a split. Delete the whole split instead of one vehicle's share."
      );
    }

    const guard = { ownerId: access.ownerId, vehicleId: existingExpense.vehicleId };
    await repos().expenses.delete(id, { ...guard, expectedUpdatedAt }, (gone) =>
      deleteStoredPhotoObjects(gone.refs, access.ownerId, gone.providers)
    );
    return c.json({ success: true, message: 'Expense deleted successfully' });
  }
);

export { routes };
