import { format, parse, parseISO } from "date-fns";

const dollars = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

export function money(cents: number): string {
  return dollars.format(cents / 100);
}

export function day(timestamp: string): string {
  return format(parseISO(timestamp), "EEE MMM d, yyyy");
}

export function dayAndTime(timestamp: string): string {
  return format(parseISO(timestamp), "EEE MMM d, yyyy h:mm a");
}

export function timeOfDay(time: string): string {
  return format(parse(time, "HH:mm", new Date()), "h:mm a");
}

export function month(yearMonth: string): string {
  return format(parse(yearMonth, "yyyy-MM", new Date()), "MMM yyyy");
}

export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
