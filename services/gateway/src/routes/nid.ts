import type { FastifyInstance } from "fastify";
import type { AgencyPools } from "../agencyPools.js";
import { cardPhoto, enrol, findPerson, issueDigitalId, nidState, refreshCards, type Enrolment } from "../services/nid.js";
import { nullableText, requiredText, text } from "./agencySchemas.js";
import { nidPage } from "./nidPage.js";

const enrolmentSchema = {
  type: "object",
  required: ["uin", "officerId"],
  properties: {
    uin: text,
    officerId: text,
    // The page sends about 50 KB; this allows up to 500 KB.
    photo: { type: ["string", "null"], maxLength: 700_000 },
    fingerprintRef: nullableText,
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

  // A POST, so the UIN stays out of addresses and logs.
  app.post<{ Body: { uin: string } }>("/api/v1/nid/lookup", { schema: { body: requiredText("uin") } }, async (req) =>
    findPerson(pools, req.body.uin),
  );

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

  app.get<{ Params: { cardNo: string } }>("/api/v1/nid/cards/:cardNo/photo", async (req, reply) => {
    const jpeg = await cardPhoto(pools, req.params.cardNo);
    reply.type("image/jpeg").header("Cache-Control", "no-store").header("X-Content-Type-Options", "nosniff");
    return reply.send(jpeg);
  });

  app.post("/api/v1/nid/refresh", async () => refreshCards(pools));
}
