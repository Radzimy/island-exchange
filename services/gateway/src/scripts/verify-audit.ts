import { verifyAuditChain } from "../audit.js";
import { pool } from "../db.js";

try {
  const result = await verifyAuditChain(pool);
  if (result.ok) {
    console.log(`Audit chain verified: ${result.rowCount} row(s) intact.`);
    process.exitCode = 0;
  } else {
    console.error(`Audit chain BROKEN at audit_logs.id=${result.failedId}: ${result.reason}`);
    process.exitCode = 1;
  }
} catch (err) {
  console.error("Audit verification failed to run:", err);
  process.exitCode = 1;
} finally {
  await pool.end();
}
