import type { TripTotal } from '../api/trips/repository';
import { TRIP_PURPOSES, type TripPurpose } from '../api/trips/validation';

export type DistanceByPurpose = Record<TripPurpose, number>;

export interface TripSummary {
  tripCount: number;
  totalDistance: number;
  distanceByPurpose: DistanceByPurpose;
  averageTripDistance: number;
  businessDistance: number;
  businessMileageValue: number;
  rate: number;
}

export type SummaryTotal = Pick<TripTotal, 'purpose' | 'trips' | 'distance'>;

function zeroDistanceByPurpose(): DistanceByPurpose {
  return Object.fromEntries(TRIP_PURPOSES.map((p) => [p, 0])) as DistanceByPurpose;
}

export function buildTripSummary<T extends SummaryTotal>(
  totals: readonly T[],
  rate = 0,
  toUserDistance: (distance: number, total: T) => number = (distance) => distance
): TripSummary {
  const distanceByPurpose = zeroDistanceByPurpose();
  let totalDistance = 0;
  let tripCount = 0;

  for (const total of totals) {
    const distance = toUserDistance(total.distance, total);
    totalDistance += distance;
    tripCount += total.trips;
    const purpose: TripPurpose = (TRIP_PURPOSES as readonly string[]).includes(total.purpose)
      ? (total.purpose as TripPurpose)
      : 'other';
    distanceByPurpose[purpose] += distance;
  }

  const businessDistance = distanceByPurpose.business;

  return {
    tripCount,
    totalDistance,
    distanceByPurpose,
    averageTripDistance: tripCount > 0 ? totalDistance / tripCount : 0,
    businessDistance,
    businessMileageValue: businessDistance * rate,
    rate,
  };
}
