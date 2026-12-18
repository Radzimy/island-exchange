import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import type { AgencyPools } from "../agencyPools.js";
import { appendAuditLog } from "./agencyAudit.js";
import { AgencyError, required } from "./agencyCommon.js";
import { todayInTci } from "./uinAllocator.js";

// Documents the Civil Registry issues, and the once-off codes that let people download them.

export type CertificateKind =
  | "MARRIAGE_LICENCE"
  | "MARRIAGE"
  | "DIVORCE"
  | "NO_IMPEDIMENT"
  | "ADOPTION"
  | "REVISED_BIRTH";

export interface CertificateContent {
  title: string;
  fields: [label: string, value: string | null][];
  note?: string;
}

const CODE_VALID_DAYS = 30;
/** Leaves out characters that are easily confused, such as 0 and O. */
const CODE_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** A number that can't be guessed from the one before it. */
export const newNumber = (prefix: string): string =>
  `${prefix}-${todayInTci().slice(0, 4)}-${randomBytes(4).toString("hex").toUpperCase()}`;

const codeHash = (certificateNo: string, code: string): string =>
  createHash("sha256").update(`${certificateNo}:${code}`).digest("hex");

export async function issueCertificate(
  client: PoolClient,
  certificate: {
    certificateNo: string;
    kind: CertificateKind;
    /** The application, divorce or adoption it belongs to. */
    recordRef: string;
    content: CertificateContent;
    issuedBy: string;
  },
): Promise<void> {
  await client.query(
    "INSERT INTO certificates (certificate_no, kind, record_ref, content, issued_by) VALUES ($1,$2,$3,$4,$5)",
    [
      certificate.certificateNo,
      certificate.kind,
      certificate.recordRef,
      JSON.stringify(certificate.content),
      certificate.issuedBy,
    ],
  );
}

/** Stands in for an email service: the message is only stored, and shown at /civil-registry. */
export async function sendEmail(client: PoolClient, to: string, subject: string, body: string): Promise<void> {
  await client.query("INSERT INTO simulated_emails (to_email, subject, body) VALUES ($1,$2,$3)", [to, subject, body]);
}

/** Emails a new once-off code. An earlier unused code for the certificate stops working. */
export async function sendDownloadCode(client: PoolClient, certificateNo: string, email: string): Promise<void> {
  const found = await client.query<{ kind: CertificateKind; content: CertificateContent }>(
    "SELECT kind, content FROM certificates WHERE certificate_no = $1 FOR UPDATE",
    [certificateNo],
  );
  const certificate = found.rows[0];
  if (!certificate) throw new AgencyError(404, `Certificate ${certificateNo} not found`);

  const code = Array.from({ length: 10 }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join("");
  await client.query("DELETE FROM certificate_codes WHERE certificate_no = $1 AND used_at IS NULL", [certificateNo]);
  await client.query(
    "INSERT INTO certificate_codes (certificate_no, code_hash, expires_at) VALUES ($1,$2,NOW() + make_interval(days => $3))",
    [certificateNo, codeHash(certificateNo, code), CODE_VALID_DAYS],
  );
  await sendEmail(
    client,
    email,
    `${certificate.content.title} ready to download`,
    `Certificate number: ${certificateNo}\nOnce-off code: ${code}\nUse both on the portal within ${CODE_VALID_DAYS} days. The code works once.`,
  );
}

/** The certificate, in exchange for its code. The code can't be used again. */
export async function downloadWithCode(
  pools: AgencyPools,
  certificateNoInput: string,
  codeInput: string,
): Promise<string> {
  const certificateNo = required(certificateNoInput, "certificateNo").toUpperCase();
  const code = required(codeInput, "code").toUpperCase();
  const used = await pools.civilRegistry.query(
    `UPDATE certificate_codes SET used_at = NOW()
      WHERE certificate_no = $1 AND code_hash = $2 AND used_at IS NULL AND expires_at > NOW()`,
    [certificateNo, codeHash(certificateNo, code)],
  );
  if (used.rowCount === 0) {
    throw new AgencyError(403, "That certificate number and code don't match, or the code has expired or been used");
  }
  return certificateDocument(pools, certificateNo, "PORTAL");
}

const escapeHtml = (text: string): string =>
  text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** The certificate as a page of its own, to print or save. Every view is in the audit log. */
export async function certificateDocument(
  pools: AgencyPools,
  certificateNo: string,
  viewer: "CIV_REG" | "PORTAL",
): Promise<string> {
  const res = await pools.civilRegistry.query<{ content: CertificateContent; issued_at: Date }>(
    "SELECT content, issued_at FROM certificates WHERE certificate_no = $1",
    [certificateNo],
  );
  const certificate = res.rows[0];
  if (!certificate) throw new AgencyError(404, `Certificate ${certificateNo} not found`);
  await appendAuditLog({
    sourceSystem: viewer,
    targetSystem: "CIV_REG",
    action: "CERTIFICATE_VIEWED",
    requestId: `${certificateNo}:${randomUUID()}`,
    outcome: "SUCCESS",
  });
  const { title, fields, note } = certificate.content;
  const issued = certificate.issued_at.toLocaleDateString("en-CA", { timeZone: "America/Grand_Turk" });
  const rows = fields
    .filter(([, value]) => value)
    .map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value!)}</dd>`)
    .join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)} ${escapeHtml(certificateNo)}</title>
<style>
body { margin: 0; padding: 24px; background: #fff; color: #0f172a; font-family: Georgia, "Times New Roman", serif; }
main { max-width: 680px; margin: 0 auto; padding: 36px 40px; border: 3px double #0f172a; }
header { text-align: center; margin-bottom: 28px; }
header p { margin: 0; font-size: 14px; }
h1 { margin: 10px 0 6px; font-size: 26px; }
dl { display: grid; grid-template-columns: 200px minmax(0, 1fr); gap: 10px 16px; margin: 0; }
dt { color: #475569; font-size: 14px; }
dd { margin: 0; overflow-wrap: anywhere; }
footer { margin-top: 28px; font-size: 13px; color: #475569; }
@media (max-width: 560px) { main { padding: 20px; } dl { grid-template-columns: minmax(0, 1fr); gap: 2px; } dd { margin-bottom: 10px; } }
</style>
</head>
<body>
<main>
<header>
<p>Turks and Caicos Islands</p>
<p>Registrar General's Office</p>
<h1>${escapeHtml(title)}</h1>
<p>No. ${escapeHtml(certificateNo)}</p>
</header>
<dl>
${rows}
</dl>
<footer>${note ? `<p>${escapeHtml(note)}</p>` : ""}<p>Issued ${issued}. Prototype document, not valid for legal use.</p></footer>
</main>
</body>
</html>`;
}
