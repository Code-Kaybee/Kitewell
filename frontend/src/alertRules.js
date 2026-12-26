import { labelEffect } from "./accountEffects";

/**
 * Account-alert rules engine (#775).
 *
 * Consumes Horizon effect records — from a stream when one is running,
 * or loaded on demand (the seam where #770's shared stream manager will
 * plug in) — and emits de-duplicated, grouped alerts.
 */

export const ALERT_RULES = [
  { id: "large-incoming", label: "Large incoming payment", severity: "info" },
  { id: "trustline-deauthorised", label: "Trustline deauthorised", severity: "critical" },
  { id: "trustline-flags", label: "Trustline flags changed", severity: "warning" },
  { id: "offer-filled", label: "Offer filled", severity: "info" },
  { id: "claimable-created", label: "Claimable balance created for you", severity: "info" },
  { id: "signer-change", label: "Signer or threshold change", severity: "critical" },
  { id: "data-change", label: "Data entry change", severity: "warning" },
  { id: "sponsorship-change", label: "Sponsorship change", severity: "warning" },
  { id: "low-balance", label: "Balance near minimum", severity: "warning" },
];

export const DEFAULT_ALERT_SETTINGS = {
  enabled: Object.fromEntries(ALERT_RULES.map((rule) => [rule.id, true])),
  /** Incoming-payment threshold, in asset units (string decimal). */
  largeIncomingThreshold: "100",
  /** Alert when native balance < multiple × minimum balance. */
  lowBalanceMultiple: "2",
  browserNotifications: false,
  /** Include amounts/addresses in browser notifications (opt-in). */
  notificationDetails: false,
};

const MAX_ALERT_HISTORY = 200;

function ruleForEffect(effect, settings, context) {
  const type = effect.type || "";
  const enabled = (id) => settings.enabled?.[id] !== false;

  if (type === "account_credited" && enabled("large-incoming")) {
    const amount = Number(effect.amount);
    const threshold = Number(settings.largeIncomingThreshold);
    if (Number.isFinite(amount) && Number.isFinite(threshold) && amount >= threshold) {
      return "large-incoming";
    }
    return null;
  }
  if (
    (type === "trustline_deauthorized" ||
      type === "trustline_deauthorised" ||
      (type === "trustline_updated" && effect.authorized === false)) &&
    enabled("trustline-deauthorised")
  ) {
    return "trustline-deauthorised";
  }
  if (
    (type === "trustline_flags_updated" ||
      type === "trustline_authorized" ||
      type === "account_flags_updated") &&
    enabled("trustline-flags")
  ) {
    return "trustline-flags";
  }
  if (type === "trade" && enabled("offer-filled")) return "offer-filled";
  if (
    (type === "claimable_balance_claimant_created" ||
      type === "claimable_balance_created") &&
    enabled("claimable-created")
  ) {
    // Only when this account is a claimant (or Horizon gives no claimant
    // field on the claimant-created effect, which is account-scoped).
    if (!effect.claimant || effect.claimant === context.account) {
      return "claimable-created";
    }
    return null;
  }
  if (
    (type.startsWith("signer_") || type === "account_thresholds_updated") &&
    enabled("signer-change")
  ) {
    return "signer-change";
  }
  if (type.startsWith("data_") && enabled("data-change")) return "data-change";
  if (type.includes("_sponsorship_") && enabled("sponsorship-change")) {
    return "sponsorship-change";
  }
  return null;
}

function tabForRule(ruleId) {
  switch (ruleId) {
    case "offer-filled":
      return "Offers";
    case "claimable-created":
      return "Assets";
    case "large-incoming":
    case "low-balance":
      return "Wallet";
    default:
      return "Assets";
  }
}

function describe(effect, ruleId) {
  try {
    const { label } = labelEffect(effect);
    if (label) return label;
  } catch {
    /* fall through to rule label */
  }
  const rule = ALERT_RULES.find((r) => r.id === ruleId);
  return rule ? rule.label : `Account effect: ${effect.type || "unknown"}`;
}

/**
 * Evaluate one effect. Returns an alert or null.
 * context: { account, ownTxHashes:Set|array }
 */
export function evaluateEffect(effect, settings = DEFAULT_ALERT_SETTINGS, context = {}) {
  if (!effect || typeof effect !== "object") return null;
  const ruleId = ruleForEffect(effect, settings, context);
  if (!ruleId) return null;
  const rule = ALERT_RULES.find((r) => r.id === ruleId);
  const token = String(effect.paging_token ?? effect.id ?? "");
  const txHash = effect.transaction_hash || null;
  const ownTxHashes = context.ownTxHashes
    ? new Set(context.ownTxHashes)
    : new Set();
  const ownTransaction = Boolean(txHash && ownTxHashes.has(txHash));
  return {
    id: `${ruleId}:${token || txHash || effect.created_at || ""}`,
    ruleId,
    severity: ownTransaction ? "info" : rule.severity,
    description: describe(effect, ruleId),
    token,
    txHash,
    tab: tabForRule(ruleId),
    ownTransaction,
    createdAt: effect.created_at || null,
    read: false,
    count: 1,
  };
}

/** Low-balance rule, evaluated from balances rather than an effect. */
export function evaluateLowBalance(
  { nativeBalance, minimumBalance },
  settings = DEFAULT_ALERT_SETTINGS
) {
  if (settings.enabled?.["low-balance"] === false) return null;
  const balance = Number(nativeBalance);
  const minimum = Number(minimumBalance);
  const multiple = Number(settings.lowBalanceMultiple);
  if (![balance, minimum, multiple].every(Number.isFinite) || minimum <= 0) {
    return null;
  }
  if (balance >= minimum * multiple) return null;
  return {
    id: `low-balance:${balance}:${minimum}`,
    ruleId: "low-balance",
    severity: "warning",
    description: `Native balance ${nativeBalance} XLM is below ${settings.lowBalanceMultiple}× the minimum balance (${minimumBalance} XLM).`,
    token: "",
    txHash: null,
    tab: "Wallet",
    ownTransaction: false,
    createdAt: null,
    read: false,
    count: 1,
  };
}

/** Group same-rule alerts from one transaction (e.g. dozens of trades). */
export function groupAlerts(alerts) {
  const groups = new Map();
  const order = [];
  for (const alert of alerts) {
    const key = alert.txHash ? `${alert.ruleId}:${alert.txHash}` : alert.id;
    if (groups.has(key)) {
      const group = groups.get(key);
      group.count += alert.count || 1;
      group.tokens = [...(group.tokens || [group.token]), alert.token];
    } else {
      const copy = { ...alert };
      groups.set(key, copy);
      order.push(copy);
    }
  }
  return order.map((alert) =>
    alert.count > 1
      ? { ...alert, description: `${alert.description} (×${alert.count})` }
      : alert
  );
}

/**
 * Stateful engine: de-duplicates by paging token across ingests, so a
 * stream replay after resume never re-raises a seen alert.
 */
export function createAlertEngine(settings = DEFAULT_ALERT_SETTINGS, seenTokens = []) {
  const seen = new Set(seenTokens.map(String));
  let currentSettings = settings;
  return {
    setSettings(next) {
      currentSettings = next;
    },
    seenTokens: () => [...seen],
    ingest(effects, context = {}) {
      const fresh = [];
      for (const effect of effects || []) {
        const token = String(effect?.paging_token ?? effect?.id ?? "");
        if (token && seen.has(token)) continue;
        if (token) {
          seen.add(token);
          // Paging tokens only grow, so the oldest ones can be dropped.
          if (seen.size > 1000) seen.delete(seen.values().next().value);
        }
        const alert = evaluateEffect(effect, currentSettings, context);
        if (alert) fresh.push(alert);
      }
      return groupAlerts(fresh);
    },
  };
}

// --- Persistence, per (network, account), bounded --------------------------

export function alertStorageKey(networkId, account) {
  return `kitewell.alerts.${networkId}.${account}`;
}
export function alertSettingsKey(networkId, account) {
  return `kitewell.alertSettings.${networkId}.${account}`;
}

function defaultStorage() {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function loadAlerts(networkId, account, storage = defaultStorage()) {
  if (!storage || !networkId || !account) return [];
  try {
    const parsed = JSON.parse(
      storage.getItem(alertStorageKey(networkId, account)) || "[]"
    );
    return Array.isArray(parsed) ? parsed.slice(-MAX_ALERT_HISTORY) : [];
  } catch {
    return [];
  }
}

export function saveAlerts(networkId, account, alerts, storage = defaultStorage()) {
  const bounded = (alerts || []).slice(-MAX_ALERT_HISTORY);
  if (storage && networkId && account) {
    try {
      storage.setItem(alertStorageKey(networkId, account), JSON.stringify(bounded));
    } catch {
      /* bounded history is best-effort */
    }
  }
  return bounded;
}

export function loadAlertSettings(networkId, account, storage = defaultStorage()) {
  if (!storage || !networkId || !account) return structuredClone(DEFAULT_ALERT_SETTINGS);
  try {
    const parsed = JSON.parse(
      storage.getItem(alertSettingsKey(networkId, account)) || "null"
    );
    if (!parsed) return structuredClone(DEFAULT_ALERT_SETTINGS);
    return {
      ...structuredClone(DEFAULT_ALERT_SETTINGS),
      ...parsed,
      enabled: { ...DEFAULT_ALERT_SETTINGS.enabled, ...(parsed.enabled || {}) },
    };
  } catch {
    return structuredClone(DEFAULT_ALERT_SETTINGS);
  }
}

export function saveAlertSettings(networkId, account, settings, storage = defaultStorage()) {
  if (storage && networkId && account) {
    try {
      storage.setItem(alertSettingsKey(networkId, account), JSON.stringify(settings));
    } catch {
      /* best-effort */
    }
  }
  return settings;
}

export function unreadCount(alerts) {
  return (alerts || []).filter((alert) => !alert.read).length;
}

export function markAllRead(alerts) {
  return (alerts || []).map((alert) => ({ ...alert, read: true }));
}

// --- Browser notifications ---------------------------------------------------

/**
 * Send a browser notification for an alert. Only while the page is
 * hidden, only when the user enabled it, and without full addresses or
 * amounts unless details were explicitly enabled. Returns true when a
 * notification was shown. Permission is requested separately, only from
 * an explicit user action (see requestNotificationPermission).
 */
export function maybeNotify(alert, settings, env = {}) {
  const NotificationCtor = env.Notification ?? globalThis.Notification;
  const doc = env.document ?? globalThis.document;
  if (!settings?.browserNotifications) return false;
  if (!NotificationCtor || NotificationCtor.permission !== "granted") return false;
  if (doc && !doc.hidden) return false;
  const body = settings.notificationDetails
    ? alert.description
    : "An account alert needs your attention in Kitewell.";
  try {
    new NotificationCtor("Kitewell account alert", { body });
    return true;
  } catch {
    return false;
  }
}

export async function requestNotificationPermission(env = {}) {
  const NotificationCtor = env.Notification ?? globalThis.Notification;
  if (!NotificationCtor || typeof NotificationCtor.requestPermission !== "function") {
    return "unsupported";
  }
  try {
    return await NotificationCtor.requestPermission();
  } catch {
    return "denied";
  }
}

/** Live-region politeness: security-relevant alerts are assertive. */
export function alertLivePoliteness(alert) {
  return alert?.severity === "critical" ? "assertive" : "polite";
}
