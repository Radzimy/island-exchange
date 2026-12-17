import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { createAgencyPools } from "../agencyPools.js";
import { pool } from "../db.js";
import { appendAuditLog } from "../services/agencyAudit.js";
import {
  allocateUin,
  ENTRY_POINTS,
  isCalendarDate,
  todayInTci,
  UinAllocationError,
  type EntryPoint,
} from "../services/uinAllocator.js";
import { inTransaction } from "../transaction.js";
import { AgencyError } from "../services/agencyCommon.js";
import { grantStatusAtBirth, nameChild, type ChildName } from "../services/births.js";
import { scheduleDailyUpdates } from "../services/dailyUpdates.js";
import { text } from "./agencySchemas.js";
import { dateFieldsScript } from "./dateFields.js";
import { immigrationRoutes } from "./immigration.js";
import { islanderStatusRoutes } from "./islanderStatus.js";
import { nibRoutes } from "./nib.js";
import { nidRoutes } from "./nid.js";

interface AllocateUinBody {
  idempotency_key: string;
  entry_point: EntryPoint;
  agency_record_ref: string;
  full_name?: string | null;
  date_of_birth?: string | null;
  sex?: string | null;
  mother_uin?: string | null;
  father_uin?: string | null;
  biometric_dedup?: {
    performed: boolean;
    abis_search_ref?: string | null;
    matched_uin?: string | null;
  } | null;
  duplicate_review?: { reviewed_by: string; not_duplicate_of: string[] } | null;
}

const nullableText = { type: ["string", "null"], maxLength: 200 };
const allocateUinBodySchema = {
  type: "object",
  required: ["idempotency_key", "entry_point", "agency_record_ref"],
  properties: {
    idempotency_key: { type: "string", minLength: 1, maxLength: 200 },
    entry_point: { type: "string", enum: ENTRY_POINTS },
    agency_record_ref: { type: "string", minLength: 1, maxLength: 200 },
    full_name: nullableText,
    date_of_birth: nullableText,
    sex: nullableText,
    mother_uin: nullableText,
    father_uin: nullableText,
    biometric_dedup: {
      type: ["object", "null"],
      required: ["performed"],
      properties: {
        performed: { type: "boolean" },
        abis_search_ref: nullableText,
        matched_uin: nullableText,
      },
    },
    duplicate_review: {
      type: ["object", "null"],
      required: ["reviewed_by", "not_duplicate_of"],
      properties: {
        reviewed_by: { type: "string", minLength: 1, maxLength: 200 },
        not_duplicate_of: { type: "array", maxItems: 100, items: { type: "string", maxLength: 200 } },
      },
    },
  },
};

interface CreateReturnBody {
  eventType: "BIRTH" | "DEATH";
  motherUin?: string | null;
  fatherUin?: string | null;
  subjectUin?: string | null;
  eventDate: string;
  sex?: "M" | "F" | "U";
}

const createReturnBodySchema = {
  type: "object",
  required: ["eventType", "eventDate"],
  properties: {
    eventType: { type: "string", enum: ["BIRTH", "DEATH"] },
    motherUin: nullableText,
    fatherUin: nullableText,
    subjectUin: nullableText,
    eventDate: { type: "string" },
    sex: { type: "string", enum: ["M", "F", "U"] },
  },
};

export async function step2Routes(app: FastifyInstance) {
  const baseUrl = process.env.DATABASE_URL || String((pool as { options?: { connectionString?: string } }).options?.connectionString || "postgresql://postgres:postgres@127.0.0.1:5432/postgres");
  const agencyPools = createAgencyPools(baseUrl);

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof UinAllocationError) {
      return reply.code(err.statusCode).send({ error: err.message, code: err.code, candidates: err.candidates });
    }
    if (err instanceof AgencyError) return reply.code(err.statusCode).send({ error: err.message });
    throw err;
  });

  await app.register(immigrationRoutes, { agencyPools });
  await app.register(islanderStatusRoutes, { agencyPools });
  await app.register(nidRoutes, { agencyPools });
  await app.register(nibRoutes, { agencyPools });
  scheduleDailyUpdates(app, agencyPools);

  app.post<{ Body: AllocateUinBody }>(
    "/api/v1/uin/allocate",
    { schema: { body: allocateUinBodySchema } },
    async (req, reply) => {
      const body = req.body;
      const dedup = body.biometric_dedup;
      const allocation = await allocateUin(agencyPools.nprNid, {
        idempotencyKey: body.idempotency_key,
        entryPoint: body.entry_point,
        agencyRecordRef: body.agency_record_ref,
        fullName: body.full_name ?? null,
        dateOfBirth: body.date_of_birth ?? null,
        sex: body.sex ?? null,
        motherUin: body.mother_uin ?? null,
        fatherUin: body.father_uin ?? null,
        biometricDedup: dedup
          ? {
              performed: dedup.performed,
              abisSearchRef: dedup.abis_search_ref ?? null,
              matchedUin: dedup.matched_uin ?? null,
            }
          : null,
        duplicateReview: body.duplicate_review
          ? {
              reviewedBy: body.duplicate_review.reviewed_by,
              notDuplicateOf: body.duplicate_review.not_duplicate_of,
            }
          : null,
      });

      // Also runs on replays: appendAuditLog skips requests it already recorded,
      // so a retry fills in the entry if the first attempt failed at this point.
      await appendAuditLog({
        sourceSystem: allocation.entryPoint,
        targetSystem: "NPR",
        action: allocation.outcome,
        requestId: `UIN-ALLOCATE:${body.idempotency_key.trim()}`,
        uinOrRef: allocation.uin,
        outcome: "SUCCESS",
        details: {
          agencyRecordRef: allocation.agencyRecordRef,
          biometricStatus: allocation.biometricStatus,
          abisSearchRef: allocation.abisSearchRef,
        },
      });

      const isNew = allocation.outcome === "NEW_UIN_ALLOCATED" && !allocation.idempotentReplay;
      reply.code(isNew ? 201 : 200);
      return allocation;
    },
  );

app.get("/api/v1/step2/state", async (_req, reply) => {
try {
  const [hospitalReturns, civilReturns, birthRecords, deathRecords, nprPeople, nhipMembers, nhipQueue, auditLogs] =
    await Promise.all([
      agencyPools.hospital.query(
        `SELECT id, hospital_return_no, event_type, subject_uin, mother_uin, father_uin,
                event_date, sex, facility_code, status, exchanged_request_id, created_at
         FROM vital_event_returns
         ORDER BY id ASC`
      ),
      agencyPools.civilRegistry.query(
        `SELECT id, request_id, source_system, hospital_return_no, event_type,
                subject_uin, mother_uin, father_uin, event_date, sex,
                verification_status, civil_status, certificate_no, created_at, committed_at
         FROM staged_vital_returns
         ORDER BY id DESC`
      ),
      agencyPools.civilRegistry.query(
        `SELECT id, birth_reg_no, certificate_no, child_uin, mother_uin, father_uin,
                date_of_birth, sex, place_of_birth, status, created_at
         FROM birth_records
         ORDER BY id DESC`
      ),
      agencyPools.civilRegistry.query(
        `SELECT id, death_reg_no, certificate_no, deceased_uin, date_of_death,
                place_of_death, status, created_at
         FROM death_records
         ORDER BY id DESC`
      ),
      agencyPools.nprNid.query(
        `SELECT uin, full_name, date_of_birth, date_of_death, sex, life_status,
                mother_uin, father_uin, updated_at
         FROM persons
         ORDER BY uin ASC`
      ),
      agencyPools.nhip.query(
        `SELECT member_no, uin, full_name, date_of_birth, date_of_death,
                coverage_status, hold_reason, last_npr_sync_at, updated_at
         FROM members
         ORDER BY member_no ASC`
      ),
      agencyPools.nhip.query(
        `SELECT id, event_id, uin, event_type, payload, review_status,
                reviewed_by, reviewed_at, created_at
         FROM event_review_queue
         ORDER BY id DESC`
      ),
      pool.query(
        `SELECT id, request_id, occurred_at, consumer_agency_id, provider_agency_id, service_id, purpose_code, http_status, latency_ms, prev_hash, entry_hash FROM audit_logs
         ORDER BY id DESC
         LIMIT 30`
      ),
    ]);

  return {
    hospitalReturns: hospitalReturns.rows,
    civilReturns: civilReturns.rows,
    birthRecords: birthRecords.rows,
    deathRecords: deathRecords.rows,
    nprPeople: nprPeople.rows,
    nhipMembers: nhipMembers.rows,
    nhipQueue: nhipQueue.rows,
    auditLogs: auditLogs.rows,
  };
} catch (err) {
  reply.code(500);
  return {
    error: err instanceof Error ? err.message : "Failed to load NPR state",
  };
}
});

app.post<{ Body: CreateReturnBody }>(
  "/api/v1/step2/hospital/create-return",
  { schema: { body: createReturnBodySchema } },
  async (req, reply) => {
    const { eventType, eventDate, sex } = req.body;
    const isBirth = eventType === "BIRTH";
    // A birth stores the parents and a death stores the deceased. The form pre-fills
    // a mother either way.
    const motherUin = isBirth ? req.body.motherUin?.trim() || null : null;
    const fatherUin = isBirth ? req.body.fatherUin?.trim() || null : null;
    const subjectUin = isBirth ? null : req.body.subjectUin?.trim() || null;

    if (isBirth && !motherUin) {
      reply.code(400);
      return { error: "motherUin is required for a birth" };
    }
    if (!isBirth && !subjectUin) {
      reply.code(400);
      return { error: "subjectUin is required for a death" };
    }
    const today = todayInTci();
    if (!isCalendarDate(eventDate) || eventDate > today) {
      reply.code(400);
      return { error: "eventDate must be a valid YYYY-MM-DD date that is not in the future" };
    }
    if (fatherUin) {
      const father = await agencyPools.nprNid.query("SELECT 1 FROM persons WHERE uin = $1", [fatherUin]);
      if (father.rows.length === 0) {
        reply.code(404);
        return { error: `Father ${fatherUin} is not in the population registry` };
      }
    }

    const idRes = await agencyPools.hospital.query<{ id: string }>(
      "SELECT nextval(pg_get_serial_sequence('vital_event_returns', 'id')) AS id"
    );
    const id = idRes.rows[0]!.id;
    const returnNo = `HOSP-${isBirth ? "BR" : "DR"}-${today.slice(0, 4)}-${id.padStart(4, "0")}`;

    const created = await agencyPools.hospital.query(
      `INSERT INTO vital_event_returns (
        id, hospital_return_no, event_type, subject_uin, mother_uin, father_uin, event_date, sex
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
      RETURNING hospital_return_no, status`,
      [id, returnNo, eventType, subjectUin, motherUin, fatherUin, eventDate, sex ?? "U"]
    );
    reply.code(201);
    return { hospitalReturnNo: created.rows[0].hospital_return_no, eventType, status: created.rows[0].status };
  }
);

app.post<{ Body: { hospitalReturnNo?: string } }>(
"/api/v1/step2/hospital/send-return",
async (req, reply) => {
  const hospitalReturnNo = req.body?.hospitalReturnNo?.trim();
  if (!hospitalReturnNo) {
    reply.code(400);
    return { error: "hospitalReturnNo is required" };
  }

  const hRes = await agencyPools.hospital.query(
    `SELECT * FROM vital_event_returns WHERE hospital_return_no = $1`,
    [hospitalReturnNo]
  );
  const ret = hRes.rows[0];
  if (!ret) {
    reply.code(404);
    return { error: `Hospital return ${hospitalReturnNo} not found` };
  }

  const requestId = `REQ-STEP2-${Date.now()}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
  let match: Record<string, unknown> = { status: "NOT_APPLICABLE" };

  if (ret.event_type === "BIRTH") {
    const mRes = await agencyPools.nprNid.query(
      `SELECT uin, full_name, life_status FROM persons WHERE uin = $1`,
      [ret.mother_uin]
    );
    match = mRes.rows[0]
      ? { matched: true, role: "MOTHER", person: mRes.rows[0] }
      : { matched: false, role: "MOTHER", uin: ret.mother_uin };
  } else if (ret.event_type === "DEATH") {
    const pRes = await agencyPools.nprNid.query(
      `SELECT uin, full_name, date_of_birth, life_status FROM persons WHERE uin = $1`,
      [ret.subject_uin]
    );
    match = pRes.rows[0]
      ? { matched: true, role: "DECEASED", person: pRes.rows[0] }
      : { matched: false, role: "DECEASED", uin: ret.subject_uin };
  }

  // A committed return already has a certificate, so it must not be staged again.
  const stagedRes = await agencyPools.civilRegistry.query(
    `INSERT INTO staged_vital_returns (
      request_id, source_system, hospital_return_no, event_type,
      subject_uin, mother_uin, father_uin, event_date, sex,
      verification_status, civil_status
    ) VALUES ($1,'HOSPITAL_HMS',$2,$3,$4,$5,$6,$7,$8,'VERIFIED_MATCH','PENDING_APPROVAL')
    ON CONFLICT (hospital_return_no) DO UPDATE SET
      request_id = EXCLUDED.request_id,
      verification_status = EXCLUDED.verification_status
    WHERE staged_vital_returns.civil_status <> 'COMMITTED'`,
    [
      requestId,
      ret.hospital_return_no,
      ret.event_type,
      ret.subject_uin,
      ret.mother_uin,
      ret.father_uin,
      ret.event_date,
      ret.sex,
    ]
  );
  if (stagedRes.rowCount === 0) {
    reply.code(409);
    return { error: `Hospital return ${hospitalReturnNo} is already committed by the Civil Registry` };
  }

  await agencyPools.hospital.query(
    `UPDATE vital_event_returns
     SET status = 'SENT_TO_EXCHANGE', exchanged_request_id = $1
     WHERE hospital_return_no = $2 AND status <> 'COMMITTED'`,
    [requestId, ret.hospital_return_no]
  );

  await appendAuditLog({
    actorRole: "HOSPITAL_CLERK",
    actorId: "HMS-PORTAL-01",
    sourceSystem: "HOSPITAL_HMS",
    targetSystem: "CIV_REG",
    action: "STAGE_VITAL_RETURN",
    requestId,
    uinOrRef: ret.subject_uin ?? ret.mother_uin ?? ret.hospital_return_no,
    outcome: "SUCCESS",
    details: { hospitalReturnNo: ret.hospital_return_no, eventType: ret.event_type, match },
  });

  return { requestId, hospitalReturnNo: ret.hospital_return_no, eventType: ret.event_type, match };
}
);

app.post<{ Body: { requestId?: string; childFullName?: string } }>(
"/api/v1/step2/civil/approve",
async (req, reply) => {
  const requestId = req.body?.requestId?.trim();
  if (!requestId) {
    reply.code(400);
    return { error: "requestId is required" };
  }

  // Locks the staged return until everything below has succeeded, so a double click
  // waits and is then refused. The other databases can't join this transaction;
  // their writes are repeatable, so a failed approval can be retried.
  return inTransaction(agencyPools.civilRegistry, async (civil) => {
    const sRes = await civil.query(
      `SELECT * FROM staged_vital_returns WHERE request_id = $1 FOR UPDATE`,
      [requestId]
    );
    const staged = sRes.rows[0];
    if (!staged) {
      reply.code(404);
      return { error: `Staged return ${requestId} not found` };
    }
    if (staged.civil_status === "COMMITTED") {
      reply.code(409);
      return { error: `Staged return ${requestId} is already committed (certificate ${staged.certificate_no})` };
    }

    const certNo = `CERT-2026-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
    let generatedUin: string | null = null;
    let islander = false;
    let eventType: string = staged.event_type;

    if (staged.event_type === "BIRTH") {
      // Keyed by the hospital return, which keeps its number when it is re-sent under a
      // new request ID, so one birth can never be given two UINs.
      const allocation = await allocateUin(agencyPools.nprNid, {
        idempotencyKey: `CIVIL_REGISTRY:BIRTH:${staged.hospital_return_no}`,
        entryPoint: "CIVIL_REGISTRY",
        agencyRecordRef: staged.hospital_return_no,
        fullName: req.body?.childFullName ?? null,
        dateOfBirth: staged.event_date,
        sex: staged.sex,
        motherUin: staged.mother_uin,
        fatherUin: staged.father_uin,
      });
      generatedUin = allocation.uin;
      const birthRegNo = `BR-2026-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;

      await civil.query(
        `INSERT INTO birth_records (
          birth_reg_no, certificate_no, child_uin, mother_uin, father_uin,
          date_of_birth, sex, place_of_birth, status
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,'TCI General Hospital','REGISTERED')`,
        [
          birthRegNo,
          certNo,
          generatedUin,
          staged.mother_uin,
          staged.father_uin,
          staged.event_date,
          staged.sex ?? "U",
        ]
      );

      await agencyPools.nprNid.query(
        `INSERT INTO vital_events (
          event_id, event_type, uin, event_date, certificate_no, source_system, nhip_synced
        ) VALUES ($1,'BIRTH_REGISTERED',$2,$3,$4,'CIV_REG',false)
        ON CONFLICT (event_id) DO UPDATE SET certificate_no = EXCLUDED.certificate_no`,
        [`EVT-${staged.hospital_return_no}`, generatedUin, staged.event_date, certNo]
      );

      islander = await grantStatusAtBirth(agencyPools, {
        child_uin: generatedUin,
        mother_uin: staged.mother_uin,
        father_uin: staged.father_uin,
        date_of_birth: staged.event_date,
      });
    } else if (staged.event_type === "DEATH") {
      const deathRegNo = `DR-2026-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
      generatedUin = staged.subject_uin;

      await civil.query(
        `INSERT INTO death_records (
          death_reg_no, certificate_no, deceased_uin, date_of_death, place_of_death, status
        ) VALUES ($1,$2,$3,$4,'TCI General Hospital','REGISTERED')`,
        [deathRegNo, certNo, staged.subject_uin, staged.event_date]
      );

      await agencyPools.nprNid.query(
        `UPDATE persons
         SET life_status = 'DECEASED', date_of_death = $1, updated_at = NOW()
         WHERE uin = $2`,
        [staged.event_date, staged.subject_uin]
      );

      await agencyPools.nprNid.query(
        `INSERT INTO vital_events (
          event_id, event_type, uin, event_date, certificate_no, source_system, nhip_synced
        ) VALUES ($1,'DEATH_REGISTERED',$2,$3,$4,'CIV_REG',false)
        ON CONFLICT (event_id) DO UPDATE SET certificate_no = EXCLUDED.certificate_no`,
        [`EVT-${staged.hospital_return_no}`, staged.subject_uin, staged.event_date, certNo]
      );
    }

    await civil.query(
      `UPDATE staged_vital_returns
       SET civil_status = 'COMMITTED', certificate_no = $1, committed_at = NOW()
       WHERE request_id = $2`,
      [certNo, requestId]
    );

    await agencyPools.hospital.query(
      `UPDATE vital_event_returns
       SET status = 'COMMITTED'
       WHERE hospital_return_no = $1`,
      [staged.hospital_return_no]
    );

    await appendAuditLog({
      actorRole: "CIVIL_REGISTRAR",
      actorId: "CR-OFFICER-01",
      sourceSystem: "CIV_REG",
      targetSystem: "NPR",
      action: "APPROVE_AND_COMMIT_VITAL_EVENT",
      requestId,
      uinOrRef: generatedUin ?? certNo,
      outcome: "SUCCESS",
      details: { hospitalReturnNo: staged.hospital_return_no, eventType, certificateNo: certNo, uin: generatedUin },
    });

    return { requestId, certificateNo: certNo, uin: generatedUin, eventType, islander };
  });
}
);

app.post<{ Params: { certificateNo: string }; Body: ChildName }>(
  "/api/v1/civil/births/:certificateNo/name",
  {
    schema: {
      body: {
        type: "object",
        required: ["firstName", "surname", "officerId"],
        properties: { firstName: text, middleName: nullableText, surname: text, officerId: text },
      },
    },
  },
  async (req) => nameChild(agencyPools, req.params.certificateNo, req.body)
);

app.post("/api/v1/step2/nhip/sync", async (_req, reply) => {
try {
  const pendingEvents = await agencyPools.nprNid.query(
    `SELECT ve.event_id, ve.event_type, ve.uin, ve.event_date, ve.certificate_no,
            p.full_name, p.date_of_birth, p.date_of_death, p.sex, p.life_status
     FROM vital_events ve
     LEFT JOIN persons p ON p.uin = ve.uin
     WHERE ve.nhip_synced = false
     ORDER BY ve.id ASC`
  );

  let queuedCount = 0;
  let enrolledCount = 0;

  for (const ev of pendingEvents.rows) {
    if (ev.event_type === "DEATH_REGISTERED") {
      await agencyPools.nhip.query(
        `UPDATE members
         SET coverage_status = 'BILLING_HOLD',
             hold_reason = 'PENDING_DEATH_VERIFICATION',
             date_of_death = COALESCE($1, date_of_death),
             last_npr_sync_at = NOW(),
             updated_at = NOW()
         WHERE uin = $2`,
        [ev.date_of_death ?? ev.event_date, ev.uin]
      );

      await agencyPools.nhip.query(
        `INSERT INTO event_review_queue (
          event_id, uin, event_type, payload, review_status
        ) VALUES ($1,$2,$3,$4::jsonb,'PENDING_REVIEW')`,
        [ev.event_id, ev.uin, ev.event_type, JSON.stringify(ev)]
      );
      queuedCount += 1;
    } else if (ev.event_type === "BIRTH_REGISTERED") {
      const memberNo = `NHIP-${Math.floor(100000 + Math.random() * 900000)}`;
      await agencyPools.nhip.query(
        `INSERT INTO members (
          member_no, uin, full_name, date_of_birth, coverage_status, hold_reason, last_npr_sync_at
        ) VALUES ($1,$2,$3,$4,'ACTIVE',NULL,NOW())
        ON CONFLICT (uin) DO UPDATE SET
          last_npr_sync_at = NOW(),
          updated_at = NOW()`,
        [memberNo, ev.uin, ev.full_name ?? `Member ${ev.uin}`, ev.date_of_birth ?? ev.event_date]
      );
      enrolledCount += 1;
    }

    await agencyPools.nprNid.query(
      `UPDATE vital_events SET nhip_synced = true WHERE event_id = $1`,
      [ev.event_id]
    );
  }

  const syncReqId = `SYNC-STEP2-${Date.now()}`;
  await appendAuditLog({
    actorRole: "NHIP_SYNC_WORKER",
    actorId: "NHIP-SYNC-01",
    sourceSystem: "NPR",
    targetSystem: "NHIP",
    action: "SYNC_NPR_VITAL_EVENTS",
    requestId: syncReqId,
    uinOrRef: null,
    outcome: "SUCCESS",
    details: { syncedEvents: pendingEvents.rows.length, queuedForReview: queuedCount, enrolledBirths: enrolledCount },
  });

  return {
    syncedEvents: pendingEvents.rows.length,
    queuedForReview: queuedCount,
    enrolledBirths: enrolledCount,
  };
} catch (err) {
  reply.code(500);
  return {
    error: err instanceof Error ? err.message : "Failed to sync NPR events to NHIP",
  };
}
});

app.post<{ Body: { queueId?: number; decision?: "APPROVE" | "REJECT" } }>(
"/api/v1/step2/nhip/review",
async (req, reply) => {
  const queueId = Number(req.body?.queueId);
  const decision = req.body?.decision;
  if (!queueId || (decision !== "APPROVE" && decision !== "REJECT")) {
    reply.code(400);
    return { error: "queueId and decision (APPROVE or REJECT) are required" };
  }

  const qRes = await agencyPools.nhip.query(
    `SELECT * FROM event_review_queue WHERE id = $1`,
    [queueId]
  );
  const item = qRes.rows[0];
  if (!item) {
    reply.code(404);
    return { error: `Queue item ${queueId} not found` };
  }

  if (decision === "APPROVE") {
    await agencyPools.nhip.query(
      `UPDATE members
       SET coverage_status = 'TERMINATED',
           hold_reason = 'DECEASED_VERIFIED',
           updated_at = NOW()
       WHERE uin = $1`,
      [item.uin]
    );
    await agencyPools.nhip.query(
      `UPDATE event_review_queue
       SET review_status = 'APPROVED', reviewed_by = 'NHIP-ADJUDICATOR-01', reviewed_at = NOW()
       WHERE id = $1`,
      [queueId]
    );
  } else {
    await agencyPools.nhip.query(
      `UPDATE members
       SET coverage_status = 'ACTIVE',
           hold_reason = NULL,
           updated_at = NOW()
       WHERE uin = $1`,
      [item.uin]
    );
    await agencyPools.nhip.query(
      `UPDATE event_review_queue
       SET review_status = 'REJECTED', reviewed_by = 'NHIP-ADJUDICATOR-01', reviewed_at = NOW()
       WHERE id = $1`,
      [queueId]
    );
  }

  await appendAuditLog({
    actorRole: "NHIP_ADJUDICATOR",
    actorId: "NHIP-ADJUDICATOR-01",
    sourceSystem: "NHIP",
    targetSystem: "NHIP",
    action: decision === "APPROVE" ? "TERMINATE_COVERAGE_DEATH" : "RESTORE_COVERAGE_REJECT_DEATH",
    requestId: item.event_id,
    uinOrRef: item.uin,
    outcome: "SUCCESS",
    details: { queueId, decision },
  });

  return { queueId, uin: item.uin, decision };
}
);

// The page was called Step 2 at first; old links still work.
app.get("/step2", async (_req, reply) => reply.redirect("/npr"));

app.get("/npr", async (_req, reply) => {
reply.type("text/html; charset=utf-8");
return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>National Population Registry (NPR) — Island Exchange</title>
<style>
* { box-sizing: border-box; }
/* The page fills the window; only the list inside each card scrolls. */
body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 14px 18px; height: 100vh; display: flex; flex-direction: column; gap: 10px; background: #f8fafc; color: #0f172a; }
header { display: flex; flex-wrap: wrap; align-items: baseline; gap: 2px 14px; }
h1 { margin: 0; font-size: 20px; }
.sub { color: #475569; font-size: 13px; }
/* Two equal rows, at least 250px each on a very short window. */
.grid { flex: 1; min-height: 512px; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); grid-template-rows: repeat(2, minmax(0, 1fr)); gap: 12px; }
.card { display: flex; flex-direction: column; min-height: 0; background: #fff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 12px; }
.card h2 { margin: 0 0 8px; font-size: 15px; }
.card h3 { margin: 14px 0 6px; font-size: 13px; }
.scroll { flex: 1; min-height: 0; overflow-x: hidden; overflow-y: auto; }
.fields { display: grid; gap: 6px; margin-bottom: 8px; }
.fields.hospital { grid-template-columns: 72px minmax(0, 1fr) minmax(0, 1fr) 82px; }
.fields.hospital button { grid-column: span 2; }
.fields.naming { grid-template-columns: repeat(3, minmax(0, 1fr)); }
input, select { width: 100%; min-width: 0; font: inherit; font-size: 12px; padding: 4px 5px; border: 1px solid #cbd5e1; border-radius: 6px; background: #fff; color: inherit; }
table { width: 100%; table-layout: fixed; border-collapse: collapse; font-size: 11.5px; }
th, td { text-align: left; padding: 5px 4px; border-bottom: 1px solid #f1f5f9; overflow-wrap: anywhere; }
th { position: sticky; top: -1px; z-index: 1; padding-top: 6px; background: #fff; }
/* Column widths, so every table fits its card. The last column takes what is left. */
#hospital-box th:nth-child(1) { width: 20%; } #hospital-box th:nth-child(2) { width: 12.5%; } #hospital-box th:nth-child(3) { width: 25%; } #hospital-box th:nth-child(4) { width: 22%; }
#civil-box th:nth-child(1) { width: 24%; } #civil-box th:nth-child(2) { width: 20%; } #civil-box th:nth-child(3) { width: 13%; } #civil-box th:nth-child(4) { width: 23%; }
#certs-box th:nth-child(1) { width: 14%; } #certs-box th:nth-child(2) { width: 32%; } #certs-box th:nth-child(3) { width: 32%; }
#npr-box th:nth-child(1) { width: 32%; } #npr-box th:nth-child(2) { width: 44%; }
#nhip-box th:nth-child(1) { width: 27%; } #nhip-box th:nth-child(2) { width: 28%; } #nhip-box th:nth-child(3) { width: 20%; }
#queue-box th:nth-child(1) { width: 9%; } #queue-box th:nth-child(2) { width: 28%; } #queue-box th:nth-child(3) { width: 29%; }
#audit-box th:nth-child(1) { width: 28%; } #audit-box th:nth-child(2) { width: 25%; } #audit-box th:nth-child(3) { width: 26%; }
button { background: #0f172a; color: #fff; border: 0; border-radius: 6px; padding: 5px 8px; cursor: pointer; font-size: 11.5px; }
td button { padding: 5px; }
button.secondary { background: #475569; }
button:disabled { opacity: 0.45; cursor: not-allowed; }
.badge { display: inline-block; padding: 2px 6px; border-radius: 9px; background: #e2e8f0; font-size: 10.5px; }
#banner { padding: 8px 12px; border-radius: 8px; background: #e0f2fe; color: #0369a1; display: none; font-size: 13px; }
/* Smaller laptops: slightly smaller text, so words stay whole. */
@media (max-width: 1399px) { table, button { font-size: 10.5px; } .badge { padding: 2px 5px; font-size: 9.5px; } }
/* Narrower than a laptop: fewer columns, and the page itself scrolls. */
@media (max-width: 1099px) { .grid { flex: none; grid-template-columns: repeat(2, minmax(0, 1fr)); grid-template-rows: none; grid-auto-rows: 340px; } }
@media (max-width: 719px) { .grid { grid-template-columns: minmax(0, 1fr); } }
</style>
</head>
<body>
<header>
  <h1>National Population Registry (NPR)</h1>
  <div class="sub">Hospital HMS → Island Exchange → Civil Registry → NPR → NHIP</div>
</header>
<div id="banner"></div>
<div class="grid">
<div class="card">
  <h2>1. Hospital HMS Returns</h2>
  <div class="fields hospital">
    <select id="nr-type"><option value="BIRTH">BIRTH</option><option value="DEATH">DEATH</option></select>
    <input id="nr-mother" placeholder="Mother UIN" value="UIN-100001" />
    <input id="nr-father" placeholder="Father UIN" title="Leave blank if not known" />
    <input id="nr-date" data-date />
    <select id="nr-sex"><option value="F">F</option><option value="M">M</option><option value="U">U</option></select>
    <input id="nr-subject" placeholder="Subject UIN" />
    <button onclick="createReturn()">+ New Return</button>
  </div>
  <div id="hospital-box" class="scroll">Loading...</div>
</div>
<div class="card">
  <h2>2. Civil Registry Staged Returns</h2>
  <div id="civil-box" class="scroll">Loading...</div>
</div>
<div class="card">
  <h2>3. Committed Birth &amp; Death Certificates</h2>
  <div class="fields naming">
    <input id="cn-cert" placeholder="Birth cert no." />
    <input id="cn-first" placeholder="First name" />
    <input id="cn-middle" placeholder="Middle name" />
    <input id="cn-surname" placeholder="Surname" />
    <input id="cn-officer" placeholder="Officer ID" />
    <button onclick="nameChild()">Register child's name</button>
  </div>
  <div id="certs-box" class="scroll">Loading...</div>
</div>
<div class="card">
  <h2>4. NPR Population Registry</h2>
  <div id="npr-box" class="scroll">Loading...</div>
</div>
<div class="card">
  <h2>5. NHIP Members &amp; Review Queue</h2>
  <div style="margin-bottom:8px"><button onclick="syncNhip()">Sync NPR Events to NHIP</button></div>
  <div class="scroll">
    <div id="nhip-box">Loading...</div>
    <h3>Death Review Queue</h3>
    <div id="queue-box">Loading...</div>
  </div>
</div>
<div class="card">
  <h2>6. Island Exchange Audit Log (Hash-Chained)</h2>
  <div id="audit-box" class="scroll">Loading...</div>
</div>
</div>
<script>
function showBanner(msg) {
  const el = document.getElementById("banner");
  el.textContent = msg;
  el.style.display = "block";
}
async function api(url, body) {
  const res = await fetch(url, {
    method: body ? "POST" : "GET",
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}
async function sendReturn(hospitalReturnNo) {
  try {
    const out = await api("/api/v1/step2/hospital/send-return", { hospitalReturnNo });
    showBanner("Sent " + hospitalReturnNo + " (" + out.requestId + ")");
    await loadState();
  } catch (e) { showBanner("Error: " + e.message); }
}
async function approveCivil(requestId) {
  try {
    const out = await api("/api/v1/step2/civil/approve", { requestId });
    showBanner("Committed " + requestId + " → Cert " + out.certificateNo + (out.uin ? " (" + out.uin + ")" : "") + (out.islander ? ", an Islander by birth" : ""));
    await loadState();
  } catch (e) { showBanner("Error: " + e.message); }
}
async function nameChild() {
  const value = (id) => document.getElementById(id).value.trim();
  try {
    const out = await api("/api/v1/civil/births/" + encodeURIComponent(value("cn-cert")) + "/name", {
      firstName: value("cn-first"), middleName: value("cn-middle"), surname: value("cn-surname"), officerId: value("cn-officer"),
    });
    showBanner("Named " + out.uin +
      (out.islanderCardNo ? ". Islander Status card " + out.islanderCardNo : "") +
      (out.nidCardNo ? ", NID card " + out.nidCardNo + ", NIB member " + out.nibMemberNo : "") +
      (out.islanderCardNo && !out.nidCardNo ? ". Aged 12 or over: enrol at the NID for biometrics" : ""));
    await loadState();
  } catch (e) { showBanner("Error: " + e.message); }
}
// Names are typed in by staff, so they must not be read as HTML.
function escapeHtml(s) {
  const el = document.createElement("span");
  el.textContent = s;
  return el.innerHTML;
}
// Lets long codes such as SENT_TO_EXCHANGE wrap after an underscore instead of inside a word.
const wrapCode = (code) => String(code).replaceAll("_", "_<wbr>");
async function syncNhip() {
  try {
    const out = await api("/api/v1/step2/nhip/sync", {});
    showBanner("Synced " + out.syncedEvents + " event(s), queued " + out.queuedForReview + " for review, enrolled " + out.enrolledBirths);
    await loadState();
  } catch (e) { showBanner("Error: " + e.message); }
}
async function reviewQueue(queueId, decision) {
  try {
    await api("/api/v1/step2/nhip/review", { queueId, decision });
    showBanner("Queue #" + queueId + " marked " + decision);
    await loadState();
  } catch (e) { showBanner("Error: " + e.message); }
}
async function loadState() {
  try {
    const s = await api("/api/v1/step2/state");
    document.getElementById("hospital-box").innerHTML = "<table><tr><th>Return</th><th>Type</th><th>Subject/<wbr>Mother</th><th>Status</th><th>Action</th></tr>" +
      (s.hospitalReturns || []).map(function(r) { var sent = r.status === "SENT_TO_EXCHANGE" || r.status === "COMMITTED"; return "<tr><td>" + r.hospital_return_no + "</td><td>" + r.event_type + "</td><td>" + (r.subject_uin || r.mother_uin || "-") + "</td><td><span class='badge'>" + wrapCode(r.status) + "</span></td><td><button " + (sent ? "disabled " : "") + "onclick='sendReturn(" + JSON.stringify(r.hospital_return_no) + ")'>" + (sent ? "Sent" : "Send via Exchange") + "</button></td></tr>"; }).join("") + "</table>";

    document.getElementById("civil-box").innerHTML = "<table><tr><th>Request</th><th>Return</th><th>Type</th><th>Status</th><th>Action</th></tr>" +
      (s.civilReturns || []).map(function(r) { return "<tr><td>" + r.request_id + "</td><td>" + r.hospital_return_no + "</td><td>" + r.event_type + "</td><td><span class='badge'>" + wrapCode(r.civil_status) + "</span></td><td><button " + (r.civil_status === "COMMITTED" ? "disabled " : "") + "onclick='approveCivil(" + JSON.stringify(r.request_id) + ")'>Approve &amp; Commit</button></td></tr>"; }).join("") + "</table>";

    document.getElementById("certs-box").innerHTML = "<table><tr><th>Kind</th><th>Cert No</th><th>UIN</th><th>Date</th></tr>" +
      [...(s.birthRecords || []).map(b => "<tr><td>BIRTH</td><td>" + b.certificate_no + "</td><td>" + b.child_uin + "</td><td>" + String(b.date_of_birth).slice(0,10) + "</td></tr>"),
       ...(s.deathRecords || []).map(d => "<tr><td>DEATH</td><td>" + d.certificate_no + "</td><td>" + d.deceased_uin + "</td><td>" + String(d.date_of_death).slice(0,10) + "</td></tr>")].join("") + "</table>";

    document.getElementById("npr-box").innerHTML = "<table><tr><th>UIN</th><th>Name</th><th>Life Status</th></tr>" +
      (s.nprPeople || []).map(p => "<tr><td>" + p.uin + "</td><td>" + escapeHtml(p.full_name) + "</td><td><span class='badge'>" + p.life_status + "</span></td></tr>").join("") + "</table>";

    document.getElementById("nhip-box").innerHTML = "<table><tr><th>Member</th><th>UIN</th><th>Coverage</th><th>Hold</th></tr>" +
      (s.nhipMembers || []).map(m => "<tr><td>" + m.member_no + "</td><td>" + m.uin + "</td><td><span class='badge'>" + wrapCode(m.coverage_status) + "</span></td><td>" + wrapCode(m.hold_reason || "-") + "</td></tr>").join("") + "</table>";

    document.getElementById("queue-box").innerHTML = "<table><tr><th>ID</th><th>UIN</th><th>Status</th><th>Action</th></tr>" +
      (s.nhipQueue || []).map(function(q) { return "<tr><td>#" + q.id + "</td><td>" + q.uin + "</td><td><span class='badge'>" + wrapCode(q.review_status) + "</span></td><td>" + (q.review_status === "PENDING_REVIEW" ? "<button onclick='reviewQueue(" + q.id + ",\\"APPROVE\\")'>Approve</button> <button class='secondary' onclick='reviewQueue(" + q.id + ",\\"REJECT\\")'>Reject</button>" : "-") + "</td></tr>"; }).join("") + "</table>";

    document.getElementById("audit-box").innerHTML = "<table><tr><th>Flow</th><th>Action</th><th>Ref</th><th>Hash Prefix</th></tr>" +
      (s.auditLogs || []).map(function(a) {
        var src = a.source_system || a.consumer_agency_code || (a.consumer_agency_id ? String(a.consumer_agency_id).slice(0, 8) : "-");
        var dst = a.target_system || a.provider_agency_code || (a.provider_agency_id ? String(a.provider_agency_id).slice(0, 8) : "-");
        var act = a.action || a.purpose_code || "-";
        var ref = a.uin_or_ref || a.request_id || "-";
        return "<tr><td>" + wrapCode(src) + " &rarr; " + wrapCode(dst) + "</td><td>" + wrapCode(act) + "</td><td>" + ref + "</td><td><code>" + String(a.entry_hash || "").slice(0, 12) + "</code></td></tr>";
      }).join("") + "</table>";
      (s.auditLogs || []).map(a => "<tr><td>" + a.source_system + " → " + a.target_system + "</td><td>" + a.action + "</td><td>" + (a.uin_or_ref || a.request_id) + "</td><td><code>" + String(a.entry_hash).slice(0,12) + "</code></td></tr>").join("") + "</table>";
  } catch (e) {
    showBanner("State load error: " + e.message);
  }
}
loadState();
${dateFieldsScript}
const eventDate = document.getElementById("nr-date");
eventDate.value = new Date().toLocaleDateString("en-GB", { timeZone: "America/Grand_Turk" });
async function createReturn() {
try {
if (!isoDate(eventDate)) throw new Error("enter the date as DD/MM/YYYY");
const payload = {
  eventType: document.getElementById("nr-type").value,
  motherUin: document.getElementById("nr-mother").value,
  fatherUin: document.getElementById("nr-father").value || null,
  subjectUin: document.getElementById("nr-subject").value || null,
  eventDate: isoDate(eventDate),
  sex: document.getElementById("nr-sex").value
};
const res = await fetch("/api/v1/step2/hospital/create-return", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(payload)
});
const data = await res.json();
if (!res.ok) throw new Error(data.error || "Create return failed");
if (typeof refresh === "function") await refresh();
else location.reload();
} catch (e) {
showBanner("Create return error: " + e.message);
}
}

</script>
</body>
</html>`;
});
}
