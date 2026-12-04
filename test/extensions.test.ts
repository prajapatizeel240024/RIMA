import { expect, test } from "vitest";
import { MAX_EXTENSION_DAYS, MAX_RENTAL_DAYS, dueDateProblem, extensionProblem } from "../src/server/rentals";

// June 2026: Monday the 1st, Friday the 5th, Saturday the 6th, Sunday the 7th.
const checkedOutMonday = new Date(2026, 5, 1, 9, 0);
const dueFriday = new Date(2026, 5, 5, 18, 0);
const dueSaturday = new Date(2026, 5, 6, 18, 0);
// The customer calls on the Wednesday before the tool is due.
const wednesday = new Date(2026, 5, 3, 10, 30);

test("an extension moves the due date to a later day", () => {
  expect(extensionProblem("2026-06-06", dueFriday, wednesday)).toBeNull();
  expect(extensionProblem("2026-06-10", dueFriday, wednesday)).toBeNull();
});

test("an extension cannot keep or move back the due date", () => {
  expect(extensionProblem("2026-06-05", dueFriday, wednesday)).toMatch(/after the current due date/);
  expect(extensionProblem("2026-06-04", dueFriday, wednesday)).toMatch(/after the current due date/);
});

test("one extension adds at most a week to the due date", () => {
  expect(MAX_EXTENSION_DAYS).toBe(7);
  expect(extensionProblem("2026-06-12", dueFriday, wednesday)).toBeNull();
  expect(extensionProblem("2026-06-13", dueFriday, wednesday)).toMatch(/at most 7 days/);
});

test("when the rental is already overdue, the week is counted from today", () => {
  const twoWeeksLate = new Date(2026, 5, 19, 11, 0);
  expect(extensionProblem("2026-06-22", dueFriday, twoWeeksLate)).toBeNull();
  expect(extensionProblem("2026-06-26", dueFriday, twoWeeksLate)).toBeNull();
  expect(extensionProblem("2026-06-27", dueFriday, twoWeeksLate)).toMatch(/at most 7 days/);
});

test("an extension cannot end on a Sunday", () => {
  expect(extensionProblem("2026-06-07", dueFriday, wednesday)).toMatch(/closed on Sunday/);
  expect(extensionProblem("2026-06-07", dueSaturday, wednesday)).toMatch(/closed on Sunday/);
  expect(extensionProblem("2026-06-08", dueSaturday, wednesday)).toBeNull();
});

test("an extension needs a real date", () => {
  expect(extensionProblem("", dueFriday, wednesday)).toBe("Choose a new due date.");
  expect(extensionProblem("2026-06-31", dueFriday, wednesday)).toBe("Choose a new due date.");
});

test("the check-out rule is unchanged: 1 to 7 days, never a Sunday", () => {
  expect(MAX_RENTAL_DAYS).toBe(7);
  expect(dueDateProblem("2026-06-02", checkedOutMonday)).toBeNull();
  expect(dueDateProblem("2026-06-08", checkedOutMonday)).toBeNull();
  expect(dueDateProblem("2026-06-01", checkedOutMonday)).toMatch(/1 to 7 days/);
  expect(dueDateProblem("2026-06-09", checkedOutMonday)).toMatch(/1 to 7 days/);
  expect(dueDateProblem("2026-06-07", checkedOutMonday)).toMatch(/closed on Sunday/);
});

test("editing an extended rental may keep its due date, even past the week", () => {
  const extendedTo = new Date(2026, 5, 12, 18, 0);
  expect(dueDateProblem("2026-06-12", checkedOutMonday, extendedTo)).toBeNull();
});

test("once extended, an edit may keep the due date but not move it either way", () => {
  const extendedTo = new Date(2026, 5, 12, 18, 0);
  expect(dueDateProblem("2026-06-12", checkedOutMonday, extendedTo, true)).toBeNull();
  expect(dueDateProblem("2026-06-04", checkedOutMonday, extendedTo, true)).toMatch(/extending it again/);
  expect(dueDateProblem("2026-06-11", checkedOutMonday, extendedTo, true)).toMatch(/extending it again/);
  // A rental that was never extended keeps the ordinary edit rule.
  expect(dueDateProblem("2026-06-04", checkedOutMonday, dueFriday, false)).toBeNull();
});

test("editing cannot push the due date past the week; that is what extending is for", () => {
  const extendedTo = new Date(2026, 5, 12, 18, 0);
  expect(dueDateProblem("2026-06-13", checkedOutMonday, extendedTo)).toMatch(/extend the rental/);
  expect(dueDateProblem("2026-06-09", checkedOutMonday, dueFriday)).toMatch(/extend the rental/);
  expect(dueDateProblem("2026-06-04", checkedOutMonday, dueFriday)).toBeNull();
});
