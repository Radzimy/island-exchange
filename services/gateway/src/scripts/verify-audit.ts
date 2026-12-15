import { verifyAuditChain } from "../audit.js";
import { pool } from "../db.js";

try {
  const result = await verifyAuditChain(pool);
  if (result.ok) {
    console.log(`Audit chain verified: ${result.rowCount} row(s) intact.`);
    if (result.legacyRowCount > 0) {
      console.log(`  ${result.legacyRowCount} of them are pinned legacy rows (see LEGACY_AUDIT_ROWS in src/audit.ts).`);
    }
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
