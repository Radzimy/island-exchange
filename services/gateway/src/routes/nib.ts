import type { FastifyInstance } from "fastify";
import type { AgencyPools } from "../agencyPools.js";
import { findPerson, nibState, refreshMembers, registerMember } from "../services/nib.js";
import { memberSchema, requiredText } from "./agencySchemas.js";
import { nibPage } from "./nibPage.js";
import { photoRoute } from "./photoRoute.js";

export async function nibRoutes(app: FastifyInstance, opts: { agencyPools: AgencyPools }) {
  const pools = opts.agencyPools;

  app.get("/nib", async (_req, reply) => {
    reply.type("text/html");
    return nibPage;
  });

  app.get("/api/v1/nib/state", async () => nibState(pools));

  // A POST, so the UIN stays out of addresses and logs.
  app.post<{ Body: { uin: string } }>("/api/v1/nib/lookup", { schema: { body: requiredText("uin") } }, async (req) =>
    findPerson(pools, req.body.uin),
  );
  photoRoute(app, pools, "/api/v1/nib", "NIB");

  app.post<{ Body: { uin: string; officerId: string } }>(
    "/api/v1/nib/members",
    { schema: { body: memberSchema } },
    async (req, reply) => {
      const member = await registerMember(pools, req.body);
      reply.code(201);
      return member;
    },
  );

  app.post("/api/v1/nib/refresh", async () => refreshMembers(pools));
}
