import { db, pool } from "../src/server/db";
import { checkRecords, writeOwedRecords } from "../src/server/records";

// `npm run records:write` writes every owed record file; `npm run records:check` is the nightly check.
const command = process.argv[2];
if (command === "write") {
  const report = await writeOwedRecords(db);
  console.log(`Wrote ${report.written} record file${report.written === 1 ? "" : "s"}.`);
  for (const item of report.failed) console.error(`record ${item.id}: ${item.error}`);
  process.exitCode = report.failed.length === 0 ? 0 : 1;
} else if (command === "check") {
  const check = await checkRecords(db);
  console.log(`Records in ${check.store}, checked ${check.checkedAt}.`);
  for (const actor of check.actors) {
    const problems = [
      actor.owed > 0 ? `${actor.owed} owed` : null,
      actor.written !== actor.expected ? `${actor.written} written of ${actor.expected}` : null,
      ...actor.mismatched.map((file) => `${file} changed or missing`),
      ...actor.errors.map((item) => `v${item.version}: ${item.error}`),
    ].filter(Boolean);
    console.log(`${actor.ok ? "ok  " : "FAIL"} ${actor.folder}  ${actor.written}/${actor.expected}${problems.length > 0 ? `  ${problems.join("; ")}` : ""}`);
  }
  console.log(check.ok ? "Every record is complete and unchanged." : "Some records need attention.");
  process.exitCode = check.ok ? 0 : 1;
} else {
  console.error("Usage: tsx scripts/records.ts write|check");
  process.exitCode = 2;
}
await pool.end();
