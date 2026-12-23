const { DatabaseSync } = await import("node:sqlite").catch(() => ({}));

export function createSponsorLedger(path) {
  if (!DatabaseSync) throw new Error("Sponsorship requires Node.js with node:sqlite support");
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS decisions (request_id TEXT PRIMARY KEY, subject TEXT, inner_hash TEXT, outer_hash TEXT, rule TEXT NOT NULL, state TEXT NOT NULL, state_reason TEXT, fee TEXT NOT NULL, expires_at INTEGER NOT NULL, created_at INTEGER NOT NULL);");
  const insert = db.prepare("INSERT INTO decisions VALUES (?, ?, ?, NULL, ?, ?, NULL, ?, ?, ?)");
  function audit(id, subject, hash, rule, now = Date.now()) {
    insert.run(id, subject, hash, rule, "refused", "0", 0, now);
  }
  function reserve({ id, subject, hash, fee, expiresAt, limits, available = null, now = Date.now() }) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (db.prepare("SELECT 1 FROM decisions WHERE inner_hash=? AND state IN ('reserved','spent')").get(hash)) {
        insert.run(id, subject, hash, "duplicate", "refused", "0", 0, now);
        db.exec("COMMIT");
        return "duplicate";
      }
      const start = now - limits.periodMs;
      const rows = db.prepare("SELECT subject, fee FROM decisions WHERE state IN ('reserved','spent') AND created_at >= ?").all(start);
      const own = rows.filter((row) => row.subject === subject);
      const total = (list) => list.reduce((sum, row) => sum + BigInt(row.fee), 0n);
      let rule = null;
      const outstanding = db.prepare("SELECT fee FROM decisions WHERE state='reserved'").all();
      if (available !== null && total(outstanding) + fee > available) rule = "low_balance";
      else if (own.length >= limits.subjectCount || total(own) + fee > limits.subjectStroops) rule = "subject_quota";
      else if (rows.length >= limits.globalCount || total(rows) + fee > limits.globalStroops) rule = "global_quota";
      if (rule) insert.run(id, subject, hash, rule, "refused", "0", 0, now);
      else insert.run(id, subject, hash, "eligible", "reserved", String(fee), expiresAt, now);
      db.exec("COMMIT");
      return rule;
    } catch (error) { db.exec("ROLLBACK"); throw error; }
  }
  function setState(id, state, rule = null) {
    db.prepare("UPDATE decisions SET state=?, state_reason=? WHERE request_id=?").run(state, rule, id);
  }
  function setOuter(id, hash) {
    db.prepare("UPDATE decisions SET outer_hash=? WHERE request_id=?").run(hash, id);
  }
  function expired(now) {
    return db.prepare("SELECT request_id, outer_hash FROM decisions WHERE state='reserved' AND expires_at <= ?").all(now);
  }
  function pendingTotal() {
    return db.prepare("SELECT fee FROM decisions WHERE state='reserved'").all()
      .reduce((sum, row) => sum + BigInt(row.fee), 0n);
  }
  return { audit, reserve, setState, setOuter, expired, pendingTotal, get: (id) => db.prepare("SELECT * FROM decisions WHERE request_id=?").get(id), close: () => db.close() };
}
