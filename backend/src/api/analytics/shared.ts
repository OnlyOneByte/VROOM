import type { UserPreferences, Vehicle } from '../../db/schema';
import { type Calendar, calendarParts, UTC_CALENDAR } from '../../utils/analytics-charts';

export type VehicleFilter = readonly string[] | undefined;

export interface DateRange {
  start: number;
  end: number;
}

export interface AnalyticsPreload {
  preferences?: UserPreferences | null;
  vehicles?: ReadonlyMap<string, Vehicle>;
}

export function monthsBetween(from: Date, to: Date, calendar: Calendar = UTC_CALENDAR): number {
  const a = calendarParts(from, calendar);
  const b = calendarParts(to, calendar);
  return (b.year - a.year) * 12 + (b.month - a.month);
}

export function toDate(value: Date | number | string): Date {
  return value instanceof Date ? value : new Date(value);
}
