import test from 'node:test';
import assert from 'node:assert/strict';
import { cargoFindings, evaluateFindings, npmFindings } from './check-advisories.mjs';

test('npm parser ignores low and moderate findings and extracts high advisory ids', () => {
  const findings = npmFindings({ vulnerabilities: {
    small: { severity: 'moderate', via: [{ source: 'GHSA-low' }] },
    affected: { severity: 'high', range: '<2', via: [{ source: 123, url: 'https://github.com/advisories/GHSA-high' }] },
  } });
  assert.deepEqual(findings.map(({ id, package: name }) => [id, name]), [['GHSA-high', 'affected']]);
});

test('Cargo parser retains advisory id and package', () => {
  const findings = cargoFindings({ vulnerabilities: { list: [{
    advisory: { id: 'RUSTSEC-2026-0001' },
    package: { name: 'example', version: '1.2.3' },
  }] } });
  assert.equal(findings[0].id, 'RUSTSEC-2026-0001');
  assert.equal(findings[0].package, 'example');
});

test('reviewed advisory passes only before its explicit expiry date', () => {
  const findings = [{ ecosystem: 'cargo', id: 'RUSTSEC-2026-0001', package: 'example', version: '1.2.3', severity: 'advisory' }];
  const allowlist = { advisories: [{
    ecosystem: 'cargo', id: 'RUSTSEC-2026-0001', package: 'example',
    expires: '2026-12-31', reason: 'Upstream fix is not released yet.',
  }] };
  assert.deepEqual(evaluateFindings(findings, allowlist, '2026-12-23'), []);
  assert.match(evaluateFindings(findings, allowlist, '2027-01-01').join('\n'), /expired|unreviewed/);
});

test('unreviewed and stale unused allowlist entries fail', () => {
  const findings = [{ ecosystem: 'npm', id: 'GHSA-new', package: 'p', version: '1', severity: 'critical' }];
  const errors = evaluateFindings(findings, { advisories: [{
    ecosystem: 'npm', id: 'GHSA-old', expires: '2026-12-31', reason: 'obsolete',
  }] }, '2026-12-23');
  assert.match(errors.join('\n'), /unreviewed npm advisory GHSA-new/);
  assert.match(errors.join('\n'), /unused allowlist entry npm:GHSA-old/);
});
