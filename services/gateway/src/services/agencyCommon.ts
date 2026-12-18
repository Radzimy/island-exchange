import type { AgencyPools } from "../agencyPools.js";

/** A request an agency service refuses; routes return it as { error } with this status. */
export class AgencyError extends Error {
  constructor(
    readonly statusCode: 400 | 401 | 403 | 404 | 409 | 429,
    message: string,
  ) {
    super(message);
    this.name = "AgencyError";
  }
}

export function clean(value: string | null | undefined): string | null {
  return value?.trim() || null;
}

export function required(value: string | null | undefined, field: string): string {
  const cleaned = clean(value);
  if (!cleaned) throw new AgencyError(400, `${field} is required`);
  return cleaned;
}

/** What the approving officer adds to an application. */
export interface ApprovalDecision {
  officerId: string;
  abisSearchRef?: string | null;
  /** The UIN the applicant already holds, if any. */
  matchedUin?: string | null;
  /** Possible duplicates the officer has confirmed are different people. */
  notDuplicateOf?: string[];
}

/** The UIN issued at birth, if the certificate is in the Civil Registry. */
export async function findUinByBirthCertificate(
  pools: AgencyPools,
  certificateNo: string | null,
): Promise<string | null> {
  if (!certificateNo) return null;
  const res = await pools.civilRegistry.query<{ child_uin: string }>(
    "SELECT child_uin FROM birth_records WHERE certificate_no = $1",
    [certificateNo],
  );
  return res.rows[0]?.child_uin ?? null;
}

/** Uses a UIN already known from a document (`source`), and refuses an officer's entry that contradicts it. */
export function withKnownUin(decision: ApprovalDecision, knownUin: string | null, source: string): ApprovalDecision {
  const enteredUin = clean(decision.matchedUin);
  if (knownUin && enteredUin && knownUin !== enteredUin) {
    throw new AgencyError(409, `${source} belongs to ${knownUin}, not ${enteredUin}`);
  }
  return { ...decision, matchedUin: knownUin ?? enteredUin };
}

/** The allocator's biometric and review inputs for an officer's decision. */
export function toAllocatorChecks(decision: ApprovalDecision, officerId: string) {
  const abisSearchRef = clean(decision.abisSearchRef);
  const matchedUin = clean(decision.matchedUin);
  return {
    biometricDedup:
      abisSearchRef || matchedUin ? { performed: abisSearchRef !== null, abisSearchRef, matchedUin } : null,
    duplicateReview: decision.notDuplicateOf?.length
      ? { reviewedBy: officerId, notDuplicateOf: decision.notDuplicateOf }
      : null,
  };
}
