// End-to-end tests for UIN allocation, Immigration, Islander Status, births,
// relationships, the portal, marriage, divorce, adoption, NID, NIB, NHIP and the daily updates, run against a live gateway. They
// create made-up people and briefly rename tables to simulate failures, so they only run where ALLOW_TEST_DATA=1
// says that the database is disposable. Each run uses its own names, so it can be repeated.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { createAgencyPools } from "../agencyPools.js";
import { verifyAuditChain } from "../audit.js";
import { pool } from "../db.js";
import { dailyRunner, dailySteps, type DailyLog } from "../services/dailyUpdates.js";
import { addYears, todayInTci } from "../services/uinAllocator.js";

if (process.env.ALLOW_TEST_DATA !== "1") {
  console.error("These tests fill the database with made-up people. Set ALLOW_TEST_DATA=1 to run them on a disposable one.");
  process.exit(1);
}

const BASE_URL = process.env.GATEWAY_URL ?? `http://localhost:${process.env.PORT ?? 3000}`;
const pools = createAgencyPools(process.env.DATABASE_URL!);

const today = todayInTci();
const inYears = (years: number) => addYears(today, years);
const inDays = (days: number) => new Date(Date.parse(today) + days * 86_400_000).toISOString().slice(0, 10);

// --- Requests ---------------------------------------------------------------

interface Result {
  status: number;
  body: any;
}

async function post(path: string, body: unknown = {}): Promise<Result> {
  const res = await fetch(`${BASE_URL}/api/v1/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

/** The body of a request that must succeed. */
async function ok(request: Promise<Result>): Promise<any> {
  const { status, body } = await request;
  assert.ok(status === 200 || status === 201, `expected success, got ${status}: ${JSON.stringify(body)}`);
  return body;
}

async function refused(request: Promise<Result>, status: number, reason: RegExp): Promise<any> {
  const res = await request;
  assert.equal(res.status, status, JSON.stringify(res.body));
  assert.match(JSON.stringify(res.body), reason);
  return res.body;
}

/** Sends the same request several times at once; exactly one may succeed. */
async function onlyOneSucceeds(send: () => Promise<Result>): Promise<any> {
  const results = await Promise.all(Array.from({ length: 4 }, send));
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409, 409, 409]);
  return results.find((r) => r.status === 200)!.body;
}

/** Makes every request that uses `table` fail while `action` runs. */
async function whileFailing(db: Pool, table: string, action: () => Promise<Result>): Promise<void> {
  await db.query(`ALTER TABLE ${table} RENAME TO ${table}_offline`);
  try {
    assert.equal((await action()).status, 500);
  } finally {
    await db.query(`ALTER TABLE ${table}_offline RENAME TO ${table}`);
  }
}

async function rows(db: Pool, sql: string, ...params: unknown[]): Promise<any[]> {
  return (await db.query(sql, params)).rows;
}

const person = async (uin: string) => (await rows(pools.nprNid, "SELECT * FROM persons WHERE uin = $1", uin))[0];
const permitStatuses = async (uin: string): Promise<string[]> =>
  (await rows(pools.immigration, "SELECT status FROM permits WHERE uin = $1 ORDER BY id", uin)).map((p) => p.status);
const events = async (uin: string): Promise<string[]> =>
  (await rows(pools.nprNid, "SELECT event_type FROM residency_events WHERE uin = $1 ORDER BY id", uin)).map((e) => e.event_type);

// --- People -----------------------------------------------------------------

const RUN = randomUUID().slice(0, 8);
let counter = 0;
const unique = (prefix: string) => `${prefix}-${RUN}-${++counter}`;

/** Someone nobody else in the registry can be mistaken for. */
const newPerson = (dateOfBirth: string) => ({
  firstName: unique("Test"),
  surname: `Person-${RUN}`,
  sex: "F",
  dateOfBirth,
  address: "1 Sample Road, Providenciales",
});
type Person = ReturnType<typeof newPerson>;

const ADULT = inYears(-35);
const CHILD = inYears(-6);

const submitPermit = (who: Person, details: object = {}) =>
  post("immigration/applications", {
    ...who,
    permitType: "WORK",
    citizenship: "Jamaican",
    maritalStatus: "SINGLE",
    validFrom: today,
    validUntil: inYears(1),
    ...details,
  });

const approvePermit = (applicationNo: string, decision: object = { abisSearchRef: unique("ABIS") }) =>
  post(`immigration/applications/${applicationNo}/approve`, { officerId: "IMM-TEST", ...decision });

interface Permit {
  who: Person;
  uin: string;
  permitNo: string;
}

async function permit(who: Person, details: object = {}): Promise<Permit> {
  const { applicationNo } = await ok(submitPermit(who, details));
  const { uin, permitNo } = await ok(approvePermit(applicationNo));
  return { who, uin, permitNo };
}

const asEndorsee = (sponsor: Permit, sponsorRelationship: "SPOUSE" | "CHILD" | "OTHER") => ({
  permitType: "ENDORSEE",
  sponsorPermitNo: sponsor.permitNo,
  sponsorRelationship,
});

const endorsee = (sponsor: Permit, dateOfBirth: string = CHILD, relationship: "SPOUSE" | "CHILD" = "CHILD") =>
  permit(newPerson(dateOfBirth), asEndorsee(sponsor, relationship));

async function workerWithFamily() {
  const worker = await permit(newPerson(ADULT));
  return { worker, spouse: await endorsee(worker, inYears(-33), "SPOUSE"), child: await endorsee(worker) };
}

const submitIslander = (who: Person, route: "BORN_IN_TCI" | "DESCENT") =>
  post("islander-status/applications", {
    ...who,
    qualifyingRoute: route,
    relativeName: "A Relative",
    relativeRelation: "PARENT",
    birthCertificateNo: unique("OLD-CERT"),
  });

const approveIslander = (applicationNo: string, decision: object = {}) =>
  post(`islander-status/applications/${applicationNo}/approve`, { officerId: "ISL-TEST", ...decision });

/** Born in the TCI counts as an Islander since birth; by descent, only from today. */
async function islander(route: "BORN_IN_TCI" | "DESCENT" = "BORN_IN_TCI", who: Person = newPerson(ADULT)) {
  const { applicationNo } = await ok(submitIslander(who, route));
  await ok(approveIslander(applicationNo, { abisSearchRef: unique("ABIS") }));
  const [issued] = await rows(
    pools.islanderStatus,
    "SELECT uin, card_no FROM islander_status_applications WHERE application_no = $1",
    applicationNo,
  );
  return { who, uin: issued.uin as string, cardNo: issued.card_no as string };
}

const activeIslanderCard = async (uin: string): Promise<string | undefined> =>
  (await rows(pools.islanderStatus, "SELECT card_no FROM islander_status_applications WHERE uin = $1 AND card_status = 'ACTIVE'", uin))[0]?.card_no;

const applyForGrant = (permitNo: string) => post("islander-status/grants", { permitNo });

const endStatus = (cardNo: string, ending: "REVOKED" | "RENOUNCED") =>
  post(`islander-status/cards/${cardNo}/end`, { ending, officerId: "ISL-TEST", reason: "Test" });

/** Moves a permit's dates back so that its last day was yesterday. */
const makeOverdue = ({ permitNo }: Permit) =>
  pools.immigration.query("UPDATE permits SET valid_from = $2, valid_until = $3 WHERE permit_no = $1", [
    permitNo,
    inYears(-1),
    inDays(-1),
  ]);

const withdraw = (permitNo: string) => post(`immigration/permits/${permitNo}/withdraw`, { reason: "Test" });

async function birth(parents: { motherUin: string; fatherUin?: string }, eventDate: string = today) {
  const { hospitalReturnNo } = await ok(
    post("step2/hospital/create-return", { eventType: "BIRTH", eventDate, sex: "F", ...parents }),
  );
  const { requestId } = await ok(post("step2/hospital/send-return", { hospitalReturnNo }));
  return (await ok(post("step2/civil/approve", { requestId }))) as {
    uin: string;
    certificateNo: string;
    islander: boolean;
  };
}

const nameChild = (certificateNo: string, firstName: string) =>
  post(`civil/births/${certificateNo}/name`, { firstName, surname: `Person-${RUN}`, officerId: "CR-TEST" });

const jpeg = (content: string) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.from(content)]);
const biometrics = () => ({ photo: jpeg(unique("FACE")).toString("base64"), fingerprintRef: unique("FP") });

const enrol = (holder: { uin: string }, details: object = {}) =>
  post("nid/cards", { uin: holder.uin, officerId: "NID-TEST", ...details });

const joinNib = ({ uin }: { uin: string }) => post("nib/members", { uin, officerId: "NIB-TEST" });
const joinNhip = ({ uin }: { uin: string }) => post("nhip/members", { uin, officerId: "NHIP-TEST" });

const changeInNpr = ({ uin }: { uin: string }, field: "ADDRESS" | "SURNAME", value: string) =>
  post("npr/simulate-change", { uin, field, value });

const nidCard = async (cardNo: string) => (await rows(pools.nid, "SELECT * FROM nid_cards WHERE card_no = $1", cardNo))[0];
const nibMember = async (uin: string) => (await rows(pools.nib, "SELECT * FROM nib_members WHERE uin = $1", uin))[0];
const nhipMember = async (uin: string) => (await rows(pools.nhip, "SELECT * FROM members WHERE uin = $1", uin))[0];

/** What an agency's page shows as waiting to be pushed, or already received, for one person. */
async function updatesFor(agency: "nib" | "nhip", list: "waiting" | "received", uin: string): Promise<any[]> {
  const state: any = await (await fetch(`${BASE_URL}/api/v1/${agency}/state`)).json();
  return state[list].filter((update: any) => update.uin === uin).map((update: any) => update.changes);
}

async function death({ uin }: { uin: string }) {
  const { hospitalReturnNo } = await ok(
    post("step2/hospital/create-return", { eventType: "DEATH", eventDate: today, subjectUin: uin }),
  );
  const { requestId } = await ok(post("step2/hospital/send-return", { hospitalReturnNo }));
  await ok(post("step2/civil/approve", { requestId }));
}

/** A person's family as the NPR shows it, as "RELATION UIN EVIDENCE" with any problem after it. */
async function family(uin: string): Promise<string[]> {
  const { relationships } = await ok(post("npr/relationships/lookup", { uin }));
  return relationships
    .map((r: any) =>
      [r.relation, r.uin, r.evidence, ...(r.needsReview ? ["REVIEW"] : []), ...(r.endDate ? ["ENDED"] : [])].join(" "),
    )
    .sort();
}

const deathReview = async (uin: string): Promise<number> =>
  (await rows(pools.nhip, "SELECT id FROM event_review_queue WHERE uin = $1", uin))[0].id;

/** Audit entries for one kind of action. */
const audited = async (action: string): Promise<number> =>
  Number((await pool.query("SELECT count(*) AS n FROM audit_logs WHERE purpose_code = $1", [action])).rows[0].n);

function recordingLog() {
  const errors: string[] = [];
  const log: DailyLog = { info: () => {}, error: (_details, message) => errors.push(message) };
  return { log, errors };
}

// --- Marriage, divorce and adoption -----------------------------------------

const PASSWORD = "correct-horse-battery";
const registry = (path: string, body: object = {}) =>
  post(`civil-registry/${path}`, { officerId: "CR-TEST", ...body });

/** Someone logged in to the portal. */
interface PortalUser {
  email: string;
  post(path: string, body?: object): Promise<Result>;
  get(path: string): Promise<Result>;
}

async function portalLogin(email: string): Promise<PortalUser> {
  const res = await fetch(`${BASE_URL}/api/v1/portal/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  assert.equal(res.status, 200, await res.text());
  const setCookie = res.headers.get("set-cookie")!;
  assert.match(setCookie, /HttpOnly; SameSite=Strict/);
  const cookie = setCookie.split(";")[0]!;
  const send = async (path: string, init: RequestInit): Promise<Result> => {
    const reply = await fetch(`${BASE_URL}/api/v1/portal/${path}`, {
      ...init,
      headers: { cookie, ...(init.body ? { "content-type": "application/json" } : {}) },
    });
    const content = await reply.text();
    return { status: reply.status, body: content.startsWith("<") ? content : JSON.parse(content) };
  };
  return {
    email,
    post: (path, body = {}) => send(path, { method: "POST", body: JSON.stringify(body) }),
    get: (path) => send(path, {}),
  };
}

async function portalUser(accountType: "COUPLE" | "MARRIAGE_OFFICER" | "REGISTRAR", approve = true): Promise<PortalUser> {
  const email = `${unique("user")}@example.test`.toLowerCase();
  const isOfficer = accountType !== "COUPLE";
  await ok(
    post("portal/accounts", {
      accountType,
      fullName: "Portal Tester",
      email,
      password: PASSWORD,
      ...(isOfficer ? { authorisationNo: unique("AUTH") } : {}),
    }),
  );
  if (isOfficer && approve) {
    const [{ id }] = await rows(pools.portal, "SELECT id FROM accounts WHERE email = $1", email);
    await ok(registry(`accounts/${id}/approve`));
  }
  return portalLogin(email);
}

/** An Islander with an NID card and digital ID, as the portal's card reader would send them. */
async function cardHolder(sex: "F" | "M") {
  const holder = await islander("DESCENT", { ...newPerson(ADULT), sex });
  const { cardNo, digitalId } = await ok(enrol(holder, biometrics()));
  return { ...holder, cardNo, party: { method: "DIGITAL_ID", cardNo, digitalId } };
}

const visitor = () => ({
  method: "MANUAL",
  identityDocumentNo: unique("PASSPORT"),
  firstName: unique("Visitor"),
  surname: "Abroad",
  dateOfBirth: ADULT,
  sex: "M",
  nationality: "Canadian",
  maritalStatus: "SINGLE",
  freeToMarryDocNo: unique("AFFIDAVIT"),
});

const resident = (who: { uin: string }, dateOfBirth = ADULT) => ({
  method: "MANUAL",
  identityDocumentNo: unique("DOC"),
  uin: who.uin,
  dateOfBirth,
});

const ceremony = () => ({
  marriageDate: today,
  marriagePlace: "Grace Bay",
  witnessOne: "First Witness",
  witnessTwo: "Second Witness",
});

/** Takes a couple from the application to a marriage record waiting for the registrar. */
async function solemnize(officer: PortalUser, parties: object[]) {
  const contactEmail = `${unique("couple")}@example.test`.toLowerCase();
  const { applicationNo } = await ok(officer.post("marriage-applications", { parties, contactEmail }));
  const { licenceNo } = await ok(registry(`marriage-applications/${applicationNo}/issue-licence`));
  await ok(officer.post(`licences/${licenceNo}/marriage-record`, ceremony()));
  return { applicationNo, licenceNo, contactEmail };
}

async function marry(officer: PortalUser, parties: object[]) {
  const record = await solemnize(officer, parties);
  const registered = await ok(registry(`marriage-applications/${record.applicationNo}/register`));
  return { ...record, certificateNo: registered.certificateNo as string };
}

const decree = (details: object) =>
  registry("divorces", { decreeNo: unique("FD"), court: "Supreme Court", decreeDate: today, ...details });

const maritalStatus = async (uin: string): Promise<string | null> => (await person(uin)).marital_status;

/** The once-off code last emailed for a certificate. */
async function codeFor(certificateNo: string): Promise<string> {
  const [email] = await rows(
    pools.civilRegistry,
    "SELECT body FROM simulated_emails WHERE body LIKE '%' || $1 || '%' ORDER BY id DESC LIMIT 1",
    certificateNo,
  );
  return /code: (\S+)/.exec(email.body)![1]!;
}

const viewCertificate = async (certificateNo: string): Promise<string> =>
  (await fetch(`${BASE_URL}/api/v1/civil-registry/certificates/${certificateNo}`)).text();

const asParent = (who: { uin: string }, adopting = true) => ({
  uin: who.uin,
  identityDocumentNo: unique("PASSPORT"),
  adopting,
});

const adopt = (child: object, parents: object[], details: object = {}) =>
  registry("adoptions", {
    decreeNo: unique("AO"),
    court: "Supreme Court",
    decreeDate: today,
    firstName: "Newname",
    surname: "Adopted",
    parents,
    child,
    ...details,
  });

// --- Tests ------------------------------------------------------------------

const tests: Record<string, Record<string, () => Promise<void>>> = {
  "UIN allocation": {
    "adults need an ABIS search, and a repeated request returns the same UIN": async () => {
      const request = {
        idempotency_key: unique("KEY"),
        entry_point: "IMMIGRATION",
        agency_record_ref: unique("REF"),
        full_name: unique("Adult"),
        date_of_birth: ADULT,
      };
      await refused(post("uin/allocate", request), 422, /BIOMETRIC_DEDUP_REQUIRED/);

      const searched = { ...request, biometric_dedup: { performed: true, abis_search_ref: unique("ABIS") } };
      const first = await ok(post("uin/allocate", searched));
      const again = await post("uin/allocate", searched);
      assert.equal(again.status, 200);
      assert.equal(again.body.uin, first.uin);
      await refused(post("uin/allocate", { ...searched, full_name: unique("Other") }), 409, /IDEMPOTENCY_KEY_REUSED/);
    },

    "a child who may already be registered needs an officer's decision": async () => {
      const child = { full_name: unique("Child"), date_of_birth: CHILD };
      const allocate = (extra: object = {}) =>
        post("uin/allocate", {
          idempotency_key: unique("KEY"),
          entry_point: "IMMIGRATION",
          agency_record_ref: unique("REF"),
          ...child,
          ...extra,
        });
      const first = await ok(allocate());
      const refusal = await refused(allocate(), 409, /POSSIBLE_DUPLICATE/);
      assert.deepEqual(refusal.candidates.map((c: any) => c.uin), [first.uin]);

      const linked = await ok(allocate({ biometric_dedup: { performed: false, matched_uin: first.uin } }));
      assert.equal(linked.uin, first.uin);
      const different = await ok(
        allocate({ duplicate_review: { reviewed_by: "OFFICER", not_duplicate_of: [first.uin] } }),
      );
      assert.notEqual(different.uin, first.uin);
    },
  },

  Immigration: {
    "an approved permit puts the person's details in the NPR": async () => {
      const { who, uin, permitNo } = await permit(newPerson(ADULT));
      const npr = await person(uin);
      assert.equal(npr.first_name, who.firstName);
      assert.equal(npr.citizenship, "Jamaican");
      assert.equal(npr.address, who.address);
      const [recorded] = await rows(pools.nprNid, "SELECT * FROM person_permits WHERE permit_no = $1", permitNo);
      assert.equal(recorded.permit_status, "ACTIVE");
      assert.equal(recorded.expiry_date, inYears(1));
      assert.deepEqual(await events(uin), ["PERMIT_GRANTED"]);
    },

    "an approval that fails part-way can be retried, and only one of several takes effect": async () => {
      const who = newPerson(ADULT);
      const { applicationNo } = await ok(submitPermit(who));
      const approve = () => approvePermit(applicationNo, { abisSearchRef: "ABIS-RETRY" });
      await whileFailing(pools.nprNid, "residency_events", approve);
      const { uin } = await onlyOneSucceeds(approve);
      assert.deepEqual(await permitStatuses(uin), ["ACTIVE"]);
      assert.equal((await rows(pools.nprNid, "SELECT 1 FROM persons WHERE first_name = $1", who.firstName)).length, 1);
    },

    "an endorsee needs an active sponsor and can't outlast their permit": async () => {
      const worker = await permit(newPerson(ADULT));
      const submit = (details: object) => submitPermit(newPerson(CHILD), { permitType: "ENDORSEE", sponsorRelationship: "CHILD", ...details });
      await refused(submit({}), 400, /sponsorPermitNo is required/);
      await refused(submit({ sponsorPermitNo: "WP-NONE" }), 409, /active work permit/);
      await refused(submit({ sponsorPermitNo: worker.permitNo, validUntil: inYears(2) }), 409, /cannot outlast/);
    },

    "a renewal keeps the UIN and updates the NPR": async () => {
      const { uin, permitNo } = await permit(newPerson(ADULT));
      const renew = () =>
        post("immigration/renewals", {
          previousPermitNo: permitNo,
          validFrom: today,
          validUntil: inYears(2),
          address: "2 New Street, Grand Turk",
        });
      const { applicationNo } = await ok(renew());
      const renewed = await ok(approvePermit(applicationNo, {}));
      assert.equal(renewed.uin, uin);
      assert.deepEqual(await permitStatuses(uin), ["RENEWED", "ACTIVE"]);
      assert.equal((await person(uin)).address, "2 New Street, Grand Turk");
      await refused(renew(), 409, /already been renewed/);
    },

    "withdrawing a work permit ends the family's permits": async () => {
      const { worker, spouse, child } = await workerWithFamily();
      const { familyPermitsEnded } = await ok(withdraw(worker.permitNo));
      assert.deepEqual(familyPermitsEnded.sort(), [spouse.permitNo, child.permitNo].sort());
      for (const member of [worker, spouse, child]) {
        assert.deepEqual(await permitStatuses(member.uin), ["WITHDRAWN"]);
        assert.deepEqual(await events(member.uin), ["PERMIT_GRANTED", "PERMIT_WITHDRAWN"]);
      }
      await refused(withdraw(worker.permitNo), 409, /already withdrawn/);
    },

    "a permit lasts through its final day, then expires with the family's": async () => {
      const lastDay = await permit(newPerson(ADULT), { validUntil: today });
      const { worker, child } = await workerWithFamily();
      await makeOverdue(worker);
      const { expired } = await ok(post("immigration/permits/expire-due"));
      assert.ok(expired.includes(worker.permitNo));
      assert.deepEqual(await permitStatuses(worker.uin), ["EXPIRED"]);
      assert.deepEqual(await permitStatuses(child.uin), ["WITHDRAWN"]);
      assert.deepEqual(await permitStatuses(lastDay.uin), ["ACTIVE"]);
    },
  },

  "Islander Status": {
    "a new Islander has TCI citizenship, and can't have two cards or a permit": async () => {
      const { who, uin, cardNo } = await islander("DESCENT");
      const npr = await person(uin);
      assert.equal(npr.islander_status, "ISLANDER");
      assert.equal(npr.citizenship, "Turks and Caicos Islands");
      assert.ok(cardNo);

      const second = await ok(submitIslander(who, "DESCENT"));
      await refused(approveIslander(second.applicationNo, { matchedUin: uin }), 409, /already holds Islander Status card/);
      const { applicationNo } = await ok(submitPermit(who));
      await refused(approvePermit(applicationNo, { matchedUin: uin }), 409, /does not need a permit/);
    },

    "a Grant covers the whole family and ends their permits": async () => {
      const family = Object.values(await workerWithFamily());
      const [worker, spouse] = family as [Permit, Permit];
      await refused(applyForGrant(spouse.permitNo), 409, /family member's permit/);
      const { applicationNo } = await ok(applyForGrant(worker.permitNo));
      await refused(applyForGrant(worker.permitNo), 409, /already part of application/);

      await whileFailing(pools.nprNid, "person_permits", () => approveIslander(applicationNo));
      assert.deepEqual(await permitStatuses(worker.uin), ["ACTIVE"]);
      await onlyOneSucceeds(() => approveIslander(applicationNo));
      for (const { uin } of family) {
        const npr = await person(uin);
        assert.equal(npr.islander_status, "ISLANDER");
        assert.equal(npr.citizenship, "Turks and Caicos Islands");
        assert.equal(npr.prior_citizenship, "Jamaican");
        assert.deepEqual(await permitStatuses(uin), ["SUPERSEDED"]);
        assert.equal((await events(uin)).filter((e) => e === "ISLANDER_STATUS_GRANTED").length, 1);
        assert.ok(await activeIslanderCard(uin));
      }
    },

    "a Grant is refused if it would leave out a family member": async () => {
      const worker = await permit(newPerson(ADULT));
      const { applicationNo } = await ok(applyForGrant(worker.permitNo));
      const late = await endorsee(worker);
      await refused(approveIslander(applicationNo), 409, new RegExp(late.permitNo));
      assert.deepEqual(await permitStatuses(worker.uin), ["ACTIVE"]);
      assert.equal((await person(worker.uin)).islander_status, null);
    },

    "a Grant racing a permit withdrawal leaves the family wholly granted or wholly withdrawn": async () => {
      for (let i = 0; i < 5; i++) {
        const { worker, child } = await workerWithFamily();
        const { applicationNo } = await ok(applyForGrant(worker.permitNo));
        const [granted, withdrawn] = await Promise.all([approveIslander(applicationNo), withdraw(worker.permitNo)]);
        assert.deepEqual([granted.status, withdrawn.status].sort(), [200, 409]);
        const expected = granted.status === 200 ? "SUPERSEDED" : "WITHDRAWN";
        for (const { uin } of [worker, child]) {
          assert.deepEqual(await permitStatuses(uin), [expected]);
          assert.equal((await person(uin)).islander_status, granted.status === 200 ? "ISLANDER" : null);
        }
      }
    },

    "revoking the main applicant's status revokes the family's; giving it up does not": async () => {
      for (const ending of ["REVOKED", "RENOUNCED"] as const) {
        const { worker, spouse, child } = await workerWithFamily();
        const { applicationNo } = await ok(applyForGrant(worker.permitNo));
        await ok(approveIslander(applicationNo));
        const cardNo = (await activeIslanderCard(worker.uin))!;
        await ok(endStatus(cardNo, ending));
        await refused(endStatus(cardNo, ending), 409, /already/);

        const main = await person(worker.uin);
        assert.equal(main.islander_status, ending);
        assert.equal(main.citizenship, "Jamaican");
        for (const { uin } of [spouse, child]) {
          assert.equal((await person(uin)).islander_status, ending === "REVOKED" ? "REVOKED" : "ISLANDER");
        }
      }
    },
  },

  Births: {
    "a child of an Islander mother or father is an Islander, and is fully registered once named": async () => {
      const worker = await permit(newPerson(ADULT));
      const parent = await islander();
      for (const parents of [{ motherUin: parent.uin }, { motherUin: worker.uin, fatherUin: parent.uin }]) {
        const child = await birth(parents);
        assert.equal(child.islander, true);
        assert.equal((await person(child.uin)).citizenship, "Turks and Caicos Islands");

        const firstName = unique("Baby");
        const named = await onlyOneSucceeds(() => nameChild(child.certificateNo, firstName));
        assert.equal((await person(child.uin)).first_name, firstName);
        assert.equal(await activeIslanderCard(child.uin), named.islanderCardNo);
        const card = await nidCard(named.nidCardNo);
        assert.equal(card.uin, child.uin);
        assert.equal(card.residency_basis, "ISLANDER");
        assert.equal((await nibMember(child.uin)).member_no, named.nibMemberNo);
      }
    },

    "a naming that fails part-way registers nothing, and can be retried with the spelling corrected": async () => {
      const parent = await islander();
      const child = await birth({ motherUin: parent.uin });
      await whileFailing(pools.nib, "nib_members", () => nameChild(child.certificateNo, "Mispelt"));
      const [record] = await rows(pools.civilRegistry, "SELECT first_name FROM birth_records WHERE child_uin = $1", child.uin);
      assert.equal(record.first_name, null);

      const firstName = unique("Correct");
      const named = await ok(nameChild(child.certificateNo, firstName));
      const cards = await rows(pools.nid, "SELECT * FROM nid_cards WHERE uin = $1 AND status = 'ACTIVE'", child.uin);
      assert.deepEqual(cards.map((c) => c.card_no), [named.nidCardNo]);
      const [status] = await rows(pools.islanderStatus, "SELECT first_name FROM islander_status_applications WHERE uin = $1", child.uin);
      for (const name of [cards[0].full_name, status.first_name, (await nibMember(child.uin)).full_name]) {
        assert.ok(name.startsWith(firstName), name);
      }
    },

    "a permit holder's child is not an Islander, and gets an endorsee permit with their birth UIN": async () => {
      const worker = await permit(newPerson(ADULT));
      const child = await birth({ motherUin: worker.uin });
      assert.equal(child.islander, false);
      const who = newPerson(today);
      const named = await ok(nameChild(child.certificateNo, who.firstName));
      assert.deepEqual([named.islanderCardNo, named.nidCardNo, named.nibMemberNo], [null, null, null]);
      await refused(enrol(child), 409, /No Islander Status or permit/);

      const { applicationNo } = await ok(
        submitPermit(who, {
          ...asEndorsee(worker, "CHILD"),
          birthCertificateNo: child.certificateNo,
        }),
      );
      assert.equal((await ok(approvePermit(applicationNo, {}))).uin, child.uin);
      await ok(enrol(child));
    },

    "what counts is the parent's status on the day of birth": async () => {
      const parent = await islander("DESCENT");
      assert.equal((await birth({ motherUin: parent.uin }, inDays(-1))).islander, false);
      const child = await birth({ motherUin: parent.uin });
      assert.equal(child.islander, true);

      await ok(endStatus(parent.cardNo, "REVOKED"));
      assert.equal((await person(child.uin)).islander_status, "ISLANDER");
      assert.equal((await birth({ motherUin: parent.uin })).islander, false);
    },

    "a child first named at 12 gets an Islander Status card and must enrol in person": async () => {
      const parent = await islander();
      const child = await birth({ motherUin: parent.uin }, inYears(-12));
      const who = newPerson(inYears(-12));
      const named = await ok(nameChild(child.certificateNo, who.firstName));
      assert.ok(named.islanderCardNo);
      assert.equal(named.nidCardNo, null);
      assert.equal(named.nibMemberNo, null);
      await ok(enrol(child, biometrics()));
    },
  },

  Relationships: {
    "an approved birth links the child to both parents, with the certificate": async () => {
      const [mother, father] = [await islander(), await permit({ ...newPerson(ADULT), sex: "M" })];
      const child = await birth({ motherUin: mother.uin, fatherUin: father.uin });
      assert.deepEqual(await family(child.uin), [
        `FATHER ${father.uin} CIVIL_REGISTRY`,
        `MOTHER ${mother.uin} CIVIL_REGISTRY`,
      ]);
      assert.deepEqual(await family(mother.uin), [`DAUGHTER ${child.uin} CIVIL_REGISTRY`]);
      const { relationships } = await ok(post("npr/relationships/lookup", { uin: child.uin }));
      for (const r of relationships) {
        assert.equal(r.certificateNo, child.certificateNo);
        assert.equal(r.startDate, today);
      }
    },

    "a birth approval that fails can be retried, and ends with the certificate issued": async () => {
      const mother = await islander();
      const { hospitalReturnNo } = await ok(
        post("step2/hospital/create-return", { eventType: "BIRTH", eventDate: today, sex: "M", motherUin: mother.uin }),
      );
      const { requestId } = await ok(post("step2/hospital/send-return", { hospitalReturnNo }));
      await whileFailing(pools.nprNid, "person_relationships", () => post("step2/civil/approve", { requestId }));
      // Fails after the relationship is recorded, so the retry brings another certificate number.
      await whileFailing(pools.hospital, "vital_event_returns", () => post("step2/civil/approve", { requestId }));
      const { uin, certificateNo } = await ok(post("step2/civil/approve", { requestId }));
      const { relationships } = await ok(post("npr/relationships/lookup", { uin }));
      assert.deepEqual(relationships.map((r: any) => [r.uin, r.certificateNo]), [[mother.uin, certificateNo]]);
    },

    "a birth needs parents who are registered, and two different people": async () => {
      const mother = await islander();
      const create = (parents: object) =>
        post("step2/hospital/create-return", { eventType: "BIRTH", eventDate: today, sex: "F", ...parents });
      await refused(create({ motherUin: "UIN-NONE" }), 404, /Mother UIN-NONE is not in the population registry/);
      await refused(create({ motherUin: mother.uin, fatherUin: "UIN-NONE" }), 404, /Father UIN-NONE/);
      await refused(create({ motherUin: mother.uin, fatherUin: mother.uin }), 400, /different people/);

      // A return from before that check is marked as unmatched, and can't be approved.
      const { hospitalReturnNo } = await ok(create({ motherUin: mother.uin }));
      await pools.hospital.query("UPDATE vital_event_returns SET mother_uin = 'UIN-NONE' WHERE hospital_return_no = $1", [hospitalReturnNo]);
      const { requestId } = await ok(post("step2/hospital/send-return", { hospitalReturnNo }));
      const [staged] = await rows(pools.civilRegistry, "SELECT verification_status FROM staged_vital_returns WHERE request_id = $1", requestId);
      assert.equal(staged.verification_status, "NO_MATCH");
      await refused(post("step2/civil/approve", { requestId }), 404, /PARENT_UIN_NOT_FOUND/);
    },

    "an endorsee is linked to the sponsor once approved, and stays linked when the permit ends": async () => {
      const worker = await permit({ ...newPerson(ADULT), sex: "M" });
      await refused(
        submitPermit(newPerson(CHILD), { permitType: "ENDORSEE", sponsorPermitNo: worker.permitNo }),
        400,
        /sponsorRelationship is required/,
      );
      await refused(submitPermit(newPerson(ADULT), { sponsorRelationship: "SPOUSE" }), 400, /only apply to endorsee/);

      const { applicationNo } = await ok(submitPermit(newPerson(ADULT), asEndorsee(worker, "SPOUSE")));
      assert.deepEqual(await family(worker.uin), []);
      const certificateNo = unique("MARRIAGE");
      const wife = await ok(
        approvePermit(applicationNo, { abisSearchRef: unique("ABIS"), relationshipCertificateNo: certificateNo }),
      );
      const child = await endorsee(worker);
      const other = await ok(submitPermit(newPerson(CHILD), asEndorsee(worker, "OTHER")));
      await refused(approvePermit(other.applicationNo, { relationshipCertificateNo: "X" }), 400, /only applies to the spouse or child/);
      const stepchild = await ok(approvePermit(other.applicationNo, {}));

      const expected = [`DAUGHTER ${child.uin} DECLARED`, `WIFE ${wife.uin} CERTIFICATE`];
      assert.deepEqual(await family(worker.uin), expected);
      assert.deepEqual(await family(wife.uin), [`HUSBAND ${worker.uin} CERTIFICATE`]);
      assert.deepEqual(await family(stepchild.uin), []);
      assert.equal((await person(child.uin)).father_uin, worker.uin);
      await ok(withdraw(worker.permitNo));
      assert.deepEqual(await family(worker.uin), expected);
    },

    "a renewal can prove a declared relationship, but never weakens one": async () => {
      const worker = await permit(newPerson(ADULT));
      const child = await endorsee(worker);
      const renew = async (permitNo: string, decision: object): Promise<string> => {
        const { applicationNo } = await ok(
          post("immigration/renewals", { previousPermitNo: permitNo, validFrom: today, validUntil: inYears(1) }),
        );
        return (await ok(approvePermit(applicationNo, decision))).permitNo;
      };
      const renewed = await renew(child.permitNo, { relationshipCertificateNo: "FOREIGN-1" });
      assert.deepEqual(await family(child.uin), [`MOTHER ${worker.uin} CERTIFICATE`]);
      await renew(renewed, {});
      assert.deepEqual(await family(child.uin), [`MOTHER ${worker.uin} CERTIFICATE`]);
    },

    "parents on an application matched to an existing person are kept": async () => {
      const [mother, adult] = [await islander(), await islander()];
      await ok(endStatus(adult.cardNo, "RENOUNCED"));
      const { applicationNo } = await ok(submitPermit(adult.who, { motherUin: mother.uin }));
      await ok(approvePermit(applicationNo, { matchedUin: adult.uin }));
      assert.deepEqual(await family(adult.uin), [`MOTHER ${mother.uin} DECLARED`]);
      assert.equal((await person(adult.uin)).mother_uin, mother.uin);

      const self = await permit(newPerson(ADULT));
      const own = await ok(submitPermit(self.who, { motherUin: self.uin, permitType: "HOME_OWNER" }));
      await refused(approvePermit(own.applicationNo, { matchedUin: self.uin }), 400, /own parent/);
    },

    "a second mother is flagged, and the Civil Registry's record wins": async () => {
      const [mother, worker] = [await permit(newPerson(ADULT)), await permit(newPerson(ADULT))];
      const child = await birth({ motherUin: mother.uin });
      const who = newPerson(today);
      const { applicationNo } = await ok(
        submitPermit(who, { ...asEndorsee(worker, "CHILD"), birthCertificateNo: child.certificateNo }),
      );
      await ok(approvePermit(applicationNo, { relationshipCertificateNo: "FOREIGN-2" }));
      assert.deepEqual(
        await family(child.uin),
        [`MOTHER ${mother.uin} CIVIL_REGISTRY`, `MOTHER ${worker.uin} CERTIFICATE REVIEW`].sort(),
      );
      assert.equal((await person(child.uin)).mother_uin, mother.uin);
    },

    "two current spouses are both flagged, and a death ends the marriage but not parenthood": async () => {
      const worker = await permit({ ...newPerson(ADULT), sex: "M" });
      const first = await endorsee(worker, ADULT, "SPOUSE");
      const second = await endorsee(worker, ADULT, "SPOUSE");
      const child = await endorsee(worker);
      for (const { uin } of [first, second]) {
        assert.deepEqual(await family(uin), [`HUSBAND ${worker.uin} DECLARED REVIEW`]);
      }
      await death(first);
      assert.deepEqual(await family(first.uin), [`HUSBAND ${worker.uin} DECLARED ENDED`]);
      assert.deepEqual(await family(second.uin), [`HUSBAND ${worker.uin} DECLARED`]);
      await death(worker);
      assert.deepEqual(await family(second.uin), [`HUSBAND ${worker.uin} DECLARED ENDED`]);
      assert.deepEqual(await family(child.uin), [`FATHER ${worker.uin} DECLARED`]);
    },

    "every lookup is recorded, and an unknown UIN is refused": async () => {
      const { uin } = await islander();
      const before = await audited("RELATIONSHIPS_VIEWED");
      await family(uin);
      await family(uin);
      assert.equal(await audited("RELATIONSHIPS_VIEWED"), before + 2);
      await refused(post("npr/relationships/lookup", { uin: "UIN-NONE" }), 404, /Not in the population registry/);
    },
  },

  Portal: {
    "an account needs the right password, and locks after repeated failures": async () => {
      const couple = await portalUser("COUPLE");
      assert.equal((await ok(couple.get("me"))).account.email, couple.email);
      const account = { accountType: "COUPLE", fullName: "A", email: couple.email, password: PASSWORD };
      await refused(post("portal/accounts", account), 409, /already an account/);
      await refused(post("portal/accounts", { ...account, email: "x@example.test", password: "short" }), 400, /at least/);
      const tryLogin = () => post("portal/login", { email: couple.email, password: "wrong-password" });
      for (let i = 0; i < 5; i++) await refused(tryLogin(), 401, /Wrong email address or password/);
      await refused(post("portal/login", { email: couple.email, password: PASSWORD }), 429, /Too many/);
      const [stored] = await rows(pools.portal, "SELECT password_hash FROM accounts WHERE email = $1", couple.email);
      assert.ok(!stored.password_hash.includes(PASSWORD));

      await ok(couple.post("logout"));
      await refused(couple.get("me"), 401, /Log in first/);
      await refused(post("portal/marriage-applications", { parties: [visitor(), visitor()] }), 401, /Log in first/);
    },

    "a marriage officer can do nothing until the registry approves the account": async () => {
      const officer = await portalUser("MARRIAGE_OFFICER", false);
      const apply = { parties: [visitor(), visitor()], contactEmail: "c@example.test" };
      await refused(officer.post("marriage-applications", apply), 403, /not approved/);
      await refused(officer.get("licences/ML-1"), 403, /not approved/);
    },
  },

  Marriage: {
    "a couple applies with digital IDs, marries and downloads the certificate once": async () => {
      const [bride, groom] = [await cardHolder("F"), await cardHolder("M")];
      const couple = await portalUser("COUPLE");
      await refused(
        couple.post("marriage-applications", { parties: [bride.party, { ...groom.party, digitalId: bride.party.digitalId }] }),
        403,
        /don't match/,
      );
      await refused(couple.post("marriage-applications", { parties: [bride.party, visitor()] }), 403, /marriage officer or registrar/);
      const { applicationNo } = await ok(couple.post("marriage-applications", { parties: [bride.party, groom.party] }));
      await refused(couple.post("marriage-applications", { parties: [bride.party, groom.party] }), 409, /another marriage application/);

      const { licenceNo } = await onlyOneSucceeds(() => registry(`marriage-applications/${applicationNo}/issue-licence`));
      const [mine] = (await ok(couple.get("me"))).applications;
      assert.deepEqual([mine.status, mine.licenceNo], ["LICENSED", licenceNo]);
      assert.match(await ok(couple.get(`licences/${licenceNo}/document`)), /Marriage licence/);
      await refused((await portalUser("COUPLE")).get(`licences/${licenceNo}/document`), 404, /not found/);
      await refused(couple.post(`licences/${licenceNo}/marriage-record`, ceremony()), 403, /Only a marriage officer/);

      const officer = await portalUser("MARRIAGE_OFFICER");
      assert.equal((await ok(officer.get(`licences/${licenceNo}`))).parties.length, 2);
      const record = (details: object) => officer.post(`licences/${licenceNo}/marriage-record`, { ...ceremony(), ...details });
      await refused(record({ marriageDate: inDays(-1) }), 409, /is valid from/);
      await refused(record({ marriageDate: inDays(1) }), 400, /not in the future/);
      await refused(record({ witnessTwo: "first witness" }), 400, /two different people/);
      await ok(record({}));
      assert.deepEqual(await family(bride.uin), []);

      const { certificateNo } = await onlyOneSucceeds(() => registry(`marriage-applications/${applicationNo}/register`));
      assert.deepEqual(await family(bride.uin), [`HUSBAND ${groom.uin} CIVIL_REGISTRY`]);
      assert.deepEqual(await family(groom.uin), [`WIFE ${bride.uin} CIVIL_REGISTRY`]);
      assert.equal(await maritalStatus(bride.uin), "MARRIED");

      const code = await codeFor(certificateNo);
      const download = (given: string) =>
        fetch(`${BASE_URL}/api/v1/portal/certificates/download`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ certificateNo, code: given }),
        });
      assert.equal((await download("WRONGCODE2")).status, 403);
      const certificate = await download(code);
      assert.equal(certificate.status, 200);
      assert.match(await certificate.text(), /Marriage certificate/);
      assert.equal((await download(code)).status, 403);

      await ok(post(`civil-registry/certificates/${certificateNo}/send-code`, { email: couple.email }));
      assert.equal((await download(await codeFor(certificateNo))).status, 200);
      await refused(couple.post("marriage-applications", { parties: [bride.party, groom.party] }), 409, /already married/);
    },

    "an officer vouches for visitors, who cannot marry twice": async () => {
      const officer = await portalUser("REGISTRAR");
      const [islanderBride, groom] = [await islander("DESCENT"), visitor()];
      await refused(
        officer.post("marriage-applications", { parties: [resident(islanderBride, CHILD), groom], contactEmail: "c@example.test" }),
        409,
        /different date of birth/,
      );
      await refused(
        officer.post("marriage-applications", { parties: [resident(islanderBride), { ...groom, freeToMarryDocNo: "" }], contactEmail: "c@example.test" }),
        400,
        /freeToMarryDocNo is required/,
      );
      await refused(officer.post("marriage-applications", { parties: [resident(islanderBride), groom] }), 400, /contactEmail is required/);
      await marry(officer, [resident(islanderBride), groom]);
      // The NPR only links people who have a UIN, but knows that she is married.
      assert.deepEqual(await family(islanderBride.uin), []);
      assert.equal(await maritalStatus(islanderBride.uin), "MARRIED");
      for (const again of [resident(islanderBride), groom]) {
        await refused(
          officer.post("marriage-applications", { parties: [again, visitor()], contactEmail: "c@example.test" }),
          409,
          /already married/,
        );
      }
      // A marriage is neither a birth nor a death, so it must not enrol anyone at NHIP.
      await ok(post("step2/nhip/sync"));
      assert.equal(await nhipMember(islanderBride.uin), undefined);
    },

    "close relatives, children and the dead cannot marry": async () => {
      const officer = await portalUser("MARRIAGE_OFFICER");
      const apply = (...parties: object[]) =>
        officer.post("marriage-applications", { parties, contactEmail: "c@example.test" });
      const mother = await islander("DESCENT", newPerson(inYears(-60)));
      const [a, b] = [await birth({ motherUin: mother.uin }, inYears(-30)), await birth({ motherUin: mother.uin }, inYears(-28))];
      await ok(nameChild(a.certificateNo, "Sister"));
      await ok(nameChild(b.certificateNo, "Brother"));
      await refused(apply(resident(a, inYears(-30)), resident(b, inYears(-28))), 409, /too closely related/);
      await refused(apply(resident(a, inYears(-30)), resident(mother, inYears(-60))), 409, /too closely related/);
      await refused(apply({ ...visitor(), dateOfBirth: inYears(-17) }, visitor()), 409, /under 18/);
      const same = visitor();
      await refused(apply(same, same), 400, /two different people/);
      await death(b);
      await refused(apply(resident(b, inYears(-28)), visitor()), 409, /registered as deceased/);
    },

    "a registrar can refuse a licence and return a marriage record": async () => {
      const officer = await portalUser("MARRIAGE_OFFICER");
      const parties = [visitor(), visitor()];
      const apply = () => officer.post("marriage-applications", { parties, contactEmail: "c@example.test" });
      const first = await ok(apply());
      await refused(registry(`marriage-applications/${first.applicationNo}/reject`, { reason: " " }), 400, /reason is required/);
      await ok(registry(`marriage-applications/${first.applicationNo}/reject`, { reason: "Wrong document" }));
      await refused(registry(`marriage-applications/${first.applicationNo}/issue-licence`), 409, /is rejected/);

      const { applicationNo, licenceNo } = await solemnize(officer, parties);
      await ok(registry(`marriage-applications/${applicationNo}/return`, { reason: "Witness name missing" }));
      await refused(registry(`marriage-applications/${applicationNo}/register`), 409, /is licensed/);
      await ok(officer.post(`licences/${licenceNo}/marriage-record`, ceremony()));
      await ok(registry(`marriage-applications/${applicationNo}/register`));
    },

    "a registration that fails can be retried, and a death ends the marriage": async () => {
      const officer = await portalUser("MARRIAGE_OFFICER");
      const [wife, husband] = [await islander("DESCENT"), await islander("DESCENT", { ...newPerson(ADULT), sex: "M" })];
      const { applicationNo } = await solemnize(officer, [resident(wife), resident(husband)]);
      const register = () => registry(`marriage-applications/${applicationNo}/register`);
      await whileFailing(pools.nprNid, "vital_events", register);
      assert.deepEqual(await family(wife.uin), []);
      // Fails after the NPR has the marriage, as if the Civil Registry's own commit were lost.
      await whileFailing(pool, "audit_logs", register);
      const { certificateNo } = await ok(register());
      const { relationships } = await ok(post("npr/relationships/lookup", { uin: wife.uin }));
      assert.deepEqual(relationships.map((r: any) => r.certificateNo), [certificateNo]);

      await death(husband);
      assert.deepEqual(await family(wife.uin), [`HUSBAND ${husband.uin} CIVIL_REGISTRY ENDED`]);
      assert.equal(await maritalStatus(wife.uin), "WIDOWED");
      await marry(officer, [resident(wife), visitor()]);
    },

    "a permit renewal does not undo a registered marriage": async () => {
      const officer = await portalUser("MARRIAGE_OFFICER");
      const worker = await permit(newPerson(ADULT));
      await marry(officer, [resident(worker), visitor()]);
      const { applicationNo } = await ok(
        post("immigration/renewals", { previousPermitNo: worker.permitNo, validFrom: today, validUntil: inYears(1) }),
      );
      await ok(approvePermit(applicationNo, {}));
      assert.equal(await maritalStatus(worker.uin), "MARRIED");
    },
  },

  Divorce: {
    "a confirmed decree ends the marriage and shows both are free to marry": async () => {
      const officer = await portalUser("MARRIAGE_OFFICER");
      const [wife, husband] = [await islander("DESCENT"), await islander("DESCENT", { ...newPerson(ADULT), sex: "M" })];
      const marriage = await marry(officer, [resident(wife), resident(husband)]);
      const given = { marriageCertificateNo: marriage.certificateNo };
      await refused(decree({ ...given, decreeDate: inDays(-1) }), 409, /before the marriage/);
      await refused(decree({ partyOneUin: wife.uin, partyTwoUin: husband.uin, marriagePlace: "Abroad" }), 409, /use marriage certificate/);
      const { divorceRegNo } = await ok(decree(given));
      assert.deepEqual(await family(wife.uin), [`HUSBAND ${husband.uin} CIVIL_REGISTRY`]);

      const confirm = (officerId: string) => registry(`divorces/${divorceRegNo}/confirm`, { officerId, email: "d@example.test" });
      await refused(confirm("cr-test"), 409, /Someone other than/);
      await whileFailing(pools.nprNid, "vital_events", () => confirm("RG-TEST"));
      const out = await onlyOneSucceeds(() => confirm("RG-TEST"));
      assert.equal(out.noImpediment.length, 2);
      assert.match(await viewCertificate(out.certificateNo), /Divorce certificate/);
      assert.match(await viewCertificate(out.noImpediment[0].certificateNo), /no impediment/);
      assert.ok(await codeFor(out.certificateNo));
      assert.deepEqual(await family(wife.uin), [`HUSBAND ${husband.uin} CIVIL_REGISTRY ENDED`]);
      assert.equal(await maritalStatus(husband.uin), "DIVORCED");
      await refused(decree(given), 409, /already ended/);
      await marry(officer, [resident(wife), visitor()]);
    },

    "a decree can cover a marriage abroad, be cancelled, and is captured once": async () => {
      const worker = await permit({ ...newPerson(ADULT), sex: "M" });
      const wife = await endorsee(worker, ADULT, "SPOUSE");
      const decreeNo = unique("FD");
      const capture = () => decree({ decreeNo, partyOneUin: worker.uin, partyTwoUin: wife.uin, marriagePlace: "Kingston, Jamaica" });
      const first = await ok(capture());
      await refused(capture(), 409, /already been captured/);
      await ok(registry(`divorces/${first.divorceRegNo}/cancel`));
      const { divorceRegNo } = await ok(capture());
      await ok(registry(`divorces/${divorceRegNo}/confirm`, { officerId: "RG-TEST" }));
      const ended = [`HUSBAND ${worker.uin} DECLARED ENDED`];
      assert.deepEqual(await family(wife.uin), ended);

      // The renewal still names the sponsor as her husband.
      const { applicationNo } = await ok(
        post("immigration/renewals", { previousPermitNo: wife.permitNo, validFrom: today, validUntil: inYears(1) }),
      );
      await ok(approvePermit(applicationNo, {}));
      assert.deepEqual(await family(wife.uin), ended);
      assert.equal(await maritalStatus(wife.uin), "DIVORCED");

      const [one, two] = [await islander(), await islander("DESCENT", { ...newPerson(ADULT), sex: "M" })];
      const unknown = await ok(decree({ partyOneUin: one.uin, partyTwoUin: two.uin, marriagePlace: "Nassau" }));
      await ok(registry(`divorces/${unknown.divorceRegNo}/confirm`, { officerId: "RG-TEST" }));
      assert.deepEqual(await family(one.uin), [`HUSBAND ${two.uin} CIVIL_REGISTRY ENDED`]);
      const visitorSpouse = await ok(decree({ partyOneUin: one.uin, partyTwoName: "Someone Abroad", marriagePlace: "Nassau" }));
      const { noImpediment } = await ok(registry(`divorces/${visitorSpouse.divorceRegNo}/confirm`, { officerId: "RG-TEST" }));
      assert.equal(noImpediment.length, 1);
    },
  },

  Adoption: {
    "a child born here gets the new name, parents and certificates": async () => {
      const [birthMother, mother, father] = [await islander(), await islander(), await islander("DESCENT", { ...newPerson(ADULT), sex: "M" })];
      const child = await birth({ motherUin: birthMother.uin });
      const details = { bornInTci: true, uin: child.uin, dateOfBirth: today };
      const parents = [asParent(mother), asParent(father)];
      await refused(adopt(details, parents), 409, /Register the name/);
      await ok(nameChild(child.certificateNo, "Oldname"));
      await refused(adopt({ ...details, dateOfBirth: inDays(-1) }, parents), 409, /different date of birth/);
      await refused(adopt(details, [asParent(birthMother)]), 409, /already the child's parent/);
      await refused(adopt(details, [asParent(mother), asParent(mother)]), 400, /two different people/);
      const otherCard = (await ok(enrol(mother, biometrics()))).cardNo;
      await refused(adopt(details, [{ ...asParent(father), identityDocumentNo: otherCard }]), 409, /does not belong/);

      const decreeNo = unique("AO");
      const register = () => adopt(details, [{ ...asParent(mother), identityDocumentNo: otherCard }, asParent(father)], { decreeNo, email: "p@example.test" });
      await whileFailing(pools.nprNid, "vital_events", register);
      assert.deepEqual(await family(child.uin), [`MOTHER ${birthMother.uin} CIVIL_REGISTRY`]);
      const adopted = await ok(register());
      assert.deepEqual(
        await family(child.uin),
        [`FATHER ${father.uin} CIVIL_REGISTRY`, `MOTHER ${mother.uin} CIVIL_REGISTRY`].sort(),
      );
      // Neither the child nor the birth mother shows the other any more.
      assert.deepEqual(await family(birthMother.uin), []);
      const now = await person(child.uin);
      assert.deepEqual([now.full_name, now.mother_uin, now.father_uin], ["Newname Adopted", mother.uin, father.uin]);
      assert.equal(now.islander_status, "ISLANDER");

      assert.match(await viewCertificate(adopted.certificateNo), /Adoption certificate/);
      const birthCertificate = await viewCertificate(adopted.birthCertificateNo);
      assert.match(birthCertificate, /Newname Adopted/);
      assert.doesNotMatch(birthCertificate, /adoption|Oldname/i);
      assert.ok(await codeFor(adopted.birthCertificateNo));
      const state: any = await (await fetch(`${BASE_URL}/api/v1/step2/state`)).json();
      assert.deepEqual(
        state.birthRecords.filter((b: any) => b.child_uin === child.uin).map((b: any) => b.certificate_no),
        [adopted.birthCertificateNo],
      );
      await refused(register(), 409, /already registered/);
    },

    "a birth parent stays a parent when a step-parent adopts": async () => {
      const [mother, birthFather, stepfather] = [
        await islander(),
        await islander("DESCENT", { ...newPerson(ADULT), sex: "M" }),
        await islander("DESCENT", { ...newPerson(ADULT), sex: "M" }),
      ];
      const child = await birth({ motherUin: mother.uin, fatherUin: birthFather.uin });
      await ok(nameChild(child.certificateNo, "Stepchild"));
      await ok(adopt({ bornInTci: true, uin: child.uin, dateOfBirth: today }, [asParent(mother, false), asParent(stepfather)]));
      assert.deepEqual(
        await family(child.uin),
        [`FATHER ${stepfather.uin} CIVIL_REGISTRY`, `MOTHER ${mother.uin} CIVIL_REGISTRY`].sort(),
      );
      const { relationships } = await ok(post("npr/relationships/lookup", { uin: child.uin }));
      const held = relationships.find((r: any) => r.uin === mother.uin);
      assert.equal(held.certificateNo, child.certificateNo);
    },

    "a child born abroad gets a UIN, after the duplicate check": async () => {
      const mother = await islander();
      const child = {
        bornInTci: false,
        previousName: unique("Child Abroad"),
        dateOfBirth: CHILD,
        sex: "M",
        placeOfBirth: "Cap-Haïtien, Haiti",
        citizenship: "Haitian",
      };
      const adopted = await ok(adopt(child, [asParent(mother)]));
      const now = await person(adopted.uin);
      assert.deepEqual([now.full_name, now.citizenship, now.islander_status], ["Newname Adopted", "Turks and Caicos Islands", "ISLANDER"]);
      assert.deepEqual(await family(adopted.uin), [`MOTHER ${mother.uin} CIVIL_REGISTRY`]);
      assert.match(await viewCertificate(adopted.birthCertificateNo), /Cap-Haïtien, Haiti/);

      const twelve = { ...child, previousName: unique("Older"), dateOfBirth: inYears(-13) };
      await refused(adopt(twelve, [asParent(mother)]), 422, /BIOMETRIC_DEDUP_REQUIRED/);
      await ok(adopt({ ...twelve, abisSearchRef: unique("ABIS") }, [asParent(mother)]));
      await refused(adopt({ ...child, dateOfBirth: inYears(-18) }, [asParent(mother)]), 409, /already 18/);
    },

    "a permit holder's child keeps their UIN, and the adopted name survives a renewal": async () => {
      const [worker, mother] = [await permit(newPerson(ADULT)), await permit(newPerson(ADULT))];
      const held = await endorsee(worker);
      const child = {
        bornInTci: false,
        previousName: `${held.who.firstName} ${held.who.surname}`,
        dateOfBirth: CHILD,
        sex: "F",
        placeOfBirth: "Kingston, Jamaica",
      };
      const refusal = await refused(adopt(child, [asParent(mother)]), 409, /POSSIBLE_DUPLICATE/);
      assert.deepEqual(refusal.candidates.map((c: any) => c.uin), [held.uin]);
      const adopted = await ok(adopt({ ...child, matchedUin: held.uin }, [asParent(mother)]));
      assert.equal(adopted.uin, held.uin);

      const { applicationNo } = await ok(
        post("immigration/renewals", { previousPermitNo: held.permitNo, validFrom: today, validUntil: inYears(1) }),
      );
      await ok(approvePermit(applicationNo, {}));
      assert.equal((await person(held.uin)).full_name, "Newname Adopted");
      assert.deepEqual(await family(held.uin), [`MOTHER ${mother.uin} CIVIL_REGISTRY`]);
      // Adopted by a permit holder, so not an Islander.
      assert.equal((await person(held.uin)).islander_status, null);
      assert.equal(adopted.islanderCardNo, null);
    },

    "a child adopted by an Islander becomes one from the decree, and their permit ends": async () => {
      const [worker, mother] = [await permit(newPerson(ADULT)), await islander()];
      const held = await endorsee(worker);
      const child = {
        bornInTci: false,
        previousName: `${held.who.firstName} ${held.who.surname}`,
        dateOfBirth: CHILD,
        sex: "F",
        placeOfBirth: "Kingston, Jamaica",
        matchedUin: held.uin,
      };
      const decreeNo = unique("AO");
      const decreeDate = inDays(-20);
      const register = () => adopt(child, [asParent(mother)], { decreeNo, decreeDate });
      // Fails after the Civil Registry's and some of the other agencies' writes.
      await whileFailing(pools.nib, "nib_members", register);
      const adopted = await ok(register());
      assert.ok(adopted.islanderCardNo && adopted.nidCardNo && adopted.nibMemberNo);
      assert.equal(await activeIslanderCard(held.uin), adopted.islanderCardNo);
      const cards = await rows(
        pools.islanderStatus,
        "SELECT qualifying_route, first_name, relative_relation FROM islander_status_applications WHERE uin = $1",
        held.uin,
      );
      assert.deepEqual(cards, [{ qualifying_route: "ADOPTION", first_name: "Newname", relative_relation: "PARENT" }]);
      const [permitNow] = await rows(pools.immigration, "SELECT status FROM permits WHERE permit_no = $1", held.permitNo);
      assert.equal(permitNow.status, "SUPERSEDED");
      const events = await rows(
        pools.nprNid,
        "SELECT effective_date::text AS date FROM residency_events WHERE uin = $1 AND event_type = 'ISLANDER_STATUS_GRANTED'",
        held.uin,
      );
      assert.deepEqual(events, [{ date: decreeDate }]);

      // Giving up the status puts the earlier citizenship back; a new adoption grants it again.
      await ok(endStatus(adopted.islanderCardNo, "RENOUNCED"));
      assert.equal((await person(held.uin)).islander_status, "RENOUNCED");
      const again = await ok(
        adopt({ bornInTci: true, uin: held.uin, dateOfBirth: CHILD }, [asParent(await islander())]),
      );
      assert.equal((await person(held.uin)).islander_status, "ISLANDER");
      assert.notEqual(again.islanderCardNo, adopted.islanderCardNo);
    },

    "only an adopter who was an Islander on the day of the decree passes the status on": async () => {
      const abroad = (dateOfBirth = CHILD) => ({
        bornInTci: false,
        previousName: unique("Child"),
        dateOfBirth,
        sex: "F",
        placeOfBirth: "Nassau, Bahamas",
      });
      const status = async (uin: string) => (await person(uin)).islander_status;

      // Became an Islander by descent today, after the decree.
      const later = await islander("DESCENT");
      const early = await ok(adopt(abroad(), [asParent(later)], { decreeDate: inDays(-1) }));
      assert.equal(await status(early.uin), null);

      // The Islander is the birth parent who stays; the one adopting is a permit holder.
      const [mother, stepfather] = [await islander(), await permit({ ...newPerson(ADULT), sex: "M" })];
      await refused(adopt(abroad(), [asParent(mother, false)]), 400, /At least one parent must be adopting/);
      const stepchild = await ok(adopt(abroad(), [asParent(mother, false), asParent(stepfather)]));
      assert.equal(await status(stepchild.uin), null);
      const basis = await rows(
        pools.nprNid,
        "SELECT person_uin, basis FROM person_relationships WHERE related_uin = $1 AND end_date IS NULL",
        stepchild.uin,
      );
      assert.equal(basis.find((r) => r.person_uin === mother.uin)!.basis, "BIRTH");
      assert.equal(basis.find((r) => r.person_uin === stepfather.uin)!.basis, "ADOPTION");

      // Someone who gave up the status can't pass it on afterwards.
      const former = await islander();
      await ok(endStatus(former.cardNo, "RENOUNCED"));
      const none = await ok(adopt(abroad(), [asParent(former)]));
      assert.equal(await status(none.uin), null);

      // From 12 there is an Islander card, but the NID card needs an enrolment in person.
      const teenager = await ok(adopt({ ...abroad(inYears(-13)), abisSearchRef: unique("ABIS") }, [asParent(mother)]));
      assert.equal(await status(teenager.uin), "ISLANDER");
      assert.ok(teenager.islanderCardNo);
      assert.equal(teenager.nidCardNo, null);
    },
  },

  NID: {
    "a UIN finds the person's details in the NPR, and says what a card needs": async () => {
      const adult = await islander();
      const found = await ok(post("nid/lookup", { uin: ` ${adult.uin} ` }));
      assert.deepEqual(found, {
        uin: adult.uin,
        firstName: adult.who.firstName,
        surname: adult.who.surname,
        dateOfBirth: ADULT,
        sex: adult.who.sex,
        citizenship: "Turks and Caicos Islands",
        residencyBasis: "ISLANDER",
        biometrics: "NEEDED",
        cardValidUntil: inYears(10),
        currentCard: null,
      });
      const { cardNo, validUntil } = await ok(enrol(adult, biometrics()));
      const again = await ok(post("nid/lookup", { uin: adult.uin }));
      assert.equal(again.biometrics, "ON_FILE");
      assert.deepEqual(again.currentCard, { cardNo, validUntil });

      const child = await islander("DESCENT", newPerson(CHILD));
      assert.equal((await ok(post("nid/lookup", { uin: child.uin }))).biometrics, "NOT_NEEDED");

      await refused(post("nid/lookup", { uin: "UIN-NONE" }), 404, /Not in the population registry/);
      const former = await permit(newPerson(ADULT));
      await ok(withdraw(former.permitNo));
      await refused(post("nid/lookup", { uin: former.uin }), 409, /No Islander Status or permit/);
      const unnamed = await birth({ motherUin: adult.uin });
      await refused(post("nid/lookup", { uin: unnamed.uin }), 409, /no first name and surname/);
      await refused(enrol(unnamed), 409, /no first name and surname/);
    },

    "a card carries the NPR's details, and needs a photo and fingerprints once from age 12": async () => {
      const adult = await islander();
      await refused(enrol(adult), 400, /photo and fingerprintRef are required/);
      await refused(enrol(adult, { ...biometrics(), fingerprintRef: " " }), 400, /photo and fingerprintRef are required/);
      await refused(enrol(adult, { ...biometrics(), photo: btoa("<html>") }), 400, /must be a JPEG/);
      await refused(enrol({ uin: "UIN-NONE" }), 404, /Not in the population registry/);

      const card = await ok(enrol(adult, biometrics()));
      assert.equal(card.validUntil, inYears(10));
      const printed = await nidCard(card.cardNo);
      assert.equal(printed.full_name, (await person(adult.uin)).full_name);
      assert.equal(printed.date_of_birth, ADULT);
      await refused(enrol(adult), 409, /give a reason to replace it/);
      const replacement = await ok(enrol(adult, { replaceReason: "Lost" }));
      assert.equal((await nidCard(card.cardNo)).status, "REPLACED");
      assert.equal(replacement.digitalId, card.digitalId);
    },

    "the photo is saved once and shown on every card the person gets": async () => {
      const photoOf = (cardNo: string) => fetch(`${BASE_URL}/api/v1/nid/cards/${cardNo}/photo`);
      const adult = await islander();
      const first = await ok(enrol(adult, { photo: jpeg("first").toString("base64"), fingerprintRef: unique("FP") }));
      const second = await ok(enrol(adult, { ...biometrics(), replaceReason: "Lost" }));
      for (const { cardNo } of [first, second]) {
        const res = await photoOf(cardNo);
        assert.equal(res.headers.get("content-type"), "image/jpeg");
        assert.deepEqual(Buffer.from(await res.arrayBuffer()), jpeg("first"));
      }
      const child = await ok(enrol(await islander("DESCENT", newPerson(CHILD))));
      assert.equal((await photoOf(child.cardNo)).status, 404);

      const views = await audited("NID_PHOTO_VIEWED");
      await photoOf(first.cardNo);
      await photoOf(first.cardNo);
      assert.equal(await audited("NID_PHOTO_VIEWED"), views + 2);
    },

    "a card ends with the permit, or at 12; a digital ID is issued from 14": async () => {
      const worker = await permit(newPerson(ADULT));
      assert.equal((await ok(enrol(worker, biometrics()))).validUntil, inYears(1));

      for (const [age, hasDigitalId] of [[13, false], [14, true]] as const) {
        const teen = await islander("DESCENT", newPerson(inYears(-age)));
        assert.equal((await ok(enrol(teen, biometrics()))).digitalId !== null, hasDigitalId, `age ${age}`);
      }
      const child = await islander("DESCENT", newPerson(CHILD));
      const card = await ok(enrol(child));
      assert.equal(card.validUntil, addYears(CHILD, 12));
      await refused(post(`nid/cards/${card.cardNo}/digital-id`), 409, /from age 14/);
    },
  },

  NIB: {
    "a UIN finds the person with their NID photo, and they join once": async () => {
      const holder = await islander();
      const lookup = (uin: string) => post("nib/lookup", { uin });
      assert.equal((await ok(lookup(holder.uin))).card, null);
      await refused(joinNib(holder), 409, /no valid NID card/);
      await refused(lookup("UIN-NONE"), 404, /Not in the population registry/);

      const { cardNo } = await ok(enrol(holder, { ...biometrics(), photo: jpeg("holder").toString("base64") }));
      const found = await ok(lookup(holder.uin));
      assert.equal(found.firstName, holder.who.firstName);
      assert.deepEqual([found.card.cardNo, found.card.hasPhoto, found.memberNo], [cardNo, true, null]);
      const photo = await fetch(`${BASE_URL}/api/v1/nib/cards/${cardNo}/photo`);
      assert.deepEqual(Buffer.from(await photo.arrayBuffer()), jpeg("holder"));

      const { memberNo } = await ok(joinNib(holder));
      await refused(joinNib(holder), 409, /already member/);
      assert.equal((await ok(lookup(holder.uin))).memberNo, memberNo);
      const member = await nibMember(holder.uin);
      assert.equal(member.address, holder.who.address);
      assert.equal(member.residency_basis, "ISLANDER");
      assert.equal(member.nid_card_no, cardNo);
    },

    "a change in the NPR waits until it is pushed, and is then listed as received": async () => {
      const holder = await islander();
      await ok(enrol(holder, biometrics()));
      await ok(joinNib(holder));
      assert.deepEqual(await updatesFor("nib", "waiting", holder.uin), []);

      const address = unique("New address");
      await ok(changeInNpr(holder, "ADDRESS", address));
      await refused(changeInNpr(holder, "ADDRESS", address), 409, /already has that value/);
      const changes = [{ field: "Address", from: holder.who.address, to: address }];
      assert.deepEqual(await updatesFor("nib", "waiting", holder.uin), [changes]);
      assert.equal((await nibMember(holder.uin)).address, holder.who.address);

      await ok(post("nib/refresh"));
      assert.equal((await nibMember(holder.uin)).address, address);
      assert.deepEqual(await updatesFor("nib", "waiting", holder.uin), []);
      assert.deepEqual(await updatesFor("nib", "received", holder.uin), [changes]);

      const surname = unique("Married");
      await ok(changeInNpr(holder, "SURNAME", surname));
      await ok(post("nib/refresh"));
      assert.equal((await nibMember(holder.uin)).full_name, `${holder.who.firstName} ${surname}`);
      await refused(changeInNpr({ uin: "UIN-NONE" }, "ADDRESS", address), 404, /Not in the population registry/);
    },

    "losing a permit closes the NID card and makes the member inactive at the next refresh": async () => {
      const worker = await permit(newPerson(ADULT));
      const { cardNo } = await ok(enrol(worker, biometrics()));
      await ok(joinNib(worker));
      const late = await permit(newPerson(ADULT));
      await ok(enrol(late, biometrics()));

      await ok(withdraw(worker.permitNo));
      await ok(withdraw(late.permitNo));
      await refused(joinNib(late), 409, /No Islander Status or permit/);

      assert.ok((await ok(post("nid/refresh"))).closed.includes(cardNo));
      await ok(post("nib/refresh"));
      assert.equal((await nidCard(cardNo)).status, "CANCELLED");
      assert.equal((await nibMember(worker.uin)).status, "INACTIVE");
      assert.deepEqual((await ok(post("nib/refresh"))).updated, []);
    },
  },

  NHIP: {
    "a person with an NID card is enrolled once, and gets the NPR's changes when pushed": async () => {
      const holder = await islander();
      await refused(joinNhip(holder), 409, /no valid NID card/);
      await ok(enrol(holder, biometrics()));
      assert.equal((await ok(post("nhip/lookup", { uin: holder.uin }))).card.hasPhoto, true);
      const { memberNo } = await ok(joinNhip(holder));
      await refused(joinNhip(holder), 409, new RegExp(`already member ${memberNo}`));

      const address = unique("New address");
      await ok(changeInNpr(holder, "ADDRESS", address));
      assert.equal((await updatesFor("nhip", "waiting", holder.uin)).length, 1);
      await ok(post("nhip/refresh"));
      assert.equal((await nhipMember(holder.uin)).address, address);
      assert.deepEqual(await updatesFor("nhip", "waiting", holder.uin), []);
      assert.equal((await updatesFor("nhip", "received", holder.uin)).length, 1);
    },

    "coverage is on hold while a member has no right to stay": async () => {
      const worker = await permit(newPerson(ADULT));
      await ok(enrol(worker, biometrics()));
      await ok(joinNhip(worker));
      const coverage = async () => {
        const member = await nhipMember(worker.uin);
        return [member.coverage_status, member.hold_reason];
      };
      await ok(withdraw(worker.permitNo));
      await ok(post("nhip/refresh"));
      assert.deepEqual(await coverage(), ["BILLING_HOLD", "NO_RIGHT_TO_STAY"]);

      const { applicationNo } = await ok(submitPermit(worker.who));
      await ok(approvePermit(applicationNo, { abisSearchRef: unique("ABIS"), matchedUin: worker.uin }));
      await ok(post("nhip/refresh"));
      assert.deepEqual(await coverage(), ["ACTIVE", null]);
    },

    "a newborn is enrolled by the push, and their name follows once registered": async () => {
      const child = await birth({ motherUin: (await islander()).uin });
      assert.equal((await updatesFor("nhip", "waiting", child.uin)).length, 1);
      await Promise.all([ok(post("nhip/refresh")), ok(post("step2/nhip/sync"))]);
      assert.equal((await nhipMember(child.uin)).residency_basis, "ISLANDER");
      assert.equal((await updatesFor("nhip", "received", child.uin)).length, 1);

      const firstName = unique("Baby");
      await ok(nameChild(child.certificateNo, firstName));
      await ok(post("nhip/refresh"));
      assert.ok((await nhipMember(child.uin)).full_name.startsWith(firstName));
    },

    "a death holds the coverage until an officer decides, once": async () => {
      for (const [decision, status] of [["APPROVE", "TERMINATED"], ["REJECT", "ACTIVE"]] as const) {
        const holder = await islander();
        await ok(enrol(holder, biometrics()));
        await ok(joinNhip(holder));
        await death(holder);
        await Promise.all([ok(post("nhip/refresh")), ok(post("nhip/refresh"))]);
        assert.equal((await nhipMember(holder.uin)).hold_reason, "PENDING_DEATH_VERIFICATION");
        assert.equal((await rows(pools.nhip, "SELECT 1 FROM event_review_queue WHERE uin = $1", holder.uin)).length, 1);

        const queueId = await deathReview(holder.uin);
        await ok(post("nhip/review", { queueId, decision }));
        await refused(post("nhip/review", { queueId, decision }), 409, /not waiting/);
        await ok(post("nhip/refresh"));
        assert.equal((await nhipMember(holder.uin)).coverage_status, status);
      }
    },
  },

  "Daily updates": {
    "one run expires a permit, closes the NID card and makes the NIB member inactive": async () => {
      const worker = await permit(newPerson(ADULT));
      const { cardNo } = await ok(enrol(worker, biometrics()));
      await ok(joinNib(worker));
      await makeOverdue(worker);

      await dailyRunner(dailySteps(pools), recordingLog().log)();
      assert.deepEqual(await permitStatuses(worker.uin), ["EXPIRED"]);
      assert.equal((await nidCard(cardNo)).status, "CANCELLED");
      assert.equal((await nibMember(worker.uin)).status, "INACTIVE");
    },

    "each step runs once a day, and a failed one is retried without stopping the others": async () => {
      const ran: string[] = [];
      let day = "2026-01-01";
      let broken = true;
      const { log, errors } = recordingLog();
      const runDue = dailyRunner(
        [
          {
            name: "first",
            run: async () => {
              ran.push("first");
              if (broken) throw new Error("offline");
              return [];
            },
          },
          { name: "second", run: async () => (ran.push("second"), []) },
        ],
        log,
        () => day,
      );
      await runDue();
      assert.deepEqual(ran.splice(0), ["first", "second"]);
      assert.equal(errors.length, 1);
      broken = false;
      await runDue();
      assert.deepEqual(ran.splice(0), ["first"]);
      await runDue();
      assert.deepEqual(ran, []);
      day = "2026-01-02";
      await runDue();
      assert.deepEqual(ran, ["first", "second"]);
    },
  },

  // Must stay last: covers every row written by the tests above.
  Audit: {
    "the audit hash chain is intact": async () => {
      const result = await verifyAuditChain(pool);
      assert.ok(result.ok, result.ok ? "" : `chain broken at id=${result.failedId}: ${result.reason}`);
      assert.ok(result.rowCount > 0);
    },
  },
};

let passed = 0;
let failed = 0;
console.log(`Running agency tests against ${BASE_URL}`);
for (const [group, cases] of Object.entries(tests)) {
  console.log(`\n${group}`);
  for (const [name, run] of Object.entries(cases)) {
    try {
      await run();
      passed++;
      console.log(`  ✓ ${name}`);
    } catch (err) {
      failed++;
      console.error(`  ✗ ${name}\n    ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
await Promise.all([pool, ...Object.values(pools)].map((p) => p.end()));

console.log(`\n${passed}/${passed + failed} passed`);
process.exitCode = failed === 0 ? 0 : 1;
