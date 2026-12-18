import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { AgencyPools } from "../agencyPools.js";
import { appendAuditLog } from "./agencyAudit.js";
import { AgencyError, required } from "./agencyCommon.js";

// Accounts on the public portal. Staff pages such as /immigration have no logins yet.

export const ACCOUNT_TYPES = ["COUPLE", "MARRIAGE_OFFICER", "REGISTRAR"] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];

export interface Account {
  id: number;
  accountType: AccountType;
  status: "PENDING" | "ACTIVE" | "REJECTED";
  fullName: string;
  email: string;
  authorisationNo: string | null;
}

export const SESSION_HOURS = 8;
export const MIN_PASSWORD_LENGTH = 10;
const MAX_FAILED_LOGINS = 5;
const LOCK_MINUTES = 15;

const ACCOUNT_COLUMNS = `id, account_type AS "accountType", status, full_name AS "fullName", email,
  authorisation_no AS "authorisationNo"`;

const derive = promisify(scrypt) as (password: string, salt: Buffer, length: number) => Promise<Buffer>;
const tokenHash = (token: string): string => createHash("sha256").update(token).digest("hex");

async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  return `${salt.toString("hex")}:${(await derive(password, salt, 64)).toString("hex")}`;
}

async function passwordMatches(password: string, stored: string): Promise<boolean> {
  const [salt, expected] = stored.split(":").map((part) => Buffer.from(part, "hex")) as [Buffer, Buffer];
  return timingSafeEqual(await derive(password, salt, expected.length), expected);
}

// Compared with when the email is unknown, so the reply takes as long as for a wrong password.
const decoyHash = hashPassword(randomBytes(16).toString("hex"));

export function requireEmail(value: string | null | undefined, field: string): string {
  const email = required(value, field).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AgencyError(400, `${field} is not an email address`);
  return email;
}

/** Marriage officers and registrars wait for the Registrar General's office to approve their account. */
export async function createAccount(
  pools: AgencyPools,
  input: {
    accountType: AccountType;
    fullName: string;
    email: string;
    password: string;
    authorisationNo?: string | null;
  },
): Promise<Account> {
  const fullName = required(input.fullName, "fullName");
  const email = requireEmail(input.email, "email");
  const isOfficer = input.accountType !== "COUPLE";
  const authorisationNo = isOfficer ? required(input.authorisationNo, "authorisationNo") : null;
  if (input.password.length < MIN_PASSWORD_LENGTH) {
    throw new AgencyError(400, `The password needs at least ${MIN_PASSWORD_LENGTH} characters`);
  }
  const res = await pools.portal.query<Account>(
    `INSERT INTO accounts (account_type, status, full_name, email, password_hash, authorisation_no)
     VALUES ($1,$2,$3,$4,$5,$6)
     ON CONFLICT (email) DO NOTHING
     RETURNING ${ACCOUNT_COLUMNS}`,
    [
      input.accountType,
      isOfficer ? "PENDING" : "ACTIVE",
      fullName,
      email,
      await hashPassword(input.password),
      authorisationNo,
    ],
  );
  if (!res.rows[0]) throw new AgencyError(409, "There is already an account with that email address");
  return res.rows[0];
}

/** Returns a new session's token. */
export async function login(pools: AgencyPools, emailInput: string, password: string): Promise<string> {
  const email = emailInput.trim().toLowerCase();
  const account = (
    await pools.portal.query<{ id: number; password_hash: string; locked: boolean }>(
      "SELECT id, password_hash, COALESCE(locked_until > NOW(), FALSE) AS locked FROM accounts WHERE email = $1",
      [email],
    )
  ).rows[0];
  if (account?.locked) {
    throw new AgencyError(429, `Too many failed attempts. Try again in ${LOCK_MINUTES} minutes`);
  }
  const matches = await passwordMatches(password, account?.password_hash ?? (await decoyHash));
  if (!account || !matches) {
    if (account) {
      await pools.portal.query(
        `UPDATE accounts
            SET failed_logins = CASE WHEN failed_logins + 1 >= $2 THEN 0 ELSE failed_logins + 1 END,
                locked_until = CASE WHEN failed_logins + 1 >= $2 THEN NOW() + make_interval(mins => $3) END
          WHERE id = $1`,
        [account.id, MAX_FAILED_LOGINS, LOCK_MINUTES],
      );
    }
    throw new AgencyError(401, "Wrong email address or password");
  }
  const token = randomBytes(32).toString("base64url");
  await pools.portal.query("UPDATE accounts SET failed_logins = 0, locked_until = NULL WHERE id = $1", [account.id]);
  await pools.portal.query("DELETE FROM sessions WHERE expires_at < NOW()");
  await pools.portal.query(
    "INSERT INTO sessions (token_hash, account_id, expires_at) VALUES ($1,$2,NOW() + make_interval(hours => $3))",
    [tokenHash(token), account.id, SESSION_HOURS],
  );
  return token;
}

export async function logout(pools: AgencyPools, token: string | null): Promise<void> {
  if (token) await pools.portal.query("DELETE FROM sessions WHERE token_hash = $1", [tokenHash(token)]);
}

export async function accountOf(pools: AgencyPools, token: string | null): Promise<Account> {
  const account = token
    ? (
        await pools.portal.query<Account>(
          `SELECT ${ACCOUNT_COLUMNS} FROM accounts
            WHERE id = (SELECT account_id FROM sessions WHERE token_hash = $1 AND expires_at > NOW())`,
          [tokenHash(token)],
        )
      ).rows[0]
    : undefined;
  if (!account) throw new AgencyError(401, "Log in first");
  return account;
}

/** An approved marriage officer or registrar. */
export function requireOfficer(account: Account): void {
  if (account.accountType === "COUPLE") throw new AgencyError(403, "Only a marriage officer or registrar can do this");
  requireActive(account);
}

export function requireActive(account: Account): void {
  if (account.status === "ACTIVE") return;
  throw new AgencyError(
    403,
    account.status === "PENDING"
      ? "The Registrar General's office has not approved this account yet"
      : "The Registrar General's office did not approve this account",
  );
}

export async function decideAccount(pools: AgencyPools, id: number, approved: boolean, officer: string) {
  const officerId = required(officer, "officerId");
  const res = await pools.portal.query<{ status: string }>(
    "UPDATE accounts SET status = $2, decided_by = $3 WHERE id = $1 AND status = 'PENDING' RETURNING status",
    [id, approved ? "ACTIVE" : "REJECTED", officerId],
  );
  if (!res.rows[0]) throw new AgencyError(409, `Account ${id} is not waiting for approval`);
  await appendAuditLog({
    sourceSystem: "CIV_REG",
    targetSystem: "PORTAL",
    action: approved ? "OFFICER_ACCOUNT_APPROVED" : "OFFICER_ACCOUNT_REJECTED",
    requestId: String(id),
    outcome: "SUCCESS",
  });
  return { id, status: res.rows[0].status };
}

export async function officerAccounts(pools: AgencyPools): Promise<Account[]> {
  return (
    await pools.portal.query<Account>(
      `SELECT ${ACCOUNT_COLUMNS} FROM accounts WHERE account_type <> 'COUPLE' ORDER BY (status = 'PENDING') DESC, id DESC LIMIT 100`,
    )
  ).rows;
}
