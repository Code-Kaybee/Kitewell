/**
 * Startup helpers kept separate from `main.jsx` so the fallback paths can be
 * tested without booting the whole app.
 */

/**
 * Open the browser store without letting a failure stop the app.
 *
 * `persistentStore.open()` already degrades to its in-memory cache, but a
 * rejection (for example a test double or a future store) must not leave the
 * page blank. Returns true when this tab is using fallback storage.
 *
 * @param {{ open: Function, isFallback?: Function }} [store]
 * @returns {Promise<boolean>}
 */
export async function openPersistentStore(store) {
  const target = store ?? (await import("./persistentStore")).persistentStore;
  try {
    await target.open();
  } catch {
    return true;
  }
  try {
    return Boolean(target.isFallback?.());
  } catch {
    return true;
  }
}

/** Run a best-effort startup step (such as enabling the dev wallet). */
export async function bestEffort(step) {
  try {
    await step();
    return true;
  } catch {
    return false;
  }
}
