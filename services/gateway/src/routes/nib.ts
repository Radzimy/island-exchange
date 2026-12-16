import type { FastifyInstance } from "fastify";
import type { AgencyPools } from "../agencyPools.js";
import { nibState, refreshMembers, registerMember } from "../services/nib.js";
import { text } from "./agencySchemas.js";
import { nibPage } from "./nibPage.js";

const memberSchema = {
  type: "object",
  required: ["nidCardNo", "dateOfBirth", "officerId"],
  properties: { nidCardNo: text, dateOfBirth: text, officerId: text },
};

export async function nibRoutes(app: FastifyInstance, opts: { agencyPools: AgencyPools }) {
  const pools = opts.agencyPools;

  app.get("/nib", async (_req, reply) => {
    reply.type("text/html");
    return nibPage;
  });

  app.get("/api/v1/nib/state", async () => nibState(pools));

  app.post<{ Body: { nidCardNo: string; dateOfBirth: string; officerId: string } }>(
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
