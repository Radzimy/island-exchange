import Fastify from "fastify";
import { pool } from "./db.js";
import { catalogRoutes } from "./routes/catalog.js";
import { exchangeRoutes } from "./routes/exchange.js";
import { mockRoutes } from "./routes/mock.js";
import { step2Routes } from "./routes/step2.js";

const port = Number(process.env.PORT ?? 3000);
const app = Fastify({ logger: true });

app.get("/api/v1/health", async (_req, reply) => {
  try {
    await pool.query("SELECT 1");
    return {
      status: "ok",
      service: "island-exchange-gateway",
      database: "connected",
      timestamp: new Date().toISOString(),
    };
  } catch (err) {
    reply.code(503);
    return {
      status: "degraded",
      service: "island-exchange-gateway",
      database: "unreachable",
      error: err instanceof Error ? err.message : "unknown error",
    };
  }
});

await app.register(mockRoutes);
await app.register(exchangeRoutes, { pool });
await app.register(catalogRoutes, { pool });
await app.register(step2Routes);

const start = async () => {
  try {
    await app.listen({ port, host: "0.0.0.0" });
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
};

start();
