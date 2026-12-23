import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const root = process.cwd();
const script = path.join(root, 'scripts/coverage-ratchet.mjs');
const fixtureFile = 'frontend/src/AccessibleDialog.jsx';

test('passes changed files within the allowed coverage margin', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kitewell-ratchet-'));
  try {
    const baseline = path.join(dir, 'baseline.json');
    const current = path.join(dir, 'current.json');
    const changed = path.join(dir, 'changed.txt');
    writeFileSync(baseline, JSON.stringify({ files: { [fixtureFile]: { lines: { total: 100, covered: 60 } } } }));
    writeFileSync(current, JSON.stringify({ [fixtureFile]: { lines: { total: 100, covered: 58 } } }));
    writeFileSync(changed, `${fixtureFile}\n`);
    const result = spawnSync(process.execPath, [script, 'check', baseline, changed, current], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /pass/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fails changed files below baseline minus the configured margin', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kitewell-ratchet-'));
  try {
    const baseline = path.join(dir, 'baseline.json');
    const current = path.join(dir, 'current.json');
    const changed = path.join(dir, 'changed.txt');
    writeFileSync(baseline, JSON.stringify({ files: { [fixtureFile]: { lines: { total: 100, covered: 60 } } } }));
    writeFileSync(current, JSON.stringify({ [fixtureFile]: { lines: { total: 100, covered: 57 } } }));
    writeFileSync(changed, `${fixtureFile}\n`);
    const result = spawnSync(process.execPath, [script, 'check', baseline, changed, current], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /AccessibleDialog\.jsx.*coverage/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('requires new source files to meet the minimum', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'kitewell-ratchet-'));
  try {
    const baseline = path.join(dir, 'baseline.json');
    const current = path.join(dir, 'current.json');
    const changed = path.join(dir, 'changed.txt');
    writeFileSync(baseline, JSON.stringify({ files: {} }));
    writeFileSync(current, JSON.stringify({ [fixtureFile]: { lines: { total: 100, covered: 19 } } }));
    writeFileSync(changed, `${fixtureFile}\n`);
    const result = spawnSync(process.execPath, [script, 'check', baseline, changed, current], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /new file line coverage 19\.0% is below 20%/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
