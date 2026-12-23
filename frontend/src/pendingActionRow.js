/**
 * Button and countdown state for one queued privileged action.
 *
 * Execute is valid from `earliestLedger` through `expiryLedger` inclusive.
 * Cancel can succeed for as long as the action is still pending and unexpired.
 */
export function pendingActionRowState(action, currentLedger) {
  const earliest = Number(action?.earliestLedger ?? action?.earliest_ledger ?? 0);
  const expiry = Number(action?.expiryLedger ?? action?.expiry_ledger ?? 0);
  const now = Number(currentLedger);
  const ledgerKnown = Number.isFinite(now);
  const ledgersLeft = ledgerKnown ? Math.max(0, earliest - now) : earliest;
  const expired = ledgerKnown && now > expiry;
  const canExecute = ledgerKnown && now >= earliest && now <= expiry;
  const canCancel = !expired;

  return { ledgersLeft, canExecute, canCancel, expired };
}

/** Human-readable label for a queued `PrivilegedAction` value. */
export function describePendingAction(action) {
  const raw = action?.action ?? action;
  if (!raw) return "Unknown action";

  if (typeof raw === "string") return raw;

  if (Array.isArray(raw)) {
    const [kind, first, second] = raw;
    if (kind === "GrantRole") {
      return `Grant ${roleName(second)} to ${first}`;
    }
    if (kind === "RevokeRole") {
      return `Revoke ${roleName(second)} from ${first}`;
    }
    if (kind === "ProposeAdmin") {
      return `Propose admin ${first}`;
    }
    if (kind === "Unpause") return "Unpause registration";
    if (kind === "SetMinDelay") return `Set minimum delay to ${first} ledgers`;
    return String(kind ?? "Unknown action");
  }

  if (typeof raw === "object") {
    if (raw.GrantRole) {
      const [address, role] = raw.GrantRole;
      return `Grant ${roleName(role)} to ${address}`;
    }
    if (raw.RevokeRole) {
      const [address, role] = raw.RevokeRole;
      return `Revoke ${roleName(role)} from ${address}`;
    }
    if (raw.ProposeAdmin) return `Propose admin ${raw.ProposeAdmin}`;
    if ("Unpause" in raw) return "Unpause registration";
    if (raw.SetMinDelay != null) {
      return `Set minimum delay to ${raw.SetMinDelay} ledgers`;
    }
  }

  return "Unknown action";
}

function roleName(role) {
  if (Array.isArray(role)) return String(role[0] ?? role);
  return String(role ?? "role");
}

/** Normalise a contract `PendingAction` into the Lab row shape. */
export function normalizePendingAction(entry) {
  if (!entry) return null;
  const id = entry.id ?? entry[0];
  return {
    id: typeof id === "bigint" ? Number(id) : Number(id),
    action: entry.action ?? entry[1],
    proposer: entry.proposer ?? entry[2] ?? null,
    earliestLedger: Number(entry.earliest_ledger ?? entry.earliestLedger ?? entry[3] ?? 0),
    expiryLedger: Number(entry.expiry_ledger ?? entry.expiryLedger ?? entry[4] ?? 0),
  };
}
