import fs from "node:fs";

// Keys for the desk assistant live in .env, which is not committed. See .env.example.
if (fs.existsSync(".env")) process.loadEnvFile(".env");

export const databaseUrl = "postgres://rental_desk:rental_desk@localhost:54329/rental_desk";

// The desk assistant runs only when an Anthropic API key is present. Tracing to LangSmith is on when
// LANGSMITH_TRACING=true and LANGSMITH_API_KEY are set; the langsmith library reads those itself.
export const assistantEnabled = Boolean(process.env.ANTHROPIC_API_KEY);
export const langsmithEnabled = process.env.LANGSMITH_TRACING === "true" && Boolean(process.env.LANGSMITH_API_KEY);
export const assistantModel = process.env.ASSISTANT_MODEL || "claude-opus-5-5";

export const port = 4301;

export const testClock = process.env.TEST_CLOCK || null;
