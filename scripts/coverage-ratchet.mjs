#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const DEFAULT_MARGIN = Number(process.env.COVERAGE_MARGIN ?? 2);
const NEW_FILE_MINIMUM = Number(process.env.NEW_FILE_MINIMUM ?? 20);

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function repoPath(file) {
  const normalized = file.replaceAll('\\', '/');
  for (const marker of ['/frontend/', '/backend/', '/contracts/']) {
    const index = normalized.lastIndexOf(marker);
    if (index >= 0) return normalized.slice(index + 1);
  }
  return path.relative(ROOT, path.resolve(file)).replaceAll('\\', '/');
}

function percent(covered, total) {
  return total === 0 ? 100 : (covered / total) * 100;
}

function fromVitest(report, target) {
  for (const [file, value] of Object.entries(report)) {
    if (file === 'total') continue;
    if (!value.lines || !Number.isFinite(value.lines.total) || !Number.isFinite(value.lines.covered)) continue;
    target[repoPath(file)] = { lines: { total: value.lines.total, covered: value.lines.covered } };
  }
}

function fromLlvm(report, target) {
  for (const group of report.data ?? []) {
    for (const value of group.files ?? []) {
      const lines = value.summary?.lines;
      if (!lines || !Number.isFinite(lines.count) || !Number.isFinite(lines.covered)) continue;
      target[repoPath(value.filename)] = { lines: { total: lines.count, covered: lines.covered } };
    }
  }
}

function loadCoverage(files) {
  const result = {};
  for (const file of files) {
    const report = readJson(file);
    if (Array.isArray(report.data)) fromLlvm(report, result);
    else fromVitest(report, result);
  }
  return result;
}

function writeBaseline(output, inputs) {
  const files = loadCoverage(inputs);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, `${JSON.stringify({ schemaVersion: 1, files }, null, 2)}\n`);
  console.log(`wrote ${output} with ${Object.keys(files).length} source files`);
}

function check(baselineFile, currentFiles, changedFile) {
  const baseline = readJson(baselineFile).files ?? {};
  const current = loadCoverage(currentFiles);
  const changed = new Set(fs.readFileSync(changedFile, 'utf8').split(/\r?\n/).filter(Boolean).map((file) => file.replaceAll('\\', '/')));
  const failures = [];
  const rows = [];
  for (const file of [...changed].sort()) {
    if (!/^(frontend|backend|contracts)\//.test(file)) continue;
    if (!fs.existsSync(file)) continue; // deleted or renamed-away source
    const value = current[file];
    if (!value) continue; // config, test, or generated file excluded by the reporters
    const actual = percent(value.lines.covered, value.lines.total);
    const previous = baseline[file];
    if (!previous) {
      rows.push({ file, baseline: null, current: actual, result: actual >= NEW_FILE_MINIMUM ? 'new file minimum met' : 'below new file minimum' });
      if (actual < NEW_FILE_MINIMUM) failures.push(`${file}: new file line coverage ${actual.toFixed(1)}% is below ${NEW_FILE_MINIMUM}%`);
      continue;
    }
    const before = percent(previous.lines.covered, previous.lines.total);
    const floor = Math.max(0, before - DEFAULT_MARGIN);
    rows.push({ file, baseline: before, current: actual, result: actual + 1e-9 >= floor ? 'pass' : 'coverage dropped' });
    if (actual + 1e-9 < floor) failures.push(`${file}: line coverage ${actual.toFixed(1)}% is below baseline ${before.toFixed(1)}% minus ${DEFAULT_MARGIN}% margin (${floor.toFixed(1)}%)`);
  }
  const summary = ['| Changed source file | Baseline | Current | Result |', '| --- | ---: | ---: | --- |'];
  if (!rows.length) summary.push('| No covered source files changed | — | — | pass |');
  for (const row of rows) summary.push(`| \`${row.file}\` | ${row.baseline === null ? 'new' : `${row.baseline.toFixed(1)}%`} | ${row.current.toFixed(1)}% | ${row.result} |`);
  const text = `${summary.join('\n')}\n`;
  console.log(text);
  const summaryFile = process.env.GITHUB_STEP_SUMMARY;
  if (summaryFile) fs.appendFileSync(summaryFile, `## Changed-file coverage ratchet\n\n${text}\n`);
  if (failures.length) {
    console.error(failures.join('\n'));
    process.exitCode = 1;
  }
}

const [mode, ...args] = process.argv.slice(2);
if (mode === 'baseline' && args.length >= 2) writeBaseline(args[0], args.slice(1));
else if (mode === 'check' && args.length >= 3) check(args[0], args.slice(2), args[1]);
else {
  console.error('usage: coverage-ratchet.mjs baseline OUTPUT SUMMARY... | check BASELINE CHANGED_FILES SUMMARY...');
  process.exitCode = 2;
}
