import { format, isValid, parse } from "date-fns";

const DATE = "yyyy-MM-dd";
const TIMESTAMP = "yyyy-MM-dd'T'HH:mm:ss";

function parseExact(value: string, shape: RegExp, layout: string): Date | null {
  if (!shape.test(value)) return null;
  const date = parse(value, layout, new Date());
  return isValid(date) ? date : null;
}

export function parseDate(value: string): Date | null {
  return parseExact(value, /^\d{4}-\d{2}-\d{2}$/, DATE);
}

export function parseTimestamp(value: string): Date | null {
  return parseExact(value, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/, TIMESTAMP);
}

export function toDateValue(date: Date): string {
  return format(date, DATE);
}

export function toTimestamp(date: Date): string {
  return format(date, TIMESTAMP);
}
