import type { FastifyInstance } from "fastify";
import type { AgencyPools } from "../agencyPools.js";
import { enrol, issueDigitalId, nidState, refreshCards, type Enrolment } from "../services/nid.js";
import { nullableText, text } from "./agencySchemas.js";
import { nidPage } from "./nidPage.js";

const enrolmentSchema = {
  type: "object",
  required: ["uin", "firstName", "surname", "dateOfBirth", "officerId"],
  properties: {
    uin: text,
    firstName: text,
    surname: text,
    dateOfBirth: text,
    officerId: text,
    faceRef: nullableText,
    fingerprintRef: nullableText,
    abisSearchRef: nullableText,
    abisMatchedUin: nullableText,
    replaceReason: nullableText,
  },
};

export async function nidRoutes(app: FastifyInstance, opts: { agencyPools: AgencyPools }) {
  const pools = opts.agencyPools;

  app.get("/nid", async (_req, reply) => {
    reply.type("text/html");
    return nidPage;
  });

  app.get("/api/v1/nid/state", async () => nidState(pools));

  app.post<{ Body: Enrolment }>(
    "/api/v1/nid/cards",
    { schema: { body: enrolmentSchema } },
    async (req, reply) => {
      const card = await enrol(pools, req.body);
      reply.code(201);
      return card;
    },
  );

  app.post<{ Params: { cardNo: string } }>("/api/v1/nid/cards/:cardNo/digital-id", async (req) =>
    issueDigitalId(pools, req.params.cardNo),
  );

  app.post("/api/v1/nid/refresh", async () => refreshCards(pools));
}
