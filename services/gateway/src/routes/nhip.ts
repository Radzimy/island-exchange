import type { FastifyInstance } from "fastify";
import type { AgencyPools } from "../agencyPools.js";
import { enrolMember, findPerson, nhipState, pushToNhip, reviewDeath } from "../services/nhip.js";
import { memberSchema, requiredText } from "./agencySchemas.js";
import { nhipPage } from "./nhipPage.js";
import { photoRoute } from "./photoRoute.js";

const reviewSchema = {
  type: "object",
  required: ["queueId", "decision"],
  properties: { queueId: { type: "integer" }, decision: { type: "string", enum: ["APPROVE", "REJECT"] } },
};

export async function nhipRoutes(app: FastifyInstance, opts: { agencyPools: AgencyPools }) {
  const pools = opts.agencyPools;

  app.get("/nhip", async (_req, reply) => {
    reply.type("text/html");
    return nhipPage;
  });

  app.get("/api/v1/nhip/state", async () => nhipState(pools));

  // A POST, so the UIN stays out of addresses and logs.
  app.post<{ Body: { uin: string } }>("/api/v1/nhip/lookup", { schema: { body: requiredText("uin") } }, async (req) =>
    findPerson(pools, req.body.uin),
  );
  photoRoute(app, pools, "/api/v1/nhip", "NHIP");

  app.post<{ Body: { uin: string; officerId: string } }>(
    "/api/v1/nhip/members",
    { schema: { body: memberSchema } },
    async (req, reply) => {
      const member = await enrolMember(pools, req.body);
      reply.code(201);
      return member;
    },
  );

  // The NPR page uses the step2 paths.
  for (const path of ["/api/v1/nhip/refresh", "/api/v1/step2/nhip/sync"]) {
    app.post(path, async () => pushToNhip(pools));
  }
  for (const path of ["/api/v1/nhip/review", "/api/v1/step2/nhip/review"]) {
    app.post<{ Body: { queueId: number; decision: "APPROVE" | "REJECT" } }>(
      path,
      { schema: { body: reviewSchema } },
      async (req) => reviewDeath(pools, req.body.queueId, req.body.decision),
    );
  }
}
