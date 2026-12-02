import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";
import { port } from "./src/server/config";

const server = `http://localhost:${port}`;

export default defineConfig({
  plugins: [react()],
  server: { port: 4300, proxy: { "/v1": server, "/app": server } },
  test: { include: ["test/**/*.test.ts"] },
});
