#!/usr/bin/env node
/**
 * Verify a Kitewell audit-log NDJSON export offline.
 *
 * Usage:
 *   node scripts/verify-audit-export.mjs export.ndjson
 *   cat export.ndjson | node scripts/verify-audit-export.mjs
 *
 * Exits 0 when the chain verifies, 1 when the first broken link is reported.
 */
import fs from "node:fs";
import { verifyAuditExportText } from "../backend/src/auditLog.js";

function readInput() {
  const file = process.argv[2];
  if (file) return fs.readFileSync(file, "utf8");
  if (process.stdin.isTTY) {
    throw new Error("Pass an export file path or pipe NDJSON on stdin.");
  }
  return fs.readFileSync(0, "utf8");
}

try {
  const text = readInput();
  const result = verifyAuditExportText(text);
  if (result.ok) {
    console.log(
      `Audit chain verified: ${result.checked} entr${result.checked === 1 ? "y" : "ies"}` +
        (result.head ? `, head #${result.head.seq} ${result.head.hash.slice(0, 12)}…` : ""),
    );
    process.exit(0);
  } else {
    console.error(
      `Audit chain INVALID at sequence ${result.brokenAt ?? "?"}: ${result.reason}`,
    );
    process.exit(1);
  }
} catch (error) {
  console.error(`Audit verification failed: ${error.message}`);
  process.exit(1);
}
