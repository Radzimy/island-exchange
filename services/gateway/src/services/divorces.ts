import type { PoolClient } from "pg";
import type { AgencyPools } from "../agencyPools.js";
import { inTransaction } from "../transaction.js";
import { appendAuditLog } from "./agencyAudit.js";
import { AgencyError, clean, required } from "./agencyCommon.js";
import { issueCertificate, newNumber, sendDownloadCode } from "./certificates.js";
import { findInNpr, recordDivorce } from "./civilStatus.js";
import { isMarried, lockCivilStatus, nameOf, requirePastDate, type Party } from "./marriages.js";
import { requireEmail } from "./portalAccounts.js";
import { todayInTci } from "./uinAllocator.js";

// The Divorce Registration: decrees the court sends to the Registrar General's office.

export interface DecreeInput {
  decreeNo: string;
  court: string;
  decreeDate: string;
  officerId: string;
  /** For a marriage registered in the TCI. Otherwise the couple are entered below. */
  marriageCertificateNo?: string | null;
  partyOneUin?: string | null;
  partyTwoUin?: string | null;
  /** When the second party has no UIN. */
  partyTwoName?: string | null;
  marriagePlace?: string | null;
}

interface DivorceRow {
  divorce_reg_no: string;
  decree_no: string;
  court: string;
  decree_date: string;
  marriage_reg_no: string | null;
  marriage_place: string | null;
  party_one_uin: string | null;
  party_one_name: string;
  party_two_uin: string | null;
  party_two_name: string;
  status: "CAPTURED" | "REGISTERED" | "CANCELLED";
  captured_by: string;
}

interface MarriageRow {
  marriage_reg_no: string;
  application_no: string;
  certificate_no: string;
  marriage_date: string;
  marriage_place: string;
  status: string;
}

const partiesOf = async (client: PoolClient, applicationNo: string): Promise<[Party, Party]> =>
  (await client.query<Party>("SELECT * FROM marriage_parties WHERE application_no = $1 ORDER BY position", [applicationNo]))
    .rows as [Party, Party];

/** The couple a decree is about: from the TCI marriage record, or as entered for a marriage abroad. */
async function findCouple(pools: AgencyPools, client: PoolClient, input: DecreeInput, decreeDate: string) {
  const certificateNo = clean(input.marriageCertificateNo);
  if (certificateNo) {
    const marriage = (
      await client.query<MarriageRow>("SELECT * FROM marriage_records WHERE certificate_no = $1", [certificateNo])
    ).rows[0];
    if (!marriage) throw new AgencyError(404, `Marriage certificate ${certificateNo} not found`);
    if (marriage.status !== "REGISTERED") {
      throw new AgencyError(409, `The marriage on ${certificateNo} has already ended`);
    }
    if (decreeDate < marriage.marriage_date) {
      throw new AgencyError(409, `The decree is dated before the marriage on ${marriage.marriage_date}`);
    }
    const [one, two] = await partiesOf(client, marriage.application_no);
    return {
      marriageRegNo: marriage.marriage_reg_no,
      marriagePlace: marriage.marriage_place,
      one: { uin: one.uin, name: nameOf(one) },
      two: { uin: two.uin, name: nameOf(two) },
    };
  }

  const oneUin = required(input.partyOneUin, "marriageCertificateNo or partyOneUin");
  const twoUin = clean(input.partyTwoUin);
  if (oneUin === twoUin) throw new AgencyError(400, "The couple must be two different people");
  const one = await findInNpr(pools, oneUin);
  const two = twoUin ? await findInNpr(pools, twoUin) : null;
  const uins = [oneUin, twoUin].filter((uin) => uin !== null);
  const here = await client.query<{ certificate_no: string }>(
    `SELECT r.certificate_no FROM marriage_records r JOIN marriage_parties p USING (application_no)
      WHERE r.status = 'REGISTERED' AND p.uin = ANY($1) LIMIT 1`,
    [uins],
  );
  if (here.rows[0]) {
    throw new AgencyError(
      409,
      `This marriage is registered in the TCI: use marriage certificate ${here.rows[0].certificate_no}`,
    );
  }
  if (twoUin) {
    const later = await pools.nprNid.query(
      `SELECT 1 FROM person_relationships
        WHERE relationship_type = 'SPOUSE_OF' AND end_date IS NULL AND start_date > $3
          AND $1 IN (person_uin, related_uin) AND $2 IN (person_uin, related_uin)`,
      [oneUin, twoUin, decreeDate],
    );
    if (later.rows.length > 0) throw new AgencyError(409, "The decree is dated before the marriage");
  }
  return {
    marriageRegNo: null,
    marriagePlace: required(input.marriagePlace, "marriagePlace"),
    one: { uin: oneUin, name: one.full_name },
    two: { uin: twoUin, name: two?.full_name ?? required(input.partyTwoName, "partyTwoUin or partyTwoName") },
  };
}

/** Enters a decree. Nothing else changes until the Registrar General confirms it. */
export async function captureDecree(pools: AgencyPools, input: DecreeInput) {
  const officerId = required(input.officerId, "officerId");
  const decreeNo = required(input.decreeNo, "decreeNo").toUpperCase();
  const court = required(input.court, "court");
  const decreeDate = requirePastDate(input.decreeDate, "decreeDate");
  return inTransaction(pools.civilRegistry, async (client) => {
    await lockCivilStatus(client);
    const couple = await findCouple(pools, client, input, decreeDate);
    const divorceRegNo = newNumber("DV");
    const inserted = await client.query(
      `INSERT INTO divorce_records (
         divorce_reg_no, decree_no, court, decree_date, marriage_reg_no, marriage_place,
         party_one_uin, party_one_name, party_two_uin, party_two_name, captured_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       ON CONFLICT (decree_no) WHERE status <> 'CANCELLED' DO NOTHING`,
      [
        divorceRegNo,
        decreeNo,
        court,
        decreeDate,
        couple.marriageRegNo,
        couple.marriagePlace,
        couple.one.uin,
        couple.one.name,
        couple.two.uin,
        couple.two.name,
        officerId,
      ],
    );
    if (inserted.rowCount === 0) throw new AgencyError(409, `Decree ${decreeNo} has already been captured`);
    return { divorceRegNo, parties: [couple.one.name, couple.two.name] };
  });
}

async function lockCaptured(client: PoolClient, divorceRegNo: string): Promise<DivorceRow> {
  await lockCivilStatus(client);
  const divorce = (
    await client.query<DivorceRow>("SELECT * FROM divorce_records WHERE divorce_reg_no = $1 FOR UPDATE", [divorceRegNo])
  ).rows[0];
  if (!divorce) throw new AgencyError(404, `Divorce ${divorceRegNo} not found`);
  if (divorce.status !== "CAPTURED") {
    throw new AgencyError(409, `Divorce ${divorceRegNo} is already ${divorce.status.toLowerCase()}`);
  }
  return divorce;
}

/** For a decree that was entered wrongly. */
export async function cancelDecree(pools: AgencyPools, divorceRegNo: string, officer: string) {
  const officerId = required(officer, "officerId");
  return inTransaction(pools.civilRegistry, async (client) => {
    await lockCaptured(client, divorceRegNo);
    await client.query(
      "UPDATE divorce_records SET status = 'CANCELLED', decided_by = $2, decided_at = NOW() WHERE divorce_reg_no = $1",
      [divorceRegNo, officerId],
    );
    return { divorceRegNo, status: "CANCELLED" as const };
  });
}

/**
 * The Registrar General's confirmation: registers the divorce, tells the NPR, and issues
 * the divorce certificate and a certificate of no impediment for each of them who is now
 * free to marry. One that fails part-way can be retried.
 */
export async function confirmDivorce(
  pools: AgencyPools,
  divorceRegNo: string,
  input: { officerId: string; email?: string | null },
) {
  const officerId = required(input.officerId, "officerId");
  const email = clean(input.email) ? requireEmail(input.email, "email") : null;
  return inTransaction(pools.civilRegistry, async (client) => {
    const divorce = await lockCaptured(client, divorceRegNo);
    if (divorce.captured_by.toLowerCase() === officerId.toLowerCase()) {
      throw new AgencyError(409, "Someone other than the officer who captured the decree has to confirm it");
    }
    const couple = [
      { uin: divorce.party_one_uin, name: divorce.party_one_name },
      { uin: divorce.party_two_uin, name: divorce.party_two_name },
    ];
    let parties: Party[] = [];
    if (divorce.marriage_reg_no) {
      const ended = await client.query<{ application_no: string }>(
        `UPDATE marriage_records SET status = 'DIVORCED', ended_on = $2
          WHERE marriage_reg_no = $1 AND status = 'REGISTERED' RETURNING application_no`,
        [divorce.marriage_reg_no, divorce.decree_date],
      );
      if (!ended.rows[0]) throw new AgencyError(409, "The marriage has already ended, so there is nothing to confirm");
      parties = await partiesOf(client, ended.rows[0].application_no);
    }

    const certificateNo = newNumber("DC");
    await client.query(
      `UPDATE divorce_records
          SET status = 'REGISTERED', decided_by = $2, decided_at = NOW(), certificate_no = $3
        WHERE divorce_reg_no = $1`,
      [divorceRegNo, officerId, certificateNo],
    );
    await issueCertificate(client, {
      certificateNo,
      kind: "DIVORCE",
      recordRef: divorceRegNo,
      content: {
        title: "Divorce certificate",
        fields: [
          ["First party", couple[0]!.name],
          ["Second party", couple[1]!.name],
          ["Place of marriage", divorce.marriage_place],
          ["Marriage registration", divorce.marriage_reg_no],
          ["Date of decree", divorce.decree_date],
          ["Court", divorce.court],
          ["Decree number", divorce.decree_no],
          ["Registration number", divorceRegNo],
        ],
      },
      issuedBy: officerId,
    });
    await recordDivorce(pools, {
      ref: divorceRegNo,
      certificateNo,
      officerId,
      decreeDate: divorce.decree_date,
      uins: couple.flatMap(({ uin }) => uin ?? []),
    });

    const noImpediment: { name: string; certificateNo: string }[] = [];
    for (const [i, { uin, name }] of couple.entries()) {
      const party = parties[i];
      // Nothing in the TCI's registers describes someone who has neither a UIN nor a marriage here.
      if (!uin && !party) continue;
      if (uin && (await findInNpr(pools, uin)).life_status === "DECEASED") continue;
      const identity = party ?? { uin, identity_document_no: "", nationality: null };
      if (await isMarried(pools, client, identity, null)) continue;
      const number = newNumber("NI");
      await issueCertificate(client, {
        certificateNo: number,
        kind: "NO_IMPEDIMENT",
        recordRef: divorceRegNo,
        content: {
          title: "Certificate of no impediment",
          fields: [
            ["Name", name],
            ["UIN", uin],
            ["Previous marriage ended", `Divorce, ${divorce.decree_date}`],
            ["Divorce certificate", certificateNo],
            ["Registers checked on", todayInTci()],
          ],
          note: "The TCI Civil Register and National Population Register show no current marriage for this person, who is legally free to marry according to them.",
        },
        issuedBy: officerId,
      });
      noImpediment.push({ name, certificateNo: number });
    }
    if (email) {
      for (const number of [certificateNo, ...noImpediment.map((c) => c.certificateNo)]) {
        await sendDownloadCode(client, number, email);
      }
    }
    await appendAuditLog({
      sourceSystem: "CIV_REG",
      targetSystem: "CIV_REG",
      action: "DIVORCE_CONFIRMED",
      requestId: divorceRegNo,
      outcome: "SUCCESS",
    });
    return { divorceRegNo, certificateNo, noImpediment };
  });
}

export async function divorceList(pools: AgencyPools): Promise<unknown[]> {
  return (
    await pools.civilRegistry.query(
      "SELECT * FROM divorce_records ORDER BY (status = 'CAPTURED') DESC, id DESC LIMIT 100",
    )
  ).rows;
}
