import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { port } from "./src/server/config";

const server = `http://localhost:${port}`;

export default defineConfig({
  plugins: [react()],
  server: { port: 4300, proxy: { "/v1": server, "/app": server } },
  // Tests never talk to LangSmith, the model or a mail provider: the scripted model stands in, tracing stays
  // off and approved emails go to the log even when .env has keys. Node's loadEnvFile keeps a variable that
  // is already set, and an empty one counts as unset.
  test: { include: ["test/**/*.test.ts"], fileParallelism: false, env: { LANGSMITH_TRACING: "false", GMAIL_APP_PASSWORD: "", RESEND_API_KEY: "", RECORD_STORE: "file:./.records-test", RECORD_WRITER: "manual" } },
});
