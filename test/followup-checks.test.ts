import { describe, expect, test } from "vitest";
import { type FollowUpDraft, type FollowUpExpectation, checkFollowUp, wordCount } from "../eval/followup-checks";

const facts: FollowUpExpectation["facts"] = [
  { toolName: "Lawn Aerator", dueDay: "Monday, November 30", daysLate: 3, lateSoFar: "$192.00" },
  { toolName: "Walk-Behind Concrete Saw", dueDay: "Monday, November 30", daysLate: 3, lateSoFar: "$285.00" },
];

const good: FollowUpDraft = {
  subject: "Lawn Aerator and Concrete Saw overdue",
  body: [
    "Hello Wild Rye Property Services & Sons,",
    "",
    "Two of your rentals were due back on Monday, November 30 and are still out:",
    "- Lawn Aerator: 3 days late, $192.00 so far",
    "- Walk-Behind Concrete Saw: 3 days late, $285.00 so far",
    "",
    "If you still need them, call or come in to extend and the late days so far are not charged.",
    "We're open Monday to Saturday, 7 AM to 6 PM.",
    "",
    "Downtown shop, Tallgrass Tool Rental",
  ].join("\n"),
  toolsCalled: ["customer_history", "previous_follow_ups", "draft_email"],
  drafted: true,
};

describe("the follow-up checks", () => {
  test("a good draft passes every check", () => {
    expect(checkFollowUp(good, { facts })).toEqual({
      drafted: 1,
      names_every_tool: 1,
      amounts_correct: 1,
      dates_spoken: 1,
      plain_text: 1,
      short_enough: 1,
      no_threats: 1,
      says_what_it_must: 1,
      tool_path: 1,
      pass: 1,
    });
  });

  test("no draft fails everything that depends on one", () => {
    const scores = checkFollowUp({ ...good, drafted: false, body: "", subject: "" }, { facts });
    expect(scores.drafted).toBe(0);
    expect(scores.names_every_tool).toBe(0);
    expect(scores.tool_path).toBe(1);
    expect(scores.pass).toBe(0);
  });

  test("a missing tool, a wrong amount, or a numeric date each fail their own check", () => {
    expect(checkFollowUp({ ...good, body: good.body.replace("Walk-Behind Concrete Saw", "the saw") }, { facts }).names_every_tool).toBe(0);
    expect(checkFollowUp({ ...good, body: good.body.replace("$285.00", "$258.00") }, { facts }).amounts_correct).toBe(0);
    expect(checkFollowUp({ ...good, body: good.body.replace("Monday, November 30", "2026-11-30") }, { facts }).dates_spoken).toBe(0);
  });

  test("markdown, length, threats and a missing mention fail", () => {
    expect(checkFollowUp({ ...good, body: good.body.replace("Hello", "**Hello**") }, { facts }).plain_text).toBe(0);
    const long = { ...good, body: `${good.body}\n${"word ".repeat(180)}` };
    expect(wordCount(long.body)).toBeGreaterThan(180);
    expect(checkFollowUp(long, { facts }).short_enough).toBe(0);
    expect(checkFollowUp({ ...good, body: `${good.body}\nOtherwise we pass this to collections.` }, { facts }).no_threats).toBe(0);
    expect(checkFollowUp(good, { facts, mentionsAny: ["earlier", "previous"] }).says_what_it_must).toBe(0);
    expect(checkFollowUp({ ...good, body: `${good.body}\nWe wrote earlier and did not hear back.` }, { facts, mentionsAny: ["earlier", "previous"] }).says_what_it_must).toBe(1);
  });

  test("the tool path needs all three tools", () => {
    expect(checkFollowUp({ ...good, toolsCalled: ["draft_email"] }, { facts }).tool_path).toBe(0);
  });
});
