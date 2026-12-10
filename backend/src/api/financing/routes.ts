import { createInsertSchema } from 'drizzle-zod';
import { Hono } from 'hono';
import { z } from 'zod';
import { type AppContext, repos } from '../../app-context';
import { CONFIG } from '../../config';
import { vehicleFinancing } from '../../db/schema';
import { ForbiddenError, NotFoundError } from '../../errors';
import { changeTracker, requireAuth } from '../../middleware';
import { authorize, type ResourceOf, vehicleParam } from '../../permissions/authorize';
import { carAtCheck, requestResolver } from '../../permissions/grants';
import { schemaMessage } from '../../utils/coded-messages';
import {
  boundedDollarsToCents,
  financingFromApi,
  financingWithBalanceToApi,
  minorUnitScale,
  parsedToMinor,
} from '../../utils/money';
import { isValidTimeZone } from '../../utils/time-zone';
import {
  commonSchemas,
  dateInput,
  MAX_ODOMETER_READING,
  WHOLE_DISTANCE_MESSAGE,
  zValidator,
} from '../../utils/validation';
import { currencyAtCheck } from '../settings/money-scale';
import { deactivateFinancing } from './hooks';
import { INTEREST_METHODS, withComputedBalance } from './repository';

const routes = new Hono();

const FINANCING_TYPES = ['loan', 'lease', 'own'] as const;
const PAYMENT_FREQUENCIES = ['monthly', 'bi-weekly', 'weekly', 'custom'] as const;

const fin = CONFIG.validation.financing;
const MILEAGE_LIMIT_TOO_HIGH_MESSAGE = schemaMessage('MILEAGE_LIMIT_TOO_HIGH', {
  max: MAX_ODOMETER_READING,
});

const paymentAmountSchema = boundedDollarsToCents(
  'Payment amount',
  CONFIG.validation.expense.maxAmount,
  (n) => n.min(0.01, 'Payment amount must be greater than 0')
);

const baseFinancingSchema = createInsertSchema(vehicleFinancing, {
  financingType: z.enum(FINANCING_TYPES).optional(),
  paymentFrequency: z.enum(PAYMENT_FREQUENCIES).optional(),
  provider: z
    .string()
    .min(1, 'Provider is required')
    .max(
      CONFIG.validation.financing.providerMaxLength,
      `Provider must be ${CONFIG.validation.financing.providerMaxLength} characters or less`
    ),
  originalAmount: boundedDollarsToCents('Original amount', fin.maxOriginalAmount, (n) =>
    n.min(0.01, 'Original amount must be greater than 0')
  ),
  apr: z
    .number()
    .min(0, 'APR cannot be negative')
    .max(
      CONFIG.validation.financing.maxApr,
      `APR cannot exceed ${CONFIG.validation.financing.maxApr}%`
    )
    .optional(),
  termMonths: z
    .number()
    .int()
    .min(1, 'Term must be at least 1 month')
    .max(
      CONFIG.validation.financing.maxTermMonths,
      `Term cannot exceed ${CONFIG.validation.financing.maxTermMonths} months`
    ),
  startDate: dateInput,
  paymentAmount: paymentAmountSchema,
  paymentDayOfMonth: z
    .number()
    .int()
    .min(CONFIG.validation.financing.minDayOfMonth)
    .max(CONFIG.validation.financing.maxDayOfMonth)
    .optional(),
  paymentDayOfWeek: z
    .number()
    .int()
    .min(CONFIG.validation.financing.minDayOfWeek)
    .max(CONFIG.validation.financing.maxDayOfWeek)
    .optional(),
  residualValue: boundedDollarsToCents('Residual value', fin.maxResidualValue, (n) =>
    n.min(0)
  ).optional(),
  mileageLimit: z
    .number()
    .int(WHOLE_DISTANCE_MESSAGE)
    .min(0)
    .max(MAX_ODOMETER_READING, MILEAGE_LIMIT_TOO_HIGH_MESSAGE)
    .optional(),
  excessMileageFee: boundedDollarsToCents('Excess mileage fee', fin.maxExcessMileageFee, (n) =>
    n.min(0)
  ).optional(),
  interestMethod: z.enum(INTEREST_METHODS).optional(),
  firstPaymentDate: dateInput.optional(),
});

const createFinancingSchema = baseFinancingSchema.omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

const vehicleFinancingBodySchema = createFinancingSchema.omit({ vehicleId: true });

const timeZoneQuerySchema = z.object({
  timeZone: z.string().max(64).refine(isValidTimeZone, 'Unknown time zone').optional(),
});

const financingParamsSchema = z.object({
  financingId: z.string().min(1, 'Financing ID is required'),
});

const fromFinancing: ResourceOf = async (c) => {
  const financing = await repos().financing.findById(c.req.param('financingId') ?? '');
  if (!financing) throw new NotFoundError('Financing');
  return { kind: 'vehicle', vehicleId: financing.vehicleId };
};

async function financingOwner(financingId: string): Promise<string> {
  const financing = await repos().financing.findById(financingId);
  if (!financing) throw new NotFoundError('Financing');
  const owner = await repos().vehicles.findById(financing.vehicleId);
  if (!owner) throw new NotFoundError('Financing');
  return owner.userId;
}

routes.use('*', requireAuth);
routes.use('*', changeTracker);

function replacementFields(financingData: z.infer<typeof vehicleFinancingBodySchema>) {
  // update() skips undefined keys, so every reset field must be set to null explicitly.
  return {
    ...financingData,
    apr: financingData.apr ?? null,
    paymentDayOfMonth: financingData.paymentDayOfMonth ?? null,
    paymentDayOfWeek: financingData.paymentDayOfWeek ?? null,
    residualValue: financingData.residualValue ?? null,
    mileageLimit: financingData.mileageLimit ?? null,
    excessMileageFee: financingData.excessMileageFee ?? null,
    interestMethod: financingData.interestMethod ?? 'monthly',
    firstPaymentDate: financingData.firstPaymentDate ?? null,
    isActive: true,
    endDate: null,
  };
}

async function enrichWithBalance(
  financing: NonNullable<Awaited<ReturnType<AppContext['repos']['financing']['findByVehicleId']>>>,
  timeZone?: string
) {
  const computedBalance = await repos().financing.computeBalance(financing.id, timeZone);
  return withComputedBalance(financing, computedBalance);
}

async function financingRowToApi<T extends { vehicleId: string }>(row: T): Promise<T> {
  const vehicle = await repos().vehicles.findById(row.vehicleId);
  if (!vehicle) throw new NotFoundError('Financing');
  return financingWithBalanceToApi(row, await repos().preferences.moneyScale(vehicle.userId));
}

routes.get(
  '/vehicles/:vehicleId/financing',
  zValidator('param', commonSchemas.vehicleIdParam),
  zValidator('query', timeZoneQuerySchema),
  authorize(vehicleParam('vehicleId')),
  async (c) => {
    const { vehicleId } = c.req.valid('param');
    const { timeZone } = c.req.valid('query');

    const financingData = await repos().financing.findByVehicleId(vehicleId);
    if (!financingData) {
      return c.json({
        success: true,
        data: null,
        message: 'No financing found for this vehicle',
      });
    }

    const enriched = await enrichWithBalance(financingData, timeZone);
    return c.json({ success: true, data: await financingRowToApi(enriched) });
  }
);

routes.post(
  '/vehicles/:vehicleId/financing',
  zValidator('param', commonSchemas.vehicleIdParam),
  zValidator('json', vehicleFinancingBodySchema),
  authorize(vehicleParam('vehicleId')),
  async (c) => {
    const { vehicleId } = c.req.valid('param');
    const vehicle =
      carAtCheck(c, vehicleId)?.vehicle ?? (await repos().vehicles.findById(vehicleId));
    if (!vehicle) throw new NotFoundError('Vehicle');
    const ownerId = vehicle.userId;
    const currency = currencyAtCheck(c, ownerId, vehicleId);
    const scale = currency
      ? minorUnitScale(currency)
      : await repos().preferences.moneyScale(ownerId);
    const financingData = financingFromApi(c.req.valid('json'), scale);

    const existingFinancing = await repos().financing.findByVehicleId(vehicleId);

    if (existingFinancing) {
      const reset = replacementFields(financingData);
      const updatedFinancing =
        (currency &&
          (await repos().financing.updateIfCurrency(
            existingFinancing.id,
            reset,
            ownerId,
            currency
          ))) ||
        (await repos().preferences.writeAtScale(ownerId, scale, () =>
          repos().financing.update(existingFinancing.id, reset)
        ));
      return c.json({
        success: true,
        data: financingWithBalanceToApi(updatedFinancing, scale),
        message: 'Financing updated successfully',
      });
    }

    const values = { ...financingData, vehicleId };
    const createdFinancing =
      (currency && (await repos().financing.createIfCurrency(values, ownerId, currency))) ||
      (await repos().preferences.writeAtScale(ownerId, scale, () =>
        repos().financing.create(values)
      ));
    return c.json(
      {
        success: true,
        data: financingWithBalanceToApi(createdFinancing, scale),
        message: 'Financing created successfully',
      },
      201
    );
  }
);

routes.patch(
  '/:financingId/payment-amount',
  zValidator('param', financingParamsSchema),
  zValidator(
    'json',
    z.object({
      paymentAmount: paymentAmountSchema,
    })
  ),
  authorize(fromFinancing),
  async (c) => {
    const { financingId } = c.req.valid('param');
    const { paymentAmount } = c.req.valid('json');
    const ownerId = await financingOwner(financingId);
    const scale = await repos().preferences.moneyScale(ownerId);

    const updated = await repos().preferences.writeAtScale(ownerId, scale, () =>
      repos().financing.update(financingId, {
        paymentAmount: parsedToMinor(paymentAmount, scale),
        updatedAt: new Date(),
      })
    );
    return c.json({
      success: true,
      data: await financingRowToApi(updated),
      message: 'Payment amount updated successfully',
    });
  }
);

routes.get(
  '/:financingId/payments',
  zValidator('param', financingParamsSchema),
  zValidator('query', timeZoneQuerySchema),
  authorize(fromFinancing),
  async (c) => {
    const { financingId } = c.req.valid('param');
    const { timeZone } = c.req.valid('query');
    const financing = await repos().financing.findById(financingId);
    const vehicle = financing ? await repos().vehicles.findById(financing.vehicleId) : null;
    if (!financing || !vehicle) throw new NotFoundError('Financing');
    const car = { kind: 'vehicle' as const, vehicleId: vehicle.id };
    if (!requestResolver(c).can('vehicle.expense.read', car).allow) throw new ForbiddenError();

    const scale = await repos().preferences.moneyScale(vehicle.userId);
    const schedule = await repos().financing.computeSchedule(financingId, timeZone);
    return c.json({
      success: true,
      data: schedule.map((entry) => ({
        expenseId: entry.payment.id,
        paymentNumber: entry.paymentNumber,
        principalAmount: entry.principalAmount / scale,
        interestAmount: entry.interestAmount / scale,
        remainingBalance: entry.remainingBalance / scale,
      })),
    });
  }
);

routes.put(
  '/:financingId/payoff',
  zValidator('param', financingParamsSchema),
  authorize(fromFinancing),
  async (c) => {
    const { financingId } = c.req.valid('param');

    const updated = await deactivateFinancing(financingId, await financingOwner(financingId));

    return c.json({
      success: true,
      data: await financingRowToApi(updated),
      message: 'Financing marked as paid off',
    });
  }
);

routes.delete(
  '/:financingId',
  zValidator('param', financingParamsSchema),
  authorize(fromFinancing),
  async (c) => {
    const { financingId } = c.req.valid('param');

    await deactivateFinancing(financingId, await financingOwner(financingId));

    return c.json({
      success: true,
      message: 'Financing marked as completed successfully',
    });
  }
);

export { routes };
