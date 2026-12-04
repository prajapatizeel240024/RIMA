import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { api } from "./api";
import { app } from "./app";
import { requestTime } from "./clock";
import { port } from "./config";
import { db } from "./db";
import type { Env } from "./http";
import { startRecordWriter } from "./records";

const server = new Hono<Env>()
  .use(async (c, next) => {
    c.set("now", requestTime(c.req.header("x-test-clock")));
    await next();
  })
  .route("/v1", api)
  .route("/app", app)
  .use(serveStatic({ root: "dist" }))
  .get("*", serveStatic({ path: "dist/index.html" }));

// Record files owed by an interrupted write are written on the next tick.
startRecordWriter(db, 30_000);

serve({ fetch: server.fetch, port }, () => {
  console.log(`Rental Desk is running at http://localhost:${port}`);
});
