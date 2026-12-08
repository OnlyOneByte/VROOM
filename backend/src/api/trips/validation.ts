import { z } from 'zod';
import { CONFIG } from '../../config';
import { CHECKIN_KINDS } from '../../db/types';
import { isValidTimeZone } from '../../utils/time-zone';
import {
  dateInput,
  MAX_ODOMETER_READING,
  noonAnchoredDateIsNotInTheFuture,
  ODOMETER_TOO_HIGH_MESSAGE,
  WHOLE_DISTANCE_MESSAGE,
} from '../../utils/validation';
import { latE6Schema, lngE6Schema, PAIR_MESSAGE, pairIsComplete } from '../location/point';

// The trip summary buckets distance by these values: a new purpose needs a bucket there too.
export const TRIP_PURPOSES = ['business', 'personal', 'commute', 'other'] as const;
export type TripPurpose = (typeof TRIP_PURPOSES)[number];

const startEndRefine = (data: { startOdometer?: number; endOdometer?: number }): boolean =>
  data.startOdometer === undefined ||
  data.endOdometer === undefined ||
  data.endOdometer >= data.startOdometer;

const REFINE_MSG = {
  message: 'endOdometer must be greater than or equal to startOdometer',
  path: ['endOdometer'],
};

const FUTURE_MSG = { message: 'tripDate cannot be in the future' };

const tripPointFields = {
  startLatE6: latE6Schema.nullish(),
  startLngE6: lngE6Schema.nullish(),
  endLatE6: latE6Schema.nullish(),
  endLngE6: lngE6Schema.nullish(),
};

type TripPoints = { [K in keyof typeof tripPointFields]?: number | null };

const pointsRefine = (data: TripPoints): boolean =>
  pairIsComplete({ lat: data.startLatE6, lng: data.startLngE6 }) &&
  pairIsComplete({ lat: data.endLatE6, lng: data.endLngE6 });

const POINTS_MSG = { message: PAIR_MESSAGE, path: ['startLatE6'] };

const bothEndsRefine = (data: TripPoints): boolean => {
  const sent = Object.keys(tripPointFields).filter(
    (key) => data[key as keyof TripPoints] !== undefined
  );
  return sent.length === 0 || sent.length === 4;
};

const BOTH_ENDS_MSG = {
  message: 'Send the start and end points together when changing either',
  path: ['startLatE6'],
};

const tripOdometer = (field: string) =>
  z
    .number()
    .int(WHOLE_DISTANCE_MESSAGE)
    .min(0, `${field} must be a non-negative integer`)
    .max(MAX_ODOMETER_READING, ODOMETER_TOO_HIGH_MESSAGE);

export const tripTimeZoneSchema = z
  .string()
  .max(64)
  .refine(isValidTimeZone, 'Unknown time zone')
  .optional();

// Zod refined schemas cannot be .extend()ed, so vehicleId is declared here; the route checks ownership.
export const createTripSchema = z
  .object({
    vehicleId: z.string().min(1, 'vehicleId is required'),
    startOdometer: tripOdometer('startOdometer'),
    endOdometer: tripOdometer('endOdometer'),
    purpose: z.enum(TRIP_PURPOSES),
    tripDate: dateInput.refine(noonAnchoredDateIsNotInTheFuture, FUTURE_MSG),
    startLocation: z.string().max(200).optional(),
    endLocation: z.string().max(200).optional(),
    note: z.string().max(CONFIG.validation.trip.noteMaxLength).optional(),
    driverId: z.string().min(1).max(64).nullish(),
    timeZone: tripTimeZoneSchema,
    ...tripPointFields,
  })
  .refine(startEndRefine, REFINE_MSG)
  .refine(pointsRefine, POINTS_MSG);

const CLOCK_SKEW_MS = 5 * 60 * 1000;
export const MAX_GPS_DISTANCE_M = 100_000_000;

const momentSchema = dateInput.refine((date) => date.getTime() <= Date.now() + CLOCK_SKEW_MS, {
  message: 'Time cannot be in the future',
});

export const startDraftSchema = z
  .object({
    vehicleId: z.string().min(1, 'vehicleId is required'),
    startOdometer: tripOdometer('startOdometer'),
    purpose: z.enum(TRIP_PURPOSES),
    driverId: z.string().min(1).max(64).nullish(),
    note: z.string().max(CONFIG.validation.trip.noteMaxLength).optional(),
    startLocation: z.string().max(200).optional(),
    startLatE6: latE6Schema.optional(),
    startLngE6: lngE6Schema.optional(),
    startedAt: momentSchema.optional(),
    clientId: z.string().min(1).max(64).optional(),
  })
  .strict()
  .refine((data) => pairIsComplete({ lat: data.startLatE6, lng: data.startLngE6 }), POINTS_MSG);

export const endDraftSchema = z
  .object({
    vehicleId: z.string().min(1, 'vehicleId is required'),
    endOdometer: tripOdometer('endOdometer'),
    tripDate: dateInput.refine(noonAnchoredDateIsNotInTheFuture, FUTURE_MSG),
    endLocation: z.string().max(200).optional(),
    note: z.string().max(CONFIG.validation.trip.noteMaxLength).optional(),
    endLatE6: latE6Schema.optional(),
    endLngE6: lngE6Schema.optional(),
    endedAt: momentSchema.optional(),
    gpsDistanceM: z.number().int().min(0).max(MAX_GPS_DISTANCE_M).optional(),
    timeZone: tripTimeZoneSchema,
  })
  .strict()
  .refine((data) => pairIsComplete({ lat: data.endLatE6, lng: data.endLngE6 }), {
    message: PAIR_MESSAGE,
    path: ['endLatE6'],
  });

export const draftVehicleQuerySchema = z.object({ vehicleId: z.string().min(1) });

export const MAX_CHECKINS_PER_REQUEST = 200;

const checkinPointSchema = z
  .object({
    recordedAt: momentSchema,
    latE6: latE6Schema,
    lngE6: lngE6Schema,
    accuracyM: z.number().int().min(0).max(10_000).optional(),
    kind: z.enum(CHECKIN_KINDS),
    label: z.string().max(200).optional(),
    note: z.string().max(CONFIG.validation.trip.noteMaxLength).optional(),
    clientId: z.string().min(1).max(64).optional(),
  })
  .strict();

export const addCheckinsSchema = z
  .object({
    vehicleId: z.string().min(1, 'vehicleId is required'),
    points: z.array(checkinPointSchema).min(1).max(MAX_CHECKINS_PER_REQUEST),
  })
  .strict();

export const updateTripSchema = z
  .object({
    startOdometer: tripOdometer('startOdometer').optional(),
    endOdometer: tripOdometer('endOdometer').optional(),
    purpose: z.enum(TRIP_PURPOSES).optional(),
    tripDate: dateInput.refine(noonAnchoredDateIsNotInTheFuture, FUTURE_MSG).optional(),
    startLocation: z.string().max(200).nullish(),
    endLocation: z.string().max(200).nullish(),
    note: z.string().max(CONFIG.validation.trip.noteMaxLength).nullish(),
    driverId: z.string().min(1).max(64).nullish(),
    timeZone: tripTimeZoneSchema,
    ...tripPointFields,
  })
  .refine(startEndRefine, REFINE_MSG)
  .refine(pointsRefine, POINTS_MSG)
  .refine(bothEndsRefine, BOTH_ENDS_MSG);
