/**
 * Server entrypoint for the fork-based agentos service.
 *
 * No rivetkit registry: each session boots its own persistent AgentOs VM
 * directly (see sessions.ts). We only start the Hono HTTP API.
 */

import { serve } from "@hono/node-server";
import app from "./app.js";

const PORT = Number(process.env.PORT ?? 3002);

serve({ fetch: app.fetch, port: PORT }, (info) => {
  console.log(`[agentos-service-fork] Running on http://localhost:${info.port}`);
});
