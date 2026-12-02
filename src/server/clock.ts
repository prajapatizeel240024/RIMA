import { testClock } from "./config";
import { parseTimestamp } from "./dates";

const fixed = testClock === null ? null : parseTimestamp(testClock);
if (testClock !== null && fixed === null) {
  throw new Error("TEST_CLOCK must look like 2026-06-01T09:30:00");
}

export function now(): Date {
  return fixed ? new Date(fixed) : new Date();
}

export function requestTime(header: string | undefined): Date {
  const requested = fixed && header ? parseTimestamp(header) : null;
  return requested ?? now();
}
