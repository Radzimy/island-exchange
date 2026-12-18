import type { AgencyPools } from "../agencyPools.js";
import { inTransaction } from "../transaction.js";
import { appendAuditLog } from "./agencyAudit.js";
import { AgencyError, clean, required } from "./agencyCommon.js";
import { issueCardToChild, type ChildOfIslander } from "./islanderStatus.js";
import { registerNamedChild } from "./nib.js";
import { issueCardToNamedChild } from "./nid.js";
import { ineligibility, readNprPersons } from "./nprPerson.js";
import { findIslanderParent, recordChildName, recordIslanderThroughParent } from "./nprResidency.js";

export interface Birth {
  child_uin: string;
  mother_uin: string | null;
  father_uin: string | null;
  date_of_birth: string;
}

/**
 * Makes a newborn an Islander if a parent was one on the day of birth. Their card is
 * issued once they are named. Returns whether the child is an Islander. Safe to repeat.
 */
export async function grantStatusAtBirth(pools: AgencyPools, birth: Birth): Promise<boolean> {
  const parent = await parentAtBirth(pools, birth);
  if (!parent) return false;
  return recordIslanderThroughParent(pools.nprNid, {
    uin: birth.child_uin,
    by: "BIRTH",
    eventRef: `BIRTH-${birth.child_uin}`,
    effectiveDate: birth.date_of_birth,
    address: parent.address,
  });
}

const parentAtBirth = (pools: AgencyPools, birth: Birth) =>
  findIslanderParent(pools.nprNid, [birth.mother_uin, birth.father_uin], birth.date_of_birth);

/**
 * Issues a named child's Islander Status card, NID card and NIB membership, or updates
 * the ones they have. From 12 the NID card needs biometrics, so they must enrol in person.
 */
export async function issueIslanderChildCards(pools: AgencyPools, child: ChildOfIslander, officerId: string) {
  const islanderCardNo = await issueCardToChild(pools, child, officerId);
  const nidCardNo = await issueCardToNamedChild(pools, child.uin, officerId);
  const nibMemberNo = nidCardNo ? await registerNamedChild(pools, { uin: child.uin, officerId }) : null;
  return { islanderCardNo, nidCardNo, nibMemberNo };
}

export interface ChildName {
  firstName: string;
  middleName?: string | null;
  surname: string;
  officerId: string;
}

/**
 * Registers a child's name on their birth certificate and in the NPR. A child of an
 * Islander also gets their Islander Status card, NID card and NIB membership, which all
 * need the name. Every step is repeatable, so a naming that fails part-way can be retried.
 */
export async function nameChild(pools: AgencyPools, certificateNo: string, input: ChildName) {
  const name = {
    firstName: required(input.firstName, "firstName"),
    middleName: clean(input.middleName),
    surname: required(input.surname, "surname"),
  };
  const officerId = required(input.officerId, "officerId");

  return inTransaction(pools.civilRegistry, async (client) => {
    const birth = (
      await client.query<Birth & { first_name: string | null; status: string }>(
        "SELECT * FROM birth_records WHERE certificate_no = $1 FOR UPDATE",
        [certificateNo],
      )
    ).rows[0];
    if (!birth) throw new AgencyError(404, `Birth certificate ${certificateNo} not found`);
    if (birth.status === "SUPERSEDED") throw new AgencyError(409, `${certificateNo} has been replaced by a revised certificate`);
    if (birth.first_name) throw new AgencyError(409, `The child on ${certificateNo} already has a registered name`);

    await client.query(
      `UPDATE birth_records
          SET first_name = $2, middle_name = $3, surname = $4, named_by = $5, named_at = NOW()
        WHERE certificate_no = $1`,
      [certificateNo, name.firstName, name.middleName, name.surname, officerId],
    );
    await recordChildName(pools.nprNid, birth.child_uin, name);
    await appendAuditLog({
      sourceSystem: "CIV_REG",
      targetSystem: "NPR",
      action: "CHILD_NAME_REGISTERED",
      requestId: certificateNo,
      uinOrRef: birth.child_uin,
      outcome: "SUCCESS",
    });

    // Checked again, as the parent's own status may have been recorded after the birth.
    const isIslander = await grantStatusAtBirth(pools, birth);
    const uin = birth.child_uin;
    const named = { certificateNo, uin, islanderCardNo: null, nidCardNo: null, nibMemberNo: null };
    // A child who has died can still be named, but gets no cards.
    if (!isIslander || ineligibility((await readNprPersons(pools, [uin])).get(uin))) return named;

    const cards = await issueIslanderChildCards(
      pools,
      {
        uin,
        route: "BORN_IN_TCI",
        dateOfBirth: birth.date_of_birth,
        motherUin: birth.mother_uin,
        fatherUin: birth.father_uin,
        parentName: (await parentAtBirth(pools, birth))?.full_name ?? null,
        birthCertificateNo: certificateNo,
      },
      officerId,
    );
    return { certificateNo, uin, ...cards };
  });
}
