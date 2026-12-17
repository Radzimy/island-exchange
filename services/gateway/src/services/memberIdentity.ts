import { randomUUID } from "node:crypto";
import type { AgencyPools } from "../agencyPools.js";
import { appendAuditLog } from "./agencyAudit.js";
import { AgencyError, required } from "./agencyCommon.js";
import { validCard } from "./nid.js";
import { requireResident } from "./nprPerson.js";

export type MemberAgency = "NIB" | "NHIP";

/**
 * The person's details from the NPR and their NID card, for an officer to check before
 * making them a member. The photo stays with the NID and is fetched by card number.
 */
export async function findPersonToJoin(pools: AgencyPools, agency: MemberAgency, uinInput: string) {
  const uin = required(uinInput, "uin");
  const person = await requireResident(pools, uin);
  const card = await validCard(pools, uin);
  await appendAuditLog({
    sourceSystem: agency,
    targetSystem: "NPR",
    action: `${agency}_PERSON_LOOKUP`,
    requestId: `${uin}:${randomUUID()}`,
    uinOrRef: uin,
    outcome: "SUCCESS",
  });
  return {
    uin,
    fullName: person.full_name,
    firstName: person.first_name,
    surname: person.surname,
    dateOfBirth: person.date_of_birth,
    sex: person.sex,
    citizenship: person.citizenship,
    address: person.address,
    residencyBasis: person.residency_basis,
    /** null when they must get a card from the NID before they can join. */
    card,
  };
}

/** Someone who may join: entitled according to the NPR, and holding a valid NID card. */
export async function requireIdentified(pools: AgencyPools, uinInput: string) {
  const uin = required(uinInput, "uin");
  const person = await requireResident(pools, uin);
  const card = await validCard(pools, uin);
  if (!card) throw new AgencyError(409, `${uin} has no valid NID card`);
  return { person, cardNo: card.cardNo };
}
