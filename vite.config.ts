import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { port } from "./src/server/config";

const server = `http://localhost:${port}`;

export default defineConfig({
  plugins: [react()],
  server: { port: 4300, proxy: { "/v1": server, "/app": server } },
  // Tests never talk to LangSmith or the model: the scripted model stands in, and tracing stays off even
  // when .env has keys. Node's loadEnvFile keeps a variable that is already set.
  test: { include: ["test/**/*.test.ts"], env: { LANGSMITH_TRACING: "false" } },
});
