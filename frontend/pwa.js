import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * Builds the offline shell: after the bundle is written, lists every file of
 * the release and writes `sw.js` next to them. Same idea as `csp.js`: the
 * static host cannot do any of this for us.
 */

const WORKER_FILE = "sw.js";
const TEMPLATE = path.join(import.meta.dirname, "pwa", WORKER_FILE);

/** Browsers that run service workers all read woff2, so older formats are skipped. */
const skipped = (file) => file === WORKER_FILE || file.endsWith(".woff") || file.endsWith(".map");

/** Paths of every file under `dir`, relative to it and with forward slashes. */
async function listFiles(dir, prefix = "") {
  const found = [];
  for (const entry of await readdir(path.join(dir, prefix), { withFileTypes: true })) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) found.push(...(await listFiles(dir, relative)));
    else found.push(relative);
  }
  return found.sort();
}

/** The release id changes whenever any precached file changes. */
export function releaseId(entries) {
  const hash = createHash("sha256");
  for (const [file, content] of entries) {
    hash.update(file).update("\0").update(createHash("sha256").update(content).digest()).update("\0");
  }
  return hash.digest("hex").slice(0, 12);
}

/** Fills the template in. `files` are paths relative to the site root. */
export function renderServiceWorker(template, { release, files }) {
  const precache = files.map((file) => (file === "index.html" ? "./" : file));
  return template
    .replace('"__RELEASE__"', JSON.stringify(release))
    .replace('"__PRECACHE__"', JSON.stringify(precache));
}

export function offlineShell() {
  let outDir;
  return {
    name: "kitewell-offline-shell",
    apply: "build",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    async closeBundle() {
      const files = (await listFiles(outDir)).filter((file) => !skipped(file));
      const entries = await Promise.all(
        files.map(async (file) => [file, await readFile(path.join(outDir, file))]),
      );
      const source = renderServiceWorker(await readFile(TEMPLATE, "utf8"), {
        release: releaseId(entries),
        files,
      });
      await writeFile(path.join(outDir, WORKER_FILE), source);
    },
  };
}
