// End-to-end tests for UIN allocation, Immigration, Islander Status, births, NID, NIB,
// NHIP and the daily updates, run against a live gateway. They create made-up people and
// briefly rename tables to simulate failures, so they only run where ALLOW_TEST_DATA=1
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

const endorsee = (sponsor: Permit, dateOfBirth: string = CHILD) =>
  permit(newPerson(dateOfBirth), { permitType: "ENDORSEE", sponsorPermitNo: sponsor.permitNo });

async function workerWithFamily() {
  const worker = await permit(newPerson(ADULT));
  return { worker, spouse: await endorsee(worker, inYears(-33)), child: await endorsee(worker) };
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
      const submit = (details: object) => submitPermit(newPerson(CHILD), { permitType: "ENDORSEE", ...details });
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
          permitType: "ENDORSEE",
          sponsorPermitNo: worker.permitNo,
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
