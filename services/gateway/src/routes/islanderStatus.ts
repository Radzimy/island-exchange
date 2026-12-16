import type { FastifyInstance } from "fastify";
import type { AgencyPools } from "../agencyPools.js";
import type { ApprovalDecision } from "../services/agencyCommon.js";
import {
  approveIslanderApplication,
  endIslanderStatus,
  islanderState,
  QUALIFYING_ROUTES,
  rejectIslanderApplication,
  RELATIVE_RELATIONS,
  STATUS_ENDINGS,
  submitFamilyGrant,
  submitIslanderApplication,
  type EndStatusRequest,
  type IslanderApplication,
} from "../services/islanderStatus.js";
import { approvalSchema, nullableText, requiredText, text } from "./agencySchemas.js";
import { islanderStatusPage } from "./islanderStatusPage.js";

const applicationSchema = {
  type: "object",
  required: [
    "qualifyingRoute", "firstName", "surname", "sex", "dateOfBirth", "address",
    "relativeName", "relativeRelation", "birthCertificateNo",
  ],
  properties: {
    qualifyingRoute: { type: "string", enum: QUALIFYING_ROUTES },
    firstName: text,
    middleName: nullableText,
    surname: text,
    sex: { type: "string", enum: ["M", "F", "U"] },
    dateOfBirth: text,
    address: text,
    motherUin: nullableText,
    fatherUin: nullableText,
    relativeName: text,
    relativeRelation: { type: "string", enum: RELATIVE_RELATIONS },
    birthCertificateNo: text,
  },
};

const endStatusSchema = {
  type: "object",
  required: ["ending", "officerId", "reason"],
  properties: { ending: { type: "string", enum: STATUS_ENDINGS }, officerId: text, reason: text },
};

export async function islanderStatusRoutes(app: FastifyInstance, opts: { agencyPools: AgencyPools }) {
  const pools = opts.agencyPools;

  app.get("/islander-status", async (_req, reply) => {
    reply.type("text/html");
    return islanderStatusPage;
  });

  app.get("/api/v1/islander-status/state", async () => islanderState(pools));

  app.post<{ Body: IslanderApplication }>(
    "/api/v1/islander-status/applications",
    { schema: { body: applicationSchema } },
    async (req, reply) => {
      reply.code(201);
      return submitIslanderApplication(pools, req.body);
    },
  );

  app.post<{ Body: { permitNo: string } }>(
    "/api/v1/islander-status/grants",
    { schema: { body: requiredText("permitNo") } },
    async (req, reply) => {
      reply.code(201);
      return submitFamilyGrant(pools, req.body.permitNo);
    },
  );

  app.post<{ Params: { cardNo: string }; Body: EndStatusRequest }>(
    "/api/v1/islander-status/cards/:cardNo/end",
    { schema: { body: endStatusSchema } },
    async (req) => endIslanderStatus(pools, req.params.cardNo, req.body),
  );

  app.post<{ Params: { applicationNo: string }; Body: ApprovalDecision }>(
    "/api/v1/islander-status/applications/:applicationNo/approve",
    { schema: { body: approvalSchema } },
    async (req) => approveIslanderApplication(pools, req.params.applicationNo, req.body),
  );

  app.post<{ Params: { applicationNo: string }; Body: { officerId: string } }>(
    "/api/v1/islander-status/applications/:applicationNo/reject",
    { schema: { body: requiredText("officerId") } },
    async (req) => rejectIslanderApplication(pools, req.params.applicationNo, req.body.officerId),
  );
}
