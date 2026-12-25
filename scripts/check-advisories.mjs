#!/usr/bin/env node

import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    throw new Error(`cannot read valid JSON from ${file}: ${error.message}`);
  }
}

function cargoFindings(report) {
  if (!report || typeof report !== 'object' || !report.vulnerabilities) {
    throw new Error('cargo audit output has no vulnerabilities section');
  }
  return (report.vulnerabilities.list ?? []).map((item) => ({
    ecosystem: 'cargo',
    id: item.advisory?.id,
    package: item.package?.name,
    version: item.package?.version,
    severity: item.advisory?.cvss?.severity ?? 'advisory',
  }));
}

function npmFindings(report) {
  if (report?.error) throw new Error(`npm audit failed: ${report.error.summary ?? report.error.message ?? 'registry error'}`);
  if (!report || typeof report !== 'object' || !report.vulnerabilities) {
    throw new Error('npm audit output has no vulnerabilities section');
  }
  const rank = { low: 1, moderate: 2, high: 3, critical: 4 };
  const findings = [];
  for (const [packageName, item] of Object.entries(report.vulnerabilities)) {
    if ((rank[item.severity] ?? 0) < rank.high) continue;
    const ids = (item.via ?? [])
      .filter((via) => via && typeof via === 'object')
      .map((via) => {
        if (typeof via.id === 'string') return via.id;
        if (typeof via.source === 'string' && /^(GHSA|CVE|npm)-/.test(via.source)) return via.source;
        const urlId = typeof via.url === 'string'
          ? via.url.match(/\/(GHSA-[A-Za-z0-9-]+|CVE-\d{4}-\d+)(?:$|[?#])/i)?.[1]
          : undefined;
        if (urlId) return urlId;
        if (Number.isInteger(via.source)) return `npm-${via.source}`;
        return undefined;
      })
      .filter((id) => typeof id === 'string');
    for (const id of ids.length ? ids : [`${packageName}@${item.range ?? 'unknown-range'}`]) {
      findings.push({
        ecosystem: 'npm',
        id,
        package: packageName,
        version: item.range ?? 'unknown',
        severity: item.severity,
      });
    }
  }
  return findings;
}

function evaluateFindings(findings, allowlist, today = new Date().toISOString().slice(0, 10)) {
  const entries = allowlist.advisories ?? [];
  const errors = [];
  const matched = new Set();
  for (const entry of entries) {
    if (!entry.ecosystem || !entry.id || !entry.expires || !entry.reason) {
      errors.push(`invalid allowlist entry: ${JSON.stringify(entry)}`);
    } else if (!/^\d{4}-\d{2}-\d{2}$/.test(entry.expires) || entry.expires < today) {
      errors.push(`expired or invalid allowlist date for ${entry.ecosystem}:${entry.id} (${entry.expires})`);
    }
  }

  for (const finding of findings) {
    const index = entries.findIndex((entry) =>
      entry.ecosystem === finding.ecosystem
      && entry.id === finding.id
      && (entry.package === undefined || entry.package === '*' || entry.package === finding.package));
    const entry = entries[index];
    if (!entry || entry.expires < today) {
      errors.push(`unreviewed ${finding.ecosystem} advisory ${finding.id} in ${finding.package}@${finding.version} (${finding.severity})`);
    } else {
      matched.add(index);
      console.log(`allowlisted ${finding.ecosystem} ${finding.id} ${finding.package} until ${entry.expires}: ${entry.reason}`);
    }
  }

  entries.forEach((entry, index) => {
    if (!matched.has(index)) errors.push(`unused allowlist entry ${entry.ecosystem}:${entry.id}; remove it after the advisory is fixed`);
  });
  return errors;
}

export { cargoFindings, evaluateFindings, npmFindings };

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const allowlist = readJson(process.argv[2] ?? 'security/advisory-allowlist.json');
    const cargoFile = process.argv.at(-1) ?? 'cargo-audit.json';
    const npmFiles = process.argv.slice(3, -1);
    const npm = (npmFiles.length ? npmFiles : ['npm-audit.json']).flatMap((file) => npmFindings(readJson(file)));
    const cargo = cargoFindings(readJson(cargoFile));
    const errors = evaluateFindings([...npm, ...cargo], allowlist);
    if (errors.length) {
      console.error(errors.map((error) => `ERROR: ${error}`).join('\n'));
      process.exitCode = 1;
    } else {
      console.log(`Advisory check passed (${npm.length} high/critical npm, ${cargo.length} Cargo findings).`);
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
