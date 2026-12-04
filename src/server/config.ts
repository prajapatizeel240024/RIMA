import fs from "node:fs";
import path from "node:path";

// Keys for the desk assistant live in .env, which is not committed. See .env.example.
if (fs.existsSync(".env")) process.loadEnvFile(".env");

export const databaseUrl = "postgres://rental_desk:rental_desk@localhost:54329/rental_desk";

// The desk assistant runs only when an Anthropic API key is present. Tracing to LangSmith is on when
// LANGSMITH_TRACING=true and LANGSMITH_API_KEY are set; the langsmith library reads those itself.
export const assistantEnabled = Boolean(process.env.ANTHROPIC_API_KEY);
export const langsmithEnabled = process.env.LANGSMITH_TRACING === "true" && Boolean(process.env.LANGSMITH_API_KEY);
export const assistantModel = process.env.ASSISTANT_MODEL || "claude-opus-5-5";

// Follow-ups: a customer with overdue tools is written to at most once every this many days, and only once a
// staff member approves the draft. Emails go out through Gmail when GMAIL_USER and GMAIL_APP_PASSWORD are set
// (an App Password from the Google account, not the account password), or through Resend when its key and a
// sender address are set; otherwise an approved email is written to the server log instead, so the flow can be
// tried without a provider. MAIL_REDIRECT_TO sends every email to that one address, for trying it out: the seed
// customers have made-up addresses.
export const followUpEveryDays = Math.max(1, Number(process.env.FOLLOW_UP_EVERY_DAYS) || 3);
export const gmailUser = process.env.GMAIL_USER || null;
export const gmailAppPassword = process.env.GMAIL_APP_PASSWORD || null;
export const mailFrom = process.env.FOLLOW_UP_EMAIL_FROM || null;
export const resendApiKey = process.env.RESEND_API_KEY || null;
export const mailRedirectTo = process.env.MAIL_REDIRECT_TO || null;

// The bucket: where the record files go, one folder per user (staff member) and per agent, one numbered
// YAML file per action, never edited (see records.ts and bucket/about.yaml). BUCKET=file:<folder>, relative
// to the working directory. Today the bucket is a local folder only: nothing connects to S3 or GCS. A
// bucket adapter would sit behind this same setting (BUCKET=s3://...), see docs/production.md.
const bucketSetting = process.env.BUCKET || "file:./bucket";
if (!bucketSetting.startsWith("file:")) {
  throw new Error(`BUCKET must be file:<folder>; "${bucketSetting}" is not supported: S3 and GCS are not connected.`);
}
export const recordStoreRoot = path.resolve(bucketSetting.slice("file:".length));
// The writer runs by itself after each action. RECORD_WRITER=manual turns that off: the tests set it, and
// call the writer when they want it; `npm run records:write` writes what is owed by hand.
export const recordWriterAuto = process.env.RECORD_WRITER !== "manual";

export const port = 4301;

export const testClock = process.env.TEST_CLOCK || null;
