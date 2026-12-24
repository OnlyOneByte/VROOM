import { zonedDayWindow } from '../../utils/time-zone';

// Shared with trips: changing this window breaks trip/odometer dedup.
export function localDayWindow(
  recordedAt: Date,
  timeZone?: string
): { dayStart: Date; nextDay: Date } {
  if (timeZone) return zonedDayWindow(recordedAt, timeZone);
  const dayStart = new Date(recordedAt.getFullYear(), recordedAt.getMonth(), recordedAt.getDate());
  const nextDay = new Date(dayStart);
  nextDay.setDate(nextDay.getDate() + 1);
  return { dayStart, nextDay };
}
