import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildReport,
  evaluateBudgets,
  formatReport,
  gzipSize,
} from "../scripts/bundle-report.mjs";

const dirs = [];

async function fixture({ entryBytes = 1000, lazyBytes = 500, cssBytes = 100 } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "kitewell-bundle-"));
  dirs.push(dir);
  await mkdir(path.join(dir, "assets"), { recursive: true });
  await writeFile(
    path.join(dir, "index.html"),
    '<script type="module" crossorigin src="/kitewell/assets/index-abc.js"></script>'
  );
  await writeFile(path.join(dir, "assets", "index-abc.js"), "x".repeat(entryBytes));
  await writeFile(path.join(dir, "assets", "lazy-def.js"), "y".repeat(lazyBytes));
  await writeFile(path.join(dir, "assets", "index-abc.css"), "z".repeat(cssBytes));
  await writeFile(path.join(dir, "assets", "font.woff2"), "f".repeat(999));
  return dir;
}

afterEach(async () => {
  while (dirs.length) await rm(dirs.pop(), { recursive: true, force: true });
});

describe("bundle report", () => {
  it("measures the emitted production chunks, not an estimate", async () => {
    const dir = await fixture();
    const report = await buildReport(dir);
    expect(report.chunks).toHaveLength(3);
    expect(report.chunks.some((chunk) => chunk.file.endsWith(".woff2"))).toBe(false);
    expect(report.entry).toMatchObject({ file: "/assets/index-abc.js", rawBytes: 1000 });
    expect(report.totals.rawBytes).toBe(1600);
    expect(report.totals.gzipBytes).toBeGreaterThan(0);
    expect(report.entry.gzipBytes).toBe(gzipSize(Buffer.from("x".repeat(1000))));
  });

  it("passes budgets inside the regression margin", async () => {
    const dir = await fixture();
    const report = await buildReport(dir);
    const evaluation = evaluateBudgets(report, {
      baseline: { entryRawBytes: 1000, entryGzipBytes: 0, totalRawBytes: 1600, totalGzipBytes: 0 },
      regressionMarginPercent: 5,
    });
    expect(evaluation.ok).toBe(true);
    expect(evaluation.allowed.entryRawBytes).toBe(1050);
  });

  it("fails and names the offending chunk when a budget is exceeded", async () => {
    const dir = await fixture({ entryBytes: 2000 });
    const report = await buildReport(dir);
    const evaluation = evaluateBudgets(report, {
      baseline: { entryRawBytes: 1000, entryGzipBytes: 0, totalRawBytes: 10000, totalGzipBytes: 0 },
      regressionMarginPercent: 0,
    });
    expect(evaluation.ok).toBe(false);
    expect(evaluation.violations[0].offending).toBe("/assets/index-abc.js");
    expect(evaluation.violations[0].measured).toBe(2000);
    const text = formatReport(report, evaluation);
    expect(text).toContain("Budgets: FAILED");
    expect(text).toContain("/assets/index-abc.js");
    expect(text).toContain("measured 2000 bytes");
  });
});
