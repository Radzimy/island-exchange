import type { FastifyInstance } from "fastify";
import type { AgencyPools } from "../agencyPools.js";
import { adoptionList, registerAdoption, type AdoptionInput } from "../services/adoptions.js";
import { certificateDocument, sendDownloadCode } from "../services/certificates.js";
import { cancelDecree, captureDecree, confirmDivorce, divorceList, type DecreeInput } from "../services/divorces.js";
import {
  issueMarriageLicence,
  marriageWorklist,
  registerMarriage,
  rejectMarriageApplication,
  returnMarriageRecord,
  reviewMarriageApplication,
} from "../services/marriages.js";
import { decideAccount, officerAccounts, requireEmail } from "../services/portalAccounts.js";
import { inTransaction } from "../transaction.js";
import { nullableText, requiredText, text } from "./agencySchemas.js";
import { civilRegistryPage } from "./civilRegistryPage.js";

const officerSchema = requiredText("officerId");
const officerAndReason = {
  type: "object",
  required: ["officerId", "reason"],
  properties: { officerId: text, reason: text },
};

const decreeSchema = {
  type: "object",
  required: ["decreeNo", "court", "decreeDate", "officerId"],
  properties: {
    decreeNo: text,
    court: text,
    decreeDate: text,
    officerId: text,
    marriageCertificateNo: nullableText,
    partyOneUin: nullableText,
    partyTwoUin: nullableText,
    partyTwoName: nullableText,
    marriagePlace: nullableText,
  },
};

const adoptionSchema = {
  type: "object",
  required: ["decreeNo", "court", "decreeDate", "officerId", "firstName", "surname", "parents", "child"],
  properties: {
    decreeNo: text,
    court: text,
    decreeDate: text,
    officerId: text,
    firstName: text,
    middleName: nullableText,
    surname: text,
    email: nullableText,
    parents: {
      type: "array",
      minItems: 1,
      maxItems: 2,
      items: {
        type: "object",
        required: ["uin", "identityDocumentNo", "adopting"],
        properties: { uin: text, identityDocumentNo: text, adopting: { type: "boolean" } },
      },
    },
    child: {
      type: "object",
      required: ["bornInTci", "dateOfBirth"],
      properties: {
        bornInTci: { type: "boolean" },
        dateOfBirth: text,
        uin: text,
        previousName: text,
        sex: { type: "string", enum: ["M", "F", "U"] },
        placeOfBirth: text,
        citizenship: nullableText,
        abisSearchRef: nullableText,
        matchedUin: nullableText,
        notDuplicateOf: { type: "array", maxItems: 100, items: text },
      },
    },
  },
};

const API = "/api/v1/civil-registry";

export async function civilRegistryRoutes(app: FastifyInstance, opts: { agencyPools: AgencyPools }) {
  const pools = opts.agencyPools;

  app.get("/civil-registry", async (_req, reply) => {
    reply.type("text/html");
    return civilRegistryPage;
  });

  app.get(`${API}/state`, async () => {
    const [accounts, marriages, divorces, adoptions, certificates, emails] = await Promise.all([
      officerAccounts(pools),
      marriageWorklist(pools),
      divorceList(pools),
      adoptionList(pools),
      pools.civilRegistry.query(
        `SELECT certificate_no, kind, record_ref, issued_at FROM certificates
          WHERE kind <> 'MARRIAGE_LICENCE' ORDER BY issued_at DESC LIMIT 100`,
      ),
      pools.civilRegistry.query("SELECT * FROM simulated_emails ORDER BY id DESC LIMIT 50"),
    ]);
    return { accounts, marriages, divorces, adoptions, certificates: certificates.rows, emails: emails.rows };
  });

  for (const [action, approved] of [["approve", true], ["reject", false]] as const) {
    app.post<{ Params: { id: number }; Body: { officerId: string } }>(
      `${API}/accounts/:id/${action}`,
      { schema: { params: { type: "object", properties: { id: { type: "integer" } } }, body: officerSchema } },
      async (req) => decideAccount(pools, req.params.id, approved, req.body.officerId),
    );
  }

  app.get<{ Params: { no: string } }>(`${API}/marriage-applications/:no/review`, async (req) =>
    reviewMarriageApplication(pools, req.params.no),
  );
  app.post<{ Params: { no: string }; Body: { officerId: string } }>(
    `${API}/marriage-applications/:no/issue-licence`,
    { schema: { body: officerSchema } },
    async (req) => issueMarriageLicence(pools, req.params.no, req.body.officerId),
  );
  app.post<{ Params: { no: string }; Body: { officerId: string; reason: string } }>(
    `${API}/marriage-applications/:no/reject`,
    { schema: { body: officerAndReason } },
    async (req) => rejectMarriageApplication(pools, req.params.no, req.body),
  );
  app.post<{ Params: { no: string }; Body: { officerId: string } }>(
    `${API}/marriage-applications/:no/register`,
    { schema: { body: officerSchema } },
    async (req) => registerMarriage(pools, req.params.no, req.body.officerId),
  );
  app.post<{ Params: { no: string }; Body: { officerId: string; reason: string } }>(
    `${API}/marriage-applications/:no/return`,
    { schema: { body: officerAndReason } },
    async (req) => returnMarriageRecord(pools, req.params.no, req.body),
  );

  app.post<{ Body: DecreeInput }>(`${API}/divorces`, { schema: { body: decreeSchema } }, async (req, reply) => {
    reply.code(201);
    return captureDecree(pools, req.body);
  });
  app.post<{ Params: { no: string }; Body: { officerId: string; email?: string | null } }>(
    `${API}/divorces/:no/confirm`,
    {
      schema: {
        body: { type: "object", required: ["officerId"], properties: { officerId: text, email: nullableText } },
      },
    },
    async (req) => confirmDivorce(pools, req.params.no, req.body),
  );
  app.post<{ Params: { no: string }; Body: { officerId: string } }>(
    `${API}/divorces/:no/cancel`,
    { schema: { body: officerSchema } },
    async (req) => cancelDecree(pools, req.params.no, req.body.officerId),
  );

  app.post<{ Body: AdoptionInput }>(`${API}/adoptions`, { schema: { body: adoptionSchema } }, async (req, reply) => {
    reply.code(201);
    return registerAdoption(pools, req.body);
  });

  app.get<{ Params: { no: string } }>(`${API}/certificates/:no`, async (req, reply) => {
    const document = await certificateDocument(pools, req.params.no, "CIV_REG");
    return reply.type("text/html; charset=utf-8").header("Cache-Control", "no-store").send(document);
  });
  app.post<{ Params: { no: string }; Body: { email: string } }>(
    `${API}/certificates/:no/send-code`,
    { schema: { body: requiredText("email") } },
    async (req) => {
      const email = requireEmail(req.body.email, "email");
      await inTransaction(pools.civilRegistry, (client) => sendDownloadCode(client, req.params.no, email));
      return { certificateNo: req.params.no, email };
    },
  );
}
