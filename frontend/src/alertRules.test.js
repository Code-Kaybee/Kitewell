import { describe, expect, it, vi } from "vitest";
import { renderToString } from "react-dom/server";
import { createElement } from "react";
import {
  DEFAULT_ALERT_SETTINGS,
  alertLivePoliteness,
  createAlertEngine,
  evaluateEffect,
  evaluateLowBalance,
  groupAlerts,
  loadAlerts,
  markAllRead,
  maybeNotify,
  requestNotificationPermission,
  saveAlerts,
  unreadCount,
} from "./alertRules";
import { NotificationCentre } from "./NotificationCentre.jsx";

const ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
let tokenSeq = 0;
const effect = (type, extra = {}) => ({
  type,
  paging_token: String(++tokenSeq),
  transaction_hash: "txhash",
  created_at: "2026-12-22T00:00:00Z",
  ...extra,
});

describe("alert rules (#775)", () => {
  it("large incoming payment respects the threshold", () => {
    expect(
      evaluateEffect(
        effect("account_credited", { amount: "150.0000000", asset_type: "native" }),
        DEFAULT_ALERT_SETTINGS,
        { account: ACCOUNT }
      )?.ruleId
    ).toBe("large-incoming");
    expect(
      evaluateEffect(
        effect("account_credited", { amount: "5.0000000", asset_type: "native" }),
        DEFAULT_ALERT_SETTINGS,
        { account: ACCOUNT }
      )
    ).toBeNull();
  });

  it("one fixture per remaining rule", () => {
    const cases = [
      ["trustline_deauthorized", "trustline-deauthorised", "critical"],
      ["trustline_flags_updated", "trustline-flags", "warning"],
      ["trade", "offer-filled", "info"],
      ["claimable_balance_claimant_created", "claimable-created", "info"],
      ["signer_created", "signer-change", "critical"],
      ["account_thresholds_updated", "signer-change", "critical"],
      ["data_updated", "data-change", "warning"],
      ["trustline_sponsorship_created", "sponsorship-change", "warning"],
    ];
    for (const [type, ruleId, severity] of cases) {
      const alert = evaluateEffect(effect(type), DEFAULT_ALERT_SETTINGS, {
        account: ACCOUNT,
      });
      expect(alert?.ruleId, type).toBe(ruleId);
      expect(alert?.severity, type).toBe(severity);
      expect(alert?.token).toBeTruthy();
      expect(alert?.tab).toBeTruthy();
    }
  });

  it("claimable created for someone else does not alert", () => {
    expect(
      evaluateEffect(
        effect("claimable_balance_created", { claimant: "GOTHER" }),
        DEFAULT_ALERT_SETTINGS,
        { account: ACCOUNT }
      )
    ).toBeNull();
  });

  it("unknown effect types and disabled rules do not alert", () => {
    expect(
      evaluateEffect(effect("something_new"), DEFAULT_ALERT_SETTINGS, {
        account: ACCOUNT,
      })
    ).toBeNull();
    const settings = structuredClone(DEFAULT_ALERT_SETTINGS);
    settings.enabled["signer-change"] = false;
    expect(evaluateEffect(effect("signer_removed"), settings, {})).toBeNull();
  });

  it("own transactions are tagged, not raised as warnings", () => {
    const alert = evaluateEffect(effect("signer_created"), DEFAULT_ALERT_SETTINGS, {
      account: ACCOUNT,
      ownTxHashes: ["txhash"],
    });
    expect(alert.ownTransaction).toBe(true);
    expect(alert.severity).toBe("info");
  });

  it("de-duplicates by paging token across replays", () => {
    const engine = createAlertEngine();
    const replay = effect("signer_created");
    expect(engine.ingest([replay], { account: ACCOUNT })).toHaveLength(1);
    expect(engine.ingest([replay], { account: ACCOUNT })).toHaveLength(0);
  });

  it("groups dozens of trade effects from one fill", () => {
    const engine = createAlertEngine();
    const trades = Array.from({ length: 30 }, () =>
      effect("trade", {
        sold_amount: "1.0000000",
        sold_asset_type: "native",
        bought_amount: "2.0000000",
        bought_asset_type: "credit_alphanum4",
        bought_asset_code: "USDC",
      })
    );
    const alerts = engine.ingest(trades, { account: ACCOUNT });
    expect(alerts).toHaveLength(1);
    expect(alerts[0].count).toBe(30);
    expect(groupAlerts(alerts)).toHaveLength(1);
  });

  it("low-balance rule uses the configured multiple", () => {
    expect(
      evaluateLowBalance({ nativeBalance: "1.5", minimumBalance: "1.0" })
    ).toMatchObject({ ruleId: "low-balance" });
    expect(
      evaluateLowBalance({ nativeBalance: "3.0", minimumBalance: "1.0" })
    ).toBeNull();
  });

  it("persistence is bounded and read state works", () => {
    const store = new Map();
    const storage = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, v),
    };
    const many = Array.from({ length: 250 }, (_, i) => ({
      id: String(i),
      read: false,
    }));
    const saved = saveAlerts("TESTNET", ACCOUNT, many, storage);
    expect(saved).toHaveLength(200);
    expect(loadAlerts("TESTNET", ACCOUNT, storage)).toHaveLength(200);
    expect(unreadCount(saved)).toBe(200);
    expect(unreadCount(markAllRead(saved))).toBe(0);
    expect(loadAlerts("TESTNET", "GOTHER", storage)).toEqual([]);
  });

  it("browser notifications: hidden-page only, privacy by default", () => {
    const calls = [];
    class FakeNotification {
      static permission = "granted";
      constructor(title, options) {
        calls.push([title, options]);
      }
    }
    const alert = { description: `Paid 500 XLM to ${ACCOUNT}` };
    const settings = { browserNotifications: true, notificationDetails: false };
    expect(
      maybeNotify(alert, settings, {
        Notification: FakeNotification,
        document: { hidden: false },
      })
    ).toBe(false);
    expect(
      maybeNotify(alert, settings, {
        Notification: FakeNotification,
        document: { hidden: true },
      })
    ).toBe(true);
    expect(calls[0][1].body).not.toContain(ACCOUNT);
    expect(calls[0][1].body).not.toContain("500");
    expect(
      maybeNotify(alert, { browserNotifications: false }, {
        Notification: FakeNotification,
        document: { hidden: true },
      })
    ).toBe(false);
  });

  it("permission request handles unsupported/denied", async () => {
    await expect(requestNotificationPermission({ Notification: undefined })).resolves.toBe(
      "unsupported"
    );
    await expect(
      requestNotificationPermission({
        Notification: { requestPermission: vi.fn().mockResolvedValue("denied") },
      })
    ).resolves.toBe("denied");
  });

  it("security alerts announce assertively, others politely", () => {
    expect(alertLivePoliteness({ severity: "critical" })).toBe("assertive");
    expect(alertLivePoliteness({ severity: "info" })).toBe("polite");
  });
});

describe("NotificationCentre component (#775)", () => {
  it("renders the badge opener and live regions", () => {
    const html = renderToString(
      createElement(NotificationCentre, {
        publicKey: ACCOUNT,
        networkId: "TESTNET",
        ownTxHashes: [],
      })
    );
    expect(html).toContain("Alerts");
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain('aria-live="assertive"');
  });
});
