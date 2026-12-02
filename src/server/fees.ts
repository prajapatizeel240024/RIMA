import { differenceInCalendarDays } from "date-fns";

export function daysLate(dueAt: Date, checkedInAt: Date): number {
  if (checkedInAt <= dueAt) return 0;
  return differenceInCalendarDays(checkedInAt, dueAt);
}

export function lateFeeCents(dueAt: Date, checkedInAt: Date, dailyRateCents: number): number {
  return daysLate(dueAt, checkedInAt) * dailyRateCents;
}
