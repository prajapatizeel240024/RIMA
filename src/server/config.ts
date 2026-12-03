import fs from "node:fs";

// Keys for the desk assistant live in .env, which is not committed. See .env.example.
if (fs.existsSync(".env")) process.loadEnvFile(".env");

export const databaseUrl = "postgres://rental_desk:rental_desk@localhost:54329/rental_desk";

// The desk assistant runs only when an Anthropic API key is present. Tracing to LangSmith is on when
// LANGSMITH_TRACING=true and LANGSMITH_API_KEY are set; the langsmith library reads those itself.
export const assistantEnabled = Boolean(process.env.ANTHROPIC_API_KEY);
export const langsmithEnabled = process.env.LANGSMITH_TRACING === "true" && Boolean(process.env.LANGSMITH_API_KEY);
export const assistantModel = process.env.ASSISTANT_MODEL || "claude-opus-5-5";

// Follow-ups: a customer with overdue tools is written to at most once every this many days, and only once a
// staff member approves the draft. Emails go out through Resend when its key and a sender address are set;
// otherwise an approved email is written to the server log instead, so the flow can be tried without a provider.
export const followUpEveryDays = Math.max(1, Number(process.env.FOLLOW_UP_EVERY_DAYS) || 3);
export const mailFrom = process.env.FOLLOW_UP_EMAIL_FROM || null;
export const resendApiKey = process.env.RESEND_API_KEY || null;

export const port = 4301;

export const testClock = process.env.TEST_CLOCK || null;
