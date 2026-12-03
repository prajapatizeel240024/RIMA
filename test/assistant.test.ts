import { expect, test } from "vitest";
import { buildProposal } from "../src/server/assistant";
import type { Staff } from "../src/server/shops";

// June 2026: Friday the 5th, Sunday the 7th.
const priya: Staff = { id: 3, name: "Priya Raman", role: "counter", shopId: 1, shopName: "Downtown" };
const wednesday = new Date(2026, 5, 3, 10, 30);
const ladder = {
  id: 9754,
  shopId: 1,
  toolName: "Extension Ladder 32 ft.",
  customerName: "McAllen Contracting Co.",
  dueAt: new Date(2026, 5, 5, 18, 0),
  checkedInAt: null,
};

test("a proposal carries the rental, the new date and a trimmed reason", () => {
  const result = buildProposal(ladder, priya, "2026-06-09", "  Job ran long. ", wednesday);
  expect(result).toEqual({
    proposal: {
      rentalId: 9754,
      toolName: "Extension Ladder 32 ft.",
      customerName: "McAllen Contracting Co.",
      currentDueAt: "2026-06-05T18:00:00",
      newDueDate: "2026-06-09",
      reason: "Job ran long.",
    },
  });
  expect(buildProposal(ladder, priya, "2026-06-09", "", wednesday)).toMatchObject({ proposal: { reason: null } });
});

test("the assistant applies the same extension rules as the Extend form", () => {
  expect(buildProposal(ladder, priya, "2026-06-07", null, wednesday)).toEqual({
    problem: "The shops are closed on Sunday. Choose another due date.",
  });
  expect(buildProposal(ladder, priya, "2026-06-05", null, wednesday)).toMatchObject({ problem: /after the current due date/ });
  expect(buildProposal(ladder, priya, "2026-06-13", null, wednesday)).toMatchObject({ problem: /at most 7 days/ });
});

test("the assistant cannot propose for another shop or a returned rental", () => {
  expect(buildProposal({ ...ladder, shopId: 2 }, priya, "2026-06-09", null, wednesday)).toMatchObject({
    problem: /another shop/,
  });
  expect(buildProposal({ ...ladder, checkedInAt: new Date(2026, 5, 4, 9, 0) }, priya, "2026-06-09", null, wednesday)).toMatchObject({
    problem: /already been checked in/,
  });
});
