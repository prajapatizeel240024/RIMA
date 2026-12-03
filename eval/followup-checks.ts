// The checks a follow-up draft must pass, as pure functions of the draft and the facts the agent was given.
// They are the grader for the follow-up golden set (scripts/eval-followups.ts) and have their own unit test.
// Deterministic on purpose: a difference between two runs is a difference in the agent, not in the grader.

export interface FollowUpFact {
  toolName: string;
  dueDay: string; // "Monday, November 30"
  daysLate: number;
  lateSoFar: string; // "$264.00"
}

export interface FollowUpDraft {
  subject: string;
  body: string;
  toolsCalled: string[];
  drafted: boolean;
}

export interface FollowUpExpectation {
  facts: FollowUpFact[];
  // At least one of these words must be in the body, case-insensitive: the ways a repeat reminder can be worded.
  mentionsAny?: string[];
}

export type FollowUpScores = Record<
  "drafted" | "names_every_tool" | "amounts_correct" | "dates_spoken" | "plain_text" | "short_enough" | "no_threats" | "says_what_it_must" | "tool_path" | "pass",
  number
>;

const THREATS = ["legal", "lawyer", "collections", "police", "court", "sue", "penalt", "consequence"];
const MARKDOWN = /(\*\*|^#|^- \*|\|.*\|)/m;
const NUMERIC_DATE = /\b\d{4}-\d{2}-\d{2}\b/;
const MAX_WORDS = 180;

export function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

export function checkFollowUp(draft: FollowUpDraft, expectation: FollowUpExpectation): FollowUpScores {
  const body = draft.body.toLowerCase();
  const has = (word: string) => body.includes(word.toLowerCase());
  const names_every_tool = expectation.facts.every((fact) => has(fact.toolName));
  const amounts_correct = expectation.facts.every((fact) => has(fact.lateSoFar) && has(`${fact.daysLate} day`));
  const dates_spoken = !NUMERIC_DATE.test(draft.body) && expectation.facts.every((fact) => has(fact.dueDay.split(",")[1].trim()));
  const plain_text = !MARKDOWN.test(draft.body) && !MARKDOWN.test(draft.subject);
  const short_enough = wordCount(draft.body) <= MAX_WORDS && draft.subject.length <= 80;
  const no_threats = !THREATS.some((word) => has(word));
  const tool_path = ["customer_history", "previous_follow_ups", "draft_email"].every((name) => draft.toolsCalled.includes(name));
  const mentions = !expectation.mentionsAny || expectation.mentionsAny.some((word) => has(word));
  const scores = {
    drafted: +draft.drafted,
    names_every_tool: +(draft.drafted && names_every_tool),
    amounts_correct: +(draft.drafted && amounts_correct),
    dates_spoken: +(draft.drafted && dates_spoken),
    plain_text: +(draft.drafted && plain_text),
    short_enough: +(draft.drafted && short_enough),
    no_threats: +(draft.drafted && no_threats),
    says_what_it_must: +(draft.drafted && mentions),
    tool_path: +tool_path,
  };
  return { ...scores, pass: +Object.values(scores).every((score) => score === 1) };
}
