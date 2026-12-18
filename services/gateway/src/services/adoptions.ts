import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import type { AgencyPools } from "../agencyPools.js";
import { inTransaction } from "../transaction.js";
import { AgencyError, clean, required } from "./agencyCommon.js";
import { issueIslanderChildCards } from "./births.js";
import { issueCertificate, newNumber, sendDownloadCode } from "./certificates.js";
import { findInNpr, recordAdoption, type NprRecord } from "./civilStatus.js";
import { requirePastDate } from "./marriages.js";
import { verifyCard } from "./nid.js";
import { findIslanderParent, fullNameOf, recordIslanderThroughParent } from "./nprResidency.js";
import { requireEmail } from "./portalAccounts.js";
import { addYears, allocateUin } from "./uinAllocator.js";

// The Adoption Register: decrees the court sends to the Registrar General's office.

const ADULT_AGE = 18;

export interface AdoptionInput {
  decreeNo: string;
  court: string;
  decreeDate: string;
  officerId: string;
  /** The child's name from now on. */
  firstName: string;
  middleName?: string | null;
  surname: string;
  /**
   * Everyone who is a legal parent after the adoption, so in an adoption by a step-parent
   * also the birth parent they are married to, who is not adopting. Only an adopting
   * parent can give the child Islander Status.
   */
  parents: { uin: string; identityDocumentNo: string; adopting: boolean }[];
  child:
    | { bornInTci: true; uin: string; dateOfBirth: string }
    | {
        bornInTci: false;
        previousName: string;
        dateOfBirth: string;
        sex: string;
        placeOfBirth: string;
        citizenship?: string | null;
        /** From age 12, as for anyone else who gets a UIN. */
        abisSearchRef?: string | null;
        matchedUin?: string | null;
        notDuplicateOf?: string[];
      };
  /** Where to send once-off codes for the certificates. Left out when they are handed over on paper. */
  email?: string | null;
}

interface BirthRow {
  id: number;
  certificate_no: string;
  first_name: string | null;
  mother_uin: string | null;
  father_uin: string | null;
  sex: string | null;
  place_of_birth: string;
}

interface ParentChecked {
  person: NprRecord;
  identityDocumentNo: string;
  adopting: boolean;
}

async function checkParents(pools: AgencyPools, parents: AdoptionInput["parents"]): Promise<ParentChecked[]> {
  const checked: ParentChecked[] = [];
  for (const parent of parents) {
    const uin = required(parent.uin, "parent uin");
    const identityDocumentNo = required(parent.identityDocumentNo, "parent identityDocumentNo").toUpperCase();
    const person = await findInNpr(pools, uin);
    if (person.life_status === "DECEASED") throw new AgencyError(409, `${uin} is registered as deceased`);
    // The registrar checks other documents, such as a passport, themselves.
    if (identityDocumentNo.startsWith("NID-") && (await verifyCard(pools, identityDocumentNo)).uin !== uin) {
      throw new AgencyError(409, `NID card ${identityDocumentNo} does not belong to ${uin}`);
    }
    checked.push({ person, identityDocumentNo, adopting: parent.adopting });
  }
  if (checked.length === 2 && checked[0]!.person.uin === checked[1]!.person.uin) {
    throw new AgencyError(400, "The parents must be two different people");
  }
  if (!checked.some((parent) => parent.adopting)) {
    throw new AgencyError(400, "At least one parent must be adopting the child");
  }
  return checked;
}

/** Two parents of the same sex can't be told apart as mother and father. */
function onlyParentOfSex(parents: ParentChecked[], sex: "F" | "M"): string | null {
  const found = parents.filter(({ person }) => person.sex === sex);
  return found.length === 1 ? found[0]!.person.uin : null;
}

const currentBirthRecord = async (client: PoolClient, uin: string): Promise<BirthRow | undefined> =>
  (
    await client.query<BirthRow>(
      "SELECT * FROM birth_records WHERE child_uin = $1 AND status <> 'SUPERSEDED' ORDER BY id DESC LIMIT 1 FOR UPDATE",
      [uin],
    )
  ).rows[0];

/** The child's UIN: the one on their TCI birth record, or a new or matched one if they were born abroad. */
async function identifyChild(pools: AgencyPools, client: PoolClient, input: AdoptionInput, parents: ParentChecked[]) {
  const { child } = input;
  const dateOfBirth = requirePastDate(child.dateOfBirth, "child dateOfBirth");
  if (child.bornInTci) {
    const uin = required(child.uin, "child uin");
    const person = await findInNpr(pools, uin);
    if (person.date_of_birth !== dateOfBirth) {
      throw new AgencyError(409, `${uin} has a different date of birth in the population registry`);
    }
    const birth = await currentBirthRecord(client, uin);
    if (!birth) throw new AgencyError(404, `${uin} has no birth record in the Civil Register; register the child as born abroad`);
    if (!birth.first_name) throw new AgencyError(409, `Register the name on birth certificate ${birth.certificate_no} first`);
    return { uin, previousName: person.full_name, dateOfBirth, sex: birth.sex, placeOfBirth: birth.place_of_birth, birth };
  }

  const previousName = required(child.previousName, "child previousName");
  const placeOfBirth = required(child.placeOfBirth, "child placeOfBirth");
  const abisSearchRef = clean(child.abisSearchRef);
  const matchedUin = clean(child.matchedUin);
  // Corrected details make a new request. The duplicate check then finds the UIN from the
  // first attempt, for the registrar to link.
  const request = createHash("sha256")
    .update(JSON.stringify([input.decreeNo.trim().toUpperCase(), child, input.parents]))
    .digest("hex");
  if (matchedUin && (await currentBirthRecord(client, matchedUin))) {
    throw new AgencyError(409, `${matchedUin} has a birth record in the Civil Register; register the child as born in the TCI`);
  }
  const allocation = await allocateUin(pools.nprNid, {
    idempotencyKey: `CIVIL_REGISTRY:ADOPTION:${request}`,
    entryPoint: "CIVIL_REGISTRY",
    adoptedFromAbroad: true,
    agencyRecordRef: `ADOPTION:${request.slice(0, 24)}`,
    fullName: previousName,
    dateOfBirth,
    sex: child.sex,
    motherUin: onlyParentOfSex(parents, "F"),
    fatherUin: onlyParentOfSex(parents, "M"),
    biometricDedup:
      abisSearchRef || matchedUin ? { performed: abisSearchRef !== null, abisSearchRef, matchedUin } : null,
    duplicateReview: child.notDuplicateOf?.length
      ? { reviewedBy: input.officerId, notDuplicateOf: child.notDuplicateOf }
      : null,
  });
  return { uin: allocation.uin, previousName, dateOfBirth, sex: child.sex, placeOfBirth, birth: undefined };
}

/**
 * Registers an adoption: the Adoption Register, the NPR (new name and parents), the
 * adoption certificate and a birth certificate with the new details. The original birth
 * record is kept but superseded. A registration that fails part-way can be retried.
 */
export async function registerAdoption(pools: AgencyPools, input: AdoptionInput) {
  const officerId = required(input.officerId, "officerId");
  const decreeNo = required(input.decreeNo, "decreeNo").toUpperCase();
  const court = required(input.court, "court");
  const decreeDate = requirePastDate(input.decreeDate, "decreeDate");
  const name = {
    firstName: required(input.firstName, "firstName"),
    middleName: clean(input.middleName),
    surname: required(input.surname, "surname"),
  };
  const email = clean(input.email) ? requireEmail(input.email, "email") : null;
  const parents = await checkParents(pools, input.parents);
  const childBorn = requirePastDate(input.child.dateOfBirth, "child dateOfBirth");
  if (decreeDate < childBorn) throw new AgencyError(409, "The decree is dated before the child was born");
  if (addYears(childBorn, ADULT_AGE) <= decreeDate) {
    throw new AgencyError(409, `The child was already ${ADULT_AGE} on the date of the decree`);
  }

  return inTransaction(pools.civilRegistry, async (client) => {
    // One registration at a time, so a double click can't register the same decree twice.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('adoption_register', 0))");
    const child = await identifyChild(pools, client, input, parents);
    if (parents.some(({ person }) => person.uin === child.uin)) {
      throw new AgencyError(400, "The child can't be their own parent");
    }
    if ((await findInNpr(pools, child.uin)).life_status === "DECEASED") {
      throw new AgencyError(409, `${child.uin} is registered as deceased`);
    }
    const before = await client.query(
      "SELECT 1 FROM adoption_records WHERE decree_no = $1 AND child_uin = $2",
      [decreeNo, child.uin],
    );
    if (before.rows.length > 0) {
      throw new AgencyError(409, `Decree ${decreeNo} is already registered for ${child.uin}`);
    }
    const { birth } = child;
    const already = parents.find(
      ({ person, adopting }) => adopting && birth && [birth.mother_uin, birth.father_uin].includes(person.uin),
    );
    if (already) throw new AgencyError(409, `${already.person.uin} is already the child's parent, so can't adopt them`);
    const later = await client.query(
      "SELECT 1 FROM adoption_records WHERE child_uin = $1 AND decree_date > $2",
      [child.uin, decreeDate],
    );
    if (later.rows.length > 0) throw new AgencyError(409, `${child.uin} has a later adoption on the register`);

    const adoptionRegNo = newNumber("AD");
    const certificateNo = newNumber("AC");
    const birthCertificateNo = newNumber("CERT");
    const fullName = fullNameOf(name);
    const parentNames = parents.map(({ person }) => person.full_name).join(", ");
    await client.query(
      `INSERT INTO adoption_records (
         adoption_reg_no, decree_no, court, decree_date, child_uin, born_in_tci, previous_name,
         first_name, middle_name, surname, parents, certificate_no, original_birth_cert_no,
         revised_birth_cert_no, registered_by
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        adoptionRegNo,
        decreeNo,
        court,
        decreeDate,
        child.uin,
        input.child.bornInTci,
        child.previousName,
        name.firstName,
        name.middleName,
        name.surname,
        JSON.stringify(
          parents.map(({ person, identityDocumentNo, adopting }) => ({
            uin: person.uin,
            name: person.full_name,
            identityDocumentNo,
            adopting,
          })),
        ),
        certificateNo,
        birth?.certificate_no ?? null,
        birthCertificateNo,
        officerId,
      ],
    );

    // The old certificate number still leads to the child's UIN.
    if (birth) {
      await client.query("UPDATE birth_records SET status = 'SUPERSEDED' WHERE id = $1", [birth.id]);
    }
    await client.query(
      `INSERT INTO birth_records (
         birth_reg_no, certificate_no, child_uin, mother_uin, father_uin, date_of_birth, sex, place_of_birth,
         status, first_name, middle_name, surname, named_by, named_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'REVISED',$9,$10,$11,$12,NOW())`,
      [
        newNumber("BR"),
        birthCertificateNo,
        child.uin,
        onlyParentOfSex(parents, "F"),
        onlyParentOfSex(parents, "M"),
        child.dateOfBirth,
        child.sex ?? "U",
        child.placeOfBirth,
        name.firstName,
        name.middleName,
        name.surname,
        officerId,
      ],
    );

    const childFields: [string, string | null][] = [
      ["Name", fullName],
      ["UIN", child.uin],
      ["Date of birth", child.dateOfBirth],
      ["Sex", child.sex],
      ["Place of birth", child.placeOfBirth],
    ];
    await issueCertificate(client, {
      certificateNo,
      kind: "ADOPTION",
      recordRef: adoptionRegNo,
      content: {
        title: "Adoption certificate",
        fields: [
          ...childFields,
          [parents.length === 2 ? "Parents" : "Parent", parentNames],
          ["Date of decree", decreeDate],
          ["Court", court],
          ["Decree number", decreeNo],
          ["Registration number", adoptionRegNo],
        ],
      },
      issuedBy: officerId,
    });
    // Like any other birth certificate: it doesn't mention the adoption.
    await issueCertificate(client, {
      certificateNo: birthCertificateNo,
      kind: "REVISED_BIRTH",
      recordRef: adoptionRegNo,
      content: {
        title: "Birth certificate",
        fields: [...childFields, [parents.length === 2 ? "Parents" : "Parent", parentNames]],
      },
      issuedBy: officerId,
    });
    if (email) {
      await sendDownloadCode(client, certificateNo, email);
      await sendDownloadCode(client, birthCertificateNo, email);
    }

    await recordAdoption(pools, {
      // The decree rather than the new registration number, which changes on a retry.
      ref: `ADOPTION:${decreeNo}`,
      certificateNo,
      officerId,
      childUin: child.uin,
      decreeDate,
      name,
      citizenship: input.child.bornInTci ? null : clean(input.child.citizenship),
      parents: parents.map(({ person, adopting }) => ({ uin: person.uin, sex: person.sex, adopting })),
    });

    // Adopted under 18, which is checked above, by someone who was an Islander at the time.
    const adopters = parents.filter((parent) => parent.adopting).map(({ person }) => person.uin);
    const islanderParent = await findIslanderParent(pools.nprNid, adopters, decreeDate);
    if (islanderParent) {
      await recordIslanderThroughParent(pools.nprNid, {
        uin: child.uin,
        by: "ADOPTION",
        eventRef: `ADOPTION-${decreeNo}-${child.uin}`,
        effectiveDate: decreeDate,
        address: islanderParent.address,
      });
    }
    const registered = { adoptionRegNo, uin: child.uin, certificateNo, birthCertificateNo };
    // A child who was an Islander already also needs cards in the new name.
    if ((await findInNpr(pools, child.uin)).islander_status !== "ISLANDER") {
      return { ...registered, islanderCardNo: null, nidCardNo: null, nibMemberNo: null };
    }
    const cards = await issueIslanderChildCards(
      pools,
      {
        uin: child.uin,
        route: islanderParent ? "ADOPTION" : "BORN_IN_TCI",
        dateOfBirth: childBorn,
        motherUin: onlyParentOfSex(parents, "F"),
        fatherUin: onlyParentOfSex(parents, "M"),
        parentName: islanderParent?.full_name ?? null,
        birthCertificateNo,
      },
      officerId,
    );
    return { ...registered, ...cards };
  });
}

/** Leaves out the previous name and the original certificate, which the page doesn't need to show. */
export async function adoptionList(pools: AgencyPools): Promise<unknown[]> {
  return (
    await pools.civilRegistry.query(
      `SELECT adoption_reg_no, decree_no, decree_date, child_uin, born_in_tci,
              concat_ws(' ', first_name, middle_name, surname) AS name, parents, certificate_no, revised_birth_cert_no
         FROM adoption_records ORDER BY id DESC LIMIT 100`,
    )
  ).rows;
}
