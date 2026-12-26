#!/usr/bin/env node
/**
 * Measure the actual production bundle (#833).
 *
 * Reads the emitted files in `dist/`, lists every JS/CSS chunk with its raw
 * and gzip size, writes `dist/bundle-report.json`, and fails when the
 * configured entry or total budget is exceeded.
 *
 * Usage: node scripts/bundle-report.mjs [--dist <dir>] [--budget <file>]
 */

import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import { pathToFileURL } from "node:url";

const CHUNK_EXTENSIONS = new Set([".js", ".css"]);

export function gzipSize(buffer) {
  return gzipSync(buffer, { level: 9 }).length;
}

async function walk(dir, prefix = "") {
  const found = [];
  for (const entry of await readdir(path.join(dir, prefix), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...(await walk(dir, relative)));
    else found.push(relative);
  }
  return found.sort();
}

/** Every emitted JS/CSS chunk, with raw and gzip byte counts. */
export async function listChunks(distDir) {
  const files = await walk(distDir);
  const chunks = [];
  for (const file of files) {
    if (!file.startsWith("assets/")) continue;
    if (!CHUNK_EXTENSIONS.has(path.extname(file))) continue;
    const buffer = await readFile(path.join(distDir, file));
    chunks.push({
      file: `/${file}`,
      rawBytes: buffer.length,
      gzipBytes: gzipSize(buffer),
    });
  }
  return chunks.sort((a, b) => b.rawBytes - a.rawBytes);
}

/** The entry script referenced by `index.html`, as a `/assets/...` path. */
export async function findEntry(distDir) {
  const html = await readFile(path.join(distDir, "index.html"), "utf8");
  const match = html.match(/<script[^>]+src="([^"]+\.js)"/i);
  if (!match) return null;
  const pathname = new URL(match[1], "https://kitewell.invalid/").pathname;
  const assetIndex = pathname.indexOf("/assets/");
  return assetIndex >= 0 ? pathname.slice(assetIndex) : pathname;
}

export async function buildReport(distDir) {
  const chunks = await listChunks(distDir);
  const entryPath = await findEntry(distDir);
  const entry = chunks.find((chunk) => chunk.file === entryPath) ?? null;
  const totals = chunks.reduce(
    (sum, chunk) => ({
      rawBytes: sum.rawBytes + chunk.rawBytes,
      gzipBytes: sum.gzipBytes + chunk.gzipBytes,
    }),
    { rawBytes: 0, gzipBytes: 0 }
  );
  return {
    generatedAt: new Date().toISOString(),
    entry,
    chunks,
    totals,
    largest: chunks[0] ?? null,
    fingerprint: createHash("sha256")
      .update(chunks.map((chunk) => `${chunk.file}:${chunk.rawBytes}`).join("\n"))
      .digest("hex")
      .slice(0, 12),
  };
}

/**
 * Compare a report with the configured baseline plus regression margin.
 * Returns `{ ok, allowed, violations }`.
 */
export function evaluateBudgets(report, budget) {
  const margin = Number(budget?.regressionMarginPercent ?? 0);
  const allowedFor = (key) =>
    Math.round(Number(budget?.baseline?.[key] ?? 0) * (1 + margin / 100));
  const allowed = {
    entryRawBytes: allowedFor("entryRawBytes"),
    entryGzipBytes: allowedFor("entryGzipBytes"),
    totalRawBytes: allowedFor("totalRawBytes"),
    totalGzipBytes: allowedFor("totalGzipBytes"),
  };
  const violations = [];
  const measured = {
    entryRawBytes: report?.entry?.rawBytes ?? 0,
    entryGzipBytes: report?.entry?.gzipBytes ?? 0,
    totalRawBytes: report?.totals?.rawBytes ?? 0,
    totalGzipBytes: report?.totals?.gzipBytes ?? 0,
  };
  for (const [key, limit] of Object.entries(allowed)) {
    if (limit > 0 && measured[key] > limit) {
      violations.push({
        key,
        measured: measured[key],
        allowed: limit,
        overBy: measured[key] - limit,
        offending: key.startsWith("entry")
          ? report?.entry?.file ?? "entry chunk"
          : report?.largest?.file ?? "total bundle",
      });
    }
  }
  return { ok: violations.length === 0, allowed, measured, violations };
}

export function formatReport(report, evaluation) {
  const lines = [];
  lines.push(`Bundle report (${report.generatedAt})`);
  lines.push("");
  lines.push("Chunk                                          raw        gzip");
  for (const chunk of report.chunks) {
    lines.push(
      `${chunk.file.padEnd(44)} ${String(chunk.rawBytes).padStart(9)} ${String(chunk.gzipBytes).padStart(10)}`
    );
  }
  lines.push("");
  lines.push(`Total raw: ${report.totals.rawBytes} bytes`);
  lines.push(`Total gzip: ${report.totals.gzipBytes} bytes`);
  if (report.entry) {
    lines.push(`Entry ${report.entry.file}: ${report.entry.rawBytes} raw / ${report.entry.gzipBytes} gzip`);
  }
  lines.push("");
  if (evaluation.ok) {
    lines.push("Budgets: OK");
    for (const [key, limit] of Object.entries(evaluation.allowed)) {
      if (limit > 0) lines.push(`  ${key}: ${evaluation.measured[key]} / ${limit}`);
    }
  } else {
    lines.push("Budgets: FAILED");
    for (const violation of evaluation.violations) {
      lines.push(
        `  ${violation.offending} ${violation.key} measured ${violation.measured} bytes, allowed ${violation.allowed} bytes (over by ${violation.overBy})`
      );
    }
  }
  return lines.join("\n");
}

function parseArgs(argv) {
  const options = { distDir: path.resolve("dist"), budgetFile: path.resolve("bundle-budget.json") };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--dist" && argv[i + 1]) options.distDir = path.resolve(argv[i + 1]);
    if (argv[i] === "--budget" && argv[i + 1]) options.budgetFile = path.resolve(argv[i + 1]);
  }
  return options;
}

async function main() {
  const { distDir, budgetFile } = parseArgs(process.argv.slice(2));
  if (!existsSync(path.join(distDir, "index.html"))) {
    console.error(`No production build at ${distDir}. Run "npm run build" first.`);
    process.exit(2);
  }
  if (!existsSync(budgetFile)) {
    console.error(`No budget configuration at ${budgetFile}.`);
    process.exit(2);
  }
  const budget = JSON.parse(await readFile(budgetFile, "utf8"));
  const report = await buildReport(distDir);
  const evaluation = evaluateBudgets(report, budget);
  const text = formatReport(report, evaluation);
  await writeFile(
    path.join(distDir, "bundle-report.json"),
    `${JSON.stringify({ ...report, budgets: evaluation }, null, 2)}\n`
  );
  await writeFile(path.join(distDir, "bundle-report.txt"), `${text}\n`);
  console.log(text);
  if (!evaluation.ok) process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
