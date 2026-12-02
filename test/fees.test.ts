import { expect, test } from "vitest";
import { daysLate, lateFeeCents } from "../src/server/fees";

const RATE = 4800;
const dueFriday = new Date(2026, 5, 5, 18, 0);
const dueSaturday = new Date(2026, 5, 6, 18, 0);

test("no fee when the tool comes back before the due date", () => {
  expect(lateFeeCents(dueFriday, new Date(2026, 5, 4, 16, 30), RATE)).toBe(0);
});

test("no fee when the tool comes back on the due date before closing", () => {
  expect(lateFeeCents(dueFriday, new Date(2026, 5, 5, 17, 59), RATE)).toBe(0);
  expect(lateFeeCents(dueFriday, new Date(2026, 5, 5, 18, 0), RATE)).toBe(0);
});

test("one day's rate when the tool comes back the next day", () => {
  expect(lateFeeCents(dueFriday, new Date(2026, 5, 6, 7, 5), RATE)).toBe(RATE);
  expect(lateFeeCents(dueFriday, new Date(2026, 5, 6, 17, 45), RATE)).toBe(RATE);
});

test("the daily rate is charged for each calendar day after the due date", () => {
  expect(daysLate(new Date(2026, 5, 2, 18, 0), new Date(2026, 5, 5, 10, 0))).toBe(3);
  expect(lateFeeCents(new Date(2026, 5, 2, 18, 0), new Date(2026, 5, 5, 10, 0), RATE)).toBe(3 * RATE);
});

test("Sunday counts: due Saturday and back on Monday is two days", () => {
  expect(lateFeeCents(dueSaturday, new Date(2026, 5, 8, 9, 15), RATE)).toBe(2 * RATE);
});

test("days are counted across the end of a month", () => {
  expect(daysLate(new Date(2026, 5, 30, 18, 0), new Date(2026, 6, 2, 8, 0))).toBe(2);
});
