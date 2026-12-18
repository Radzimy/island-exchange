import type { FastifyInstance } from "fastify";
import type { AgencyPools } from "../agencyPools.js";
import {
  approveApplication,
  expireDuePermits,
  immigrationState,
  MARITAL_STATUSES,
  PERMIT_TYPES,
  SPONSOR_RELATIONSHIPS,
  rejectApplication,
  submitNewApplication,
  submitRenewal,
  withdrawPermit,
  type NewApplication,
  type PermitDecision,
  type RenewalApplication,
} from "../services/immigration.js";
import { approvalSchema, nullableText, requiredText, text } from "./agencySchemas.js";
import { immigrationPage } from "./immigrationPage.js";

const personProperties = {
  firstName: text,
  middleName: nullableText,
  surname: text,
  citizenship: text,
  maritalStatus: { type: "string", enum: MARITAL_STATUSES },
  address: text,
  sponsorRelationship: { enum: [...SPONSOR_RELATIONSHIPS, null] },
  validFrom: text,
  validUntil: text,
};

const newApplicationSchema = {
  type: "object",
  required: [
    "permitType", "firstName", "surname", "sex", "dateOfBirth", "citizenship",
    "maritalStatus", "address", "validFrom", "validUntil",
  ],
  properties: {
    ...personProperties,
    permitType: { type: "string", enum: PERMIT_TYPES },
    sex: { type: "string", enum: ["M", "F", "U"] },
    dateOfBirth: text,
    sponsorPermitNo: nullableText,
    motherUin: nullableText,
    fatherUin: nullableText,
    birthCertificateNo: nullableText,
  },
};

const renewalSchema = {
  type: "object",
  required: ["previousPermitNo", "validFrom", "validUntil"],
  properties: { ...personProperties, previousPermitNo: text },
};

const permitApprovalSchema = {
  ...approvalSchema,
  properties: { ...approvalSchema.properties, relationshipCertificateNo: nullableText },
};

export async function immigrationRoutes(app: FastifyInstance, opts: { agencyPools: AgencyPools }) {
  const pools = opts.agencyPools;

  app.get("/immigration", async (_req, reply) => {
    reply.type("text/html");
    return immigrationPage;
  });

  app.get("/api/v1/immigration/state", async () => immigrationState(pools));

  app.post<{ Body: NewApplication }>(
    "/api/v1/immigration/applications",
    { schema: { body: newApplicationSchema } },
    async (req, reply) => {
      reply.code(201);
      return submitNewApplication(pools, req.body);
    },
  );

  app.post<{ Body: RenewalApplication }>(
    "/api/v1/immigration/renewals",
    { schema: { body: renewalSchema } },
    async (req, reply) => {
      reply.code(201);
      return submitRenewal(pools, req.body);
    },
  );

  app.post<{ Params: { applicationNo: string }; Body: PermitDecision }>(
    "/api/v1/immigration/applications/:applicationNo/approve",
    { schema: { body: permitApprovalSchema } },
    async (req) => approveApplication(pools, req.params.applicationNo, req.body),
  );

  app.post<{ Params: { applicationNo: string }; Body: { officerId: string } }>(
    "/api/v1/immigration/applications/:applicationNo/reject",
    { schema: { body: requiredText("officerId") } },
    async (req) => rejectApplication(pools, req.params.applicationNo, req.body.officerId),
  );

  app.post<{ Params: { permitNo: string }; Body: { reason: string } }>(
    "/api/v1/immigration/permits/:permitNo/withdraw",
    { schema: { body: requiredText("reason") } },
    async (req) => withdrawPermit(pools, req.params.permitNo, req.body.reason),
  );

  app.post("/api/v1/immigration/permits/expire-due", async () => expireDuePermits(pools));
}
