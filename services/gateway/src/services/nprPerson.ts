import type { AgencyPools } from "../agencyPools.js";
import { AgencyError } from "./agencyCommon.js";
import { todayInTci } from "./uinAllocator.js";

/** Why someone may live in the TCI long term: Islander Status, or the kind of permit they hold. */
export type ResidencyBasis = "ISLANDER" | "WORK" | "ENDORSEE" | "HOME_OWNER";

/** A person as the NPR knows them now, for the agencies that read from it (NID and NIB). */
export interface NprPerson {
  uin: string;
  full_name: string;
  first_name: string | null;
  surname: string | null;
  date_of_birth: string;
  sex: string | null;
  citizenship: string | null;
  address: string | null;
  life_status: string;
  /** null when the person has neither Islander Status nor a permit in force. */
  residency_basis: ResidencyBasis | null;
  /** The last valid day of the permit; null for Islanders. */
  permit_expiry: string | null;
}

export async function readNprPersons(pools: AgencyPools, uins: string[]): Promise<Map<string, NprPerson>> {
  const res = await pools.nprNid.query<NprPerson>(
    `SELECT p.uin, p.full_name, p.first_name, p.surname, p.date_of_birth, p.sex, p.citizenship, p.address,
            p.life_status,
            CASE WHEN p.islander_status = 'ISLANDER' THEN 'ISLANDER' ELSE permit.permit_type END AS residency_basis,
            CASE WHEN p.islander_status = 'ISLANDER' THEN NULL ELSE permit.expiry_date END AS permit_expiry
       FROM persons p
       LEFT JOIN LATERAL (
         SELECT permit_type, expiry_date FROM person_permits
          WHERE uin = p.uin AND permit_status = 'ACTIVE' AND expiry_date >= $2
          ORDER BY expiry_date DESC
          LIMIT 1
       ) permit ON TRUE
      WHERE p.uin = ANY($1)`,
    [uins, todayInTci()],
  );
  return new Map(res.rows.map((person) => [person.uin, person]));
}

/** Why a person can't hold an NID card or be an active NIB member, or null if they can. */
export function ineligibility(person: NprPerson | undefined): string | null {
  if (!person) return "Not in the population registry";
  if (person.life_status === "DECEASED") return "Registered as deceased";
  if (!person.residency_basis) return "No Islander Status or permit in force";
  return null;
}

export type Resident = NprPerson & { residency_basis: ResidencyBasis };

export async function requireResident(pools: AgencyPools, uin: string): Promise<Resident> {
  const person = (await readNprPersons(pools, [uin])).get(uin);
  const problem = ineligibility(person);
  if (problem) throw new AgencyError(person ? 409 : 404, `${uin}: ${problem}`);
  return person as Resident;
}
