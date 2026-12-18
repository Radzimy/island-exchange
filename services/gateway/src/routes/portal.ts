import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AgencyPools } from "../agencyPools.js";
import { downloadWithCode } from "../services/certificates.js";
import {
  accountApplications,
  findLicence,
  licenceDocument,
  submitMarriageApplication,
  submitMarriageRecord,
  type PartyInput,
} from "../services/marriages.js";
import {
  ACCOUNT_TYPES,
  accountOf,
  createAccount,
  login,
  logout,
  SESSION_HOURS,
} from "../services/portalAccounts.js";
import { MARITAL_STATUSES } from "../services/immigration.js";
import { nullableText, requiredText, text } from "./agencySchemas.js";
import { portalPage } from "./portalPage.js";

const COOKIE = "portal_session";

const accountSchema = {
  type: "object",
  required: ["accountType", "fullName", "email", "password"],
  properties: {
    accountType: { type: "string", enum: ACCOUNT_TYPES },
    fullName: text,
    email: text,
    password: text,
    authorisationNo: nullableText,
  },
};

const partySchema = {
  type: "object",
  required: ["method"],
  properties: {
    method: { type: "string", enum: ["DIGITAL_ID", "MANUAL"] },
    cardNo: text,
    digitalId: text,
    identityDocumentNo: text,
    uin: nullableText,
    firstName: nullableText,
    middleName: nullableText,
    surname: nullableText,
    sex: { type: ["string", "null"], enum: ["M", "F", "U", null] },
    dateOfBirth: text,
    nationality: nullableText,
    // Someone still married can't apply.
    maritalStatus: { type: ["string", "null"], enum: [...MARITAL_STATUSES.filter(isUnmarried), null] },
    freeToMarryDocNo: nullableText,
  },
};

function isUnmarried(status: string): boolean {
  return status !== "MARRIED" && status !== "SEPARATED";
}

const applicationSchema = {
  type: "object",
  required: ["parties"],
  properties: {
    parties: { type: "array", minItems: 2, maxItems: 2, items: partySchema },
    contactEmail: nullableText,
  },
};

const ceremonySchema = {
  type: "object",
  required: ["marriageDate", "marriagePlace", "witnessOne", "witnessTwo"],
  properties: { marriageDate: text, marriagePlace: text, witnessOne: text, witnessTwo: text },
};

function sessionToken(req: FastifyRequest): string | null {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [name, value] = part.trim().split("=");
    if (name === COOKIE && value) return value;
  }
  return null;
}

/** Scripts can't read the cookie, and other sites' requests are sent without it. */
function setSession(req: FastifyRequest, reply: FastifyReply, token: string, maxAge: number): void {
  const secure = req.protocol === "https" ? "; Secure" : "";
  reply.header("Set-Cookie", `${COOKIE}=${token}; Path=/api/v1/portal; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`);
}

const API = "/api/v1/portal";

export async function portalRoutes(app: FastifyInstance, opts: { agencyPools: AgencyPools }) {
  const pools = opts.agencyPools;
  const signedIn = (req: FastifyRequest) => accountOf(pools, sessionToken(req));

  app.get("/portal", async (_req, reply) => {
    reply.type("text/html");
    return portalPage;
  });

  app.post<{ Body: Parameters<typeof createAccount>[1] }>(
    `${API}/accounts`,
    { schema: { body: accountSchema } },
    async (req, reply) => {
      const account = await createAccount(pools, req.body);
      reply.code(201);
      return { accountType: account.accountType, status: account.status };
    },
  );

  app.post<{ Body: { email: string; password: string } }>(
    `${API}/login`,
    { schema: { body: { type: "object", required: ["email", "password"], properties: { email: text, password: text } } } },
    async (req, reply) => {
      setSession(req, reply, await login(pools, req.body.email, req.body.password), SESSION_HOURS * 3600);
      return { loggedIn: true };
    },
  );

  app.post(`${API}/logout`, async (req, reply) => {
    await logout(pools, sessionToken(req));
    setSession(req, reply, "", 0);
    return { loggedIn: false };
  });

  app.get(`${API}/me`, async (req) => {
    const account = await signedIn(req);
    const { id: _id, ...details } = account;
    return { account: details, applications: await accountApplications(pools, account) };
  });

  app.post<{ Body: { parties: [PartyInput, PartyInput]; contactEmail?: string | null } }>(
    `${API}/marriage-applications`,
    { schema: { body: applicationSchema } },
    async (req, reply) => {
      const application = await submitMarriageApplication(pools, await signedIn(req), req.body);
      reply.code(201);
      return application;
    },
  );

  app.get<{ Params: { no: string } }>(`${API}/licences/:no/document`, async (req, reply) => {
    const document = await licenceDocument(pools, await signedIn(req), req.params.no);
    return reply.type("text/html; charset=utf-8").header("Cache-Control", "no-store").send(document);
  });

  app.get<{ Params: { no: string } }>(`${API}/licences/:no`, async (req) =>
    findLicence(pools, await signedIn(req), req.params.no),
  );

  app.post<{
    Params: { no: string };
    Body: { marriageDate: string; marriagePlace: string; witnessOne: string; witnessTwo: string };
  }>(`${API}/licences/:no/marriage-record`, { schema: { body: ceremonySchema } }, async (req) =>
    submitMarriageRecord(pools, await signedIn(req), req.params.no, req.body),
  );

  // No login: the once-off code is the proof.
  app.post<{ Body: { certificateNo: string; code: string } }>(
    `${API}/certificates/download`,
    {
      schema: {
        body: { type: "object", required: ["certificateNo", "code"], properties: requiredTexts("certificateNo", "code") },
      },
    },
    async (req, reply) => {
      const document = await downloadWithCode(pools, req.body.certificateNo, req.body.code);
      return reply.type("text/html; charset=utf-8").header("Cache-Control", "no-store").send(document);
    },
  );
}

const requiredTexts = (...fields: string[]) => Object.assign({}, ...fields.map((field) => requiredText(field).properties));
