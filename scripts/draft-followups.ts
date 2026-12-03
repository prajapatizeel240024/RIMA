// Draft follow-up emails for every customer with overdue tools, at every shop. Run it once a day, early:
//
//   npm run followups:draft
//
// Nothing is sent: the drafts wait on each shop's Follow-ups page for a staff member. A customer gets at most
// one draft per FOLLOW_UP_EVERY_DAYS (default 3), so running it more often is harmless.
import { now } from "../src/server/clock";
import { assistantEnabled } from "../src/server/config";
import { db, pool } from "../src/server/db";
import { draftFollowUps } from "../src/server/followups";

if (!assistantEnabled) {
  console.error("ANTHROPIC_API_KEY is not set; the follow-up agent needs the model. See .env.example.");
  process.exit(1);
}

try {
  const report = await draftFollowUps(db, now());
  for (const { customer, followUpId } of report.drafted) console.log(`  drafted  ${customer} (follow-up ${followUpId})`);
  for (const { customer, why } of report.waiting) console.log(`  waiting  ${customer}: ${why}`);
  for (const { customer, error } of report.failed) console.log(`  FAILED   ${customer}: ${error}`);
  console.log(`\n${report.drafted.length} drafted, ${report.waiting.length} not due, ${report.failed.length} failed.`);
} finally {
  await pool.end();
}
