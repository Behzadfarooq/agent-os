/**
 * API key authentication middleware.
 */

import type { Context, Next } from "hono";

const API_KEY = process.env.AGENTOS_API_KEY ?? "";

export function authMiddleware() {
  return async (c: Context, next: Next) => {
    // Skip auth if no key is configured (dev mode)
    if (!API_KEY) {
      return next();
    }

    const authHeader = c.req.header("Authorization");
    if (!authHeader) {
      return c.json({ error: "Missing Authorization header" }, 401);
    }

    const token = authHeader.replace(/^Bearer\s+/i, "");
    if (token !== API_KEY) {
      return c.json({ error: "Invalid API key" }, 403);
    }

    return next();
  };
}
