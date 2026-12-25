import test from "node:test";
import assert from "node:assert/strict";
import * as StellarSdk from "@stellar/stellar-sdk";

import { createApp } from "./app.js";
import {
  BALANCE_HISTORY_MAX_PAGES,
  computeBalanceHistory,
  effectDelta,
  feeDelta,
  formatStroopsFixed,
  normalizeAsset,
  normalizeInterval,
  parseAmountToStroops,
  parseRange,
} from "./balanceHistory.js";
import { buildMuxedAddress } from "./muxedAddressSplit.js";

const ADDRESS = StellarSdk.Keypair.random().publicKey();
const POOL_ID = "33f3c53f53e6d1f1f13d7f9d9b58c2cb5c7e0b0a4d1d3c5b2a6f7e8d9c0b1a2f";

function nativeAccount(balance = "109.9999700", extra = {}) {
  return {
    id: ADDRESS,
    sequenceNumber: () => "1",
    subentry_count: 0,
    last_modified_ledger: 50,
    balances: [{ asset_type: "native", balance }],
    ...extra,
  };
}

const SIGNED_EFFECTS = [
  {
    id: "e6",
    paging_token: "50-2",
    type: "account_credited",
    created_at: "2026-01-04T00:00:00Z",
    asset_type: "native",
    amount: "20.0000000",
    account: ADDRESS,
  },
  {
    id: "e5",
    paging_token: "49-1",
    type: "account_debited",
    created_at: "2026-01-02T00:00:00Z",
    asset_type: "native",
    amount: "10.0000000",
    account: ADDRESS,
  },
  {
    id: "e4",
    paging_token: "48-1",
    type: "account_created",
    created_at: "2026-01-01T00:00:00Z",
    starting_balance: "100.0000000",
    account: ADDRESS,
  },
];

const SIGNED_TRANSACTIONS = [
  {
    id: "t2",
    hash: "fee-hash-2",
    paging_token: "49-0",
    ledger: 49,
    created_at: "2026-01-02T00:00:00Z",
    source_account: ADDRESS,
    fee_charged: "100",
  },
  {
    id: "t1",
    hash: "fee-hash-1",
    paging_token: "50-0",
    ledger: 50,
    created_at: "2026-01-03T00:00:00Z",
    source_account: ADDRESS,
    fee_charged: "200",
  },
];

const FROM = "2026-01-01T00:00:00Z";
const TO = "2026-01-04T00:00:00Z";
const FROM_MS = Date.parse(FROM);
const TO_MS = Date.parse(TO);

test("decimal amounts use exact stroops and never floating point", () => {
  assert.equal(parseAmountToStroops("0.1000000"), 1_000_000n);
  assert.equal(parseAmountToStroops("0.0000001"), 1n);
  assert.equal(formatStroopsFixed(1n), "0.0000001");
  assert.equal(formatStroopsFixed(-100n), "-0.0000100");
  assert.equal(formatStroopsFixed(parseAmountToStroops("109.9999700")), "109.9999700");
});

test("native history reconstructs the opening balance and folds transaction fees", () => {
  const result = computeBalanceHistory({
    address: ADDRESS,
    asset: normalizeAsset("native"),
    account: nativeAccount(),
    effects: SIGNED_EFFECTS,
    transactions: SIGNED_TRANSACTIONS,
    fromMs: FROM_MS,
    toMs: TO_MS,
    interval: "day",
    includeEvents: true,
  });

  assert.equal(result.currentBalance, "109.9999700");
  assert.equal(result.gap, null);
  assert.equal(result.truncated, false);
  assert.deepEqual(
    result.points.map((point) => [point.closedAt, point.balance]),
    [
      ["2026-01-01T00:00:00Z", "100.0000000"],
      ["2026-01-02T00:00:00Z", "89.9999900"],
      ["2026-01-03T00:00:00Z", "89.9999700"],
      ["2026-01-04T00:00:00Z", "109.9999700"],
    ]
  );
  assert.equal(result.points.at(-1).balance, result.currentBalance);
  assert.equal(result.earliestTrustworthy.balance, "100.0000000");
  assert.equal(result.events.length, 5);
  const feeEvents = result.events.filter((event) => event.type === "transaction_fee");
  assert.equal(feeEvents.length, 2);
  assert.equal(feeEvents[0].delta, "-0.0000100");
  assert.equal(feeEvents[1].delta, "-0.0000200");
  assert.equal(
    result.events.find((event) => event.type === "account_created").delta,
    "100.0000000"
  );
});

test("credit asset history covers trade, claimable claim, clawback and trustline break", () => {
  const asset = normalizeAsset("USDC:GISSUER");
  const effects = [
    {
      id: "c5",
      paging_token: "60-1",
      type: "clawback",
      created_at: "2026-01-06T00:00:00Z",
      asset_type: "credit_alphanum4",
      asset_code: "USDC",
      asset_issuer: "GISSUER",
      amount: "2.0000000",
    },
    {
      id: "c4",
      paging_token: "58-1",
      type: "claimable_balance_claimed",
      created_at: "2026-01-04T00:00:00Z",
      asset: "USDC:GISSUER",
      amount: "5.0000000",
    },
    {
      id: "c3",
      paging_token: "57-1",
      type: "trade",
      created_at: "2026-01-03T00:00:00Z",
      sold_asset_type: "credit_alphanum4",
      sold_asset_code: "USDC",
      sold_asset_issuer: "GISSUER",
      sold_amount: "8.0000000",
      bought_asset_type: "native",
      bought_amount: "7.5000000",
    },
    {
      id: "c2",
      paging_token: "56-1",
      type: "account_credited",
      created_at: "2026-01-02T00:00:00Z",
      asset_type: "credit_alphanum4",
      asset_code: "USDC",
      asset_issuer: "GISSUER",
      amount: "20.0000000",
    },
    {
      id: "c1",
      paging_token: "55-1",
      type: "trustline_created",
      created_at: "2026-01-01T00:00:00Z",
      asset_type: "credit_alphanum4",
      asset_code: "USDC",
      asset_issuer: "GISSUER",
    },
  ];
  const account = {
    ...nativeAccount("10.0000000"),
    balances: [
      { asset_type: "native", balance: "10.0000000" },
      {
        asset_type: "credit_alphanum4",
        asset_code: "USDC",
        asset_issuer: "GISSUER",
        balance: "15.0000000",
      },
    ],
  };

  const result = computeBalanceHistory({
    address: ADDRESS,
    asset,
    account,
    effects,
    transactions: [],
    fromMs: Date.parse("2026-01-01T00:00:00Z"),
    toMs: Date.parse("2026-01-07T00:00:00Z"),
    interval: "day",
  });

  assert.deepEqual(
    result.points.map((point) => point.balance),
    [
      "0.0000000",
      "20.0000000",
      "12.0000000",
      "17.0000000",
      "17.0000000",
      "15.0000000",
      "15.0000000",
    ]
  );
});

test("trustline removed and re-added shows a break of null, not zero", () => {
  const asset = normalizeAsset("USDC:GISSUER");
  const effects = [
    {
      id: "r5",
      paging_token: "75-1",
      type: "account_credited",
      created_at: "2026-01-05T00:00:00Z",
      asset_type: "credit_alphanum4",
      asset_code: "USDC",
      asset_issuer: "GISSUER",
      amount: "5.0000000",
    },
    {
      id: "r4",
      paging_token: "74-1",
      type: "trustline_created",
      created_at: "2026-01-04T00:00:00Z",
      asset_type: "credit_alphanum4",
      asset_code: "USDC",
      asset_issuer: "GISSUER",
    },
    {
      id: "r3",
      paging_token: "73-1",
      type: "trustline_removed",
      created_at: "2026-01-03T00:00:00Z",
      asset_type: "credit_alphanum4",
      asset_code: "USDC",
      asset_issuer: "GISSUER",
    },
    {
      id: "r2",
      paging_token: "72-1",
      type: "account_debited",
      created_at: "2026-01-02T00:00:00Z",
      asset_type: "credit_alphanum4",
      asset_code: "USDC",
      asset_issuer: "GISSUER",
      amount: "10.0000000",
    },
    {
      id: "r1",
      paging_token: "71-1",
      type: "account_credited",
      created_at: "2026-01-01T00:00:00Z",
      asset_type: "credit_alphanum4",
      asset_code: "USDC",
      asset_issuer: "GISSUER",
      amount: "10.0000000",
    },
  ];
  const account = {
    ...nativeAccount("1.0000000"),
    balances: [
      { asset_type: "native", balance: "1.0000000" },
      {
        asset_type: "credit_alphanum4",
        asset_code: "USDC",
        asset_issuer: "GISSUER",
        balance: "5.0000000",
      },
    ],
  };

  const result = computeBalanceHistory({
    address: ADDRESS,
    asset,
    account,
    effects,
    transactions: [],
    fromMs: Date.parse("2026-01-01T00:00:00Z"),
    toMs: Date.parse("2026-01-06T00:00:00Z"),
    interval: "day",
  });
  const byTime = Object.fromEntries(result.points.map((point) => [point.closedAt, point]));

  assert.equal(byTime["2026-01-01T00:00:00Z"].balance, "10.0000000");
  assert.equal(byTime["2026-01-02T00:00:00Z"].balance, "0.0000000");
  assert.equal(byTime["2026-01-03T00:00:00Z"].balance, null);
  assert.equal(byTime["2026-01-03T00:00:00Z"].break, true);
  assert.equal(byTime["2026-01-04T00:00:00Z"].balance, "0.0000000");
  assert.equal(byTime["2026-01-05T00:00:00Z"].balance, "5.0000000");
});

test("pool share balances use pool ids instead of asset codes", () => {
  const poolAsset = normalizeAsset(`pool:${POOL_ID}`);
  const effects = [
    {
      id: "p2",
      paging_token: "82-1",
      type: "liquidity_pool_withdrew",
      created_at: "2026-01-03T00:00:00Z",
      liquidity_pool: { id: POOL_ID },
      shares_redeemed: "1.0000000",
    },
    {
      id: "p1",
      paging_token: "81-1",
      type: "liquidity_pool_deposited",
      created_at: "2026-01-02T00:00:00Z",
      liquidity_pool: { id: POOL_ID },
      shares_received: "2.0000000",
    },
    {
      id: "p0",
      paging_token: "80-1",
      type: "account_credited",
      created_at: "2026-01-01T00:00:00Z",
      asset_type: "native",
      amount: "10.0000000",
    },
  ];
  const account = {
    ...nativeAccount("1.0000000"),
    balances: [
      { asset_type: "native", balance: "1.0000000" },
      {
        asset_type: "liquidity_pool_shares",
        liquidity_pool_id: POOL_ID,
        balance: "1.0000000",
      },
    ],
  };

  const result = computeBalanceHistory({
    address: ADDRESS,
    asset: poolAsset,
    account,
    effects,
    transactions: [],
    fromMs: Date.parse("2026-01-01T00:00:00Z"),
    toMs: Date.parse("2026-01-04T00:00:00Z"),
    interval: "day",
  });

  assert.deepEqual(
    result.points.map((point) => point.balance),
    ["0.0000000", "2.0000000", "1.0000000", "1.0000000"]
  );
  assert.equal(effectDelta(effects[0], normalizeAsset("native")), 0n);
});

test("muxed accounts on effects and transaction fees resolve to the base account", () => {
  const muxed = buildMuxedAddress(ADDRESS, 42n);
  const asset = normalizeAsset("native");
  const feeTx = {
    hash: "muxed-fee",
    ledger: 20,
    created_at: "2026-01-02T00:00:00Z",
    fee_account: muxed,
    source_account: ADDRESS,
    fee_charged: "150",
  };
  assert.equal(feeDelta(feeTx, ADDRESS, asset), -150n);

  const result = computeBalanceHistory({
    address: ADDRESS,
    asset,
    account: nativeAccount("9.9999850"),
    effects: [
      {
        id: "m2",
        type: "account_credited",
        account: muxed,
        created_at: "2026-01-02T00:00:00Z",
        asset_type: "native",
        amount: "10.0000000",
      },
      {
        id: "m1",
        type: "account_created",
        account: muxed,
        created_at: "2026-01-01T00:00:00Z",
        starting_balance: "100.0000000",
      },
    ],
    transactions: [feeTx],
    fromMs: Date.parse("2026-01-01T00:00:00Z"),
    toMs: Date.parse("2026-01-02T00:00:00Z"),
    interval: "day",
  });

  assert.equal(result.points.at(-1).balance, "9.9999850");
});

test("page cap marks the earliest trustworthy point and shades the gap", () => {
  const result = computeBalanceHistory({
    address: ADDRESS,
    asset: normalizeAsset("native"),
    account: nativeAccount("100.0000000"),
    effects: [
      {
        id: "cap1",
        paging_token: "10-1",
        type: "account_credited",
        created_at: "2026-01-03T00:00:00Z",
        asset_type: "native",
        amount: "10.0000000",
      },
    ],
    transactions: [],
    fromMs: Date.parse("2026-01-01T00:00:00Z"),
    toMs: Date.parse("2026-01-04T00:00:00Z"),
    interval: "day",
    coverage: {
      effectPages: {
        records: [],
        pages: BALANCE_HISTORY_MAX_PAGES,
        reachedStart: false,
        capped: true,
        exhausted: false,
      },
      transactionPages: {
        records: [],
        pages: 0,
        reachedStart: true,
        capped: false,
        exhausted: true,
        unavailable: true,
      },
    },
  });

  assert.equal(result.truncated, true);
  assert.equal(result.capped, true);
  assert.match(result.warning, /capped at 10 pages/);
  assert.ok(result.gap);
  assert.equal(result.gap.reason, "page_cap");
  assert.ok(result.earliestTrustworthy);
  assert.equal(result.points[0].balance, null);
  assert.equal(result.points[0].break, true);
});

test("option parsers validate interval, asset and range", () => {
  assert.equal(normalizeInterval("HOUR"), "hour");
  assert.equal(normalizeInterval("day"), "day");
  assert.throws(() => normalizeInterval("week"), /Invalid interval/);
  assert.equal(normalizeAsset("XLM").key, "native");
  assert.equal(normalizeAsset(`pool:${POOL_ID}`).poolId, POOL_ID);
  assert.throws(() => normalizeAsset("USDC"), /Invalid asset/);
  assert.throws(
    () => parseRange({ from: "2026-01-02T00:00:00Z", to: "2026-01-01T00:00:00Z" }),
    /Invalid date range/
  );
});

function stubHorizon({ account, effectsByPage = [], transactionsByPage = [], effectsError } = {}) {
  const calls = {
    loadAccount: [],
    effectPages: 0,
    transactionPages: 0,
    effectCursors: [],
    transactionCursors: [],
  };

  const pageIndexes = { effects: 0, transactions: 0 };

  function pageBuilder(resource, pages) {
    let cursor = null;
    let size = null;
    return {
      forAccount() {
        return this;
      },
      limit(value) {
        size = value;
        return this;
      },
      order() {
        return this;
      },
      cursor(value) {
        cursor = value;
        return this;
      },
      async call() {
        if (resource === "effects") {
          calls.effectPages += 1;
          calls.effectCursors.push(cursor);
          if (effectsError) throw effectsError;
        } else {
          calls.transactionPages += 1;
          calls.transactionCursors.push(cursor);
        }
        const records = pages[pageIndexes[resource]] ?? [];
        pageIndexes[resource] += 1;
        return { records: Array.isArray(records) ? records : [] };
      },
    };
  }

  return {
    calls,
    server: {
      async loadAccount(address) {
        calls.loadAccount.push(address);
        return account ?? nativeAccount();
      },
      effects() {
        return pageBuilder("effects", effectsByPage);
      },
      transactions() {
        return pageBuilder("transactions", transactionsByPage);
      },
    },
  };
}

async function startApp(app) {
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, () => resolve(listening));
  });
  const { port } = server.address();
  return {
    async get(path) {
      const res = await fetch(`http://127.0.0.1:${port}${path}`);
      const text = await res.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
      return { status: res.status, body };
    },
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function testEnv(overrides = {}) {
  return {
    NETWORK: "TESTNET",
    HORIZON_URL: "https://horizon.test.invalid",
    FRIENDBOT_URL: "https://friendbot.test.invalid",
    EXPLORER_BASE: "https://explorer.test.invalid",
    SOROBAN_RPC_URL: "https://soroban.test.invalid",
    ...overrides,
  };
}

test.beforeEach((t) => {
  t.mock.method(console, "log", () => {});
});

test("GET /api/account/:address/balance-history validates input and returns the series", async (t) => {
  const effectPage = [...SIGNED_EFFECTS];
  // Newest first, as Horizon returns them; add an old record to stop paging.
  const horizon = stubHorizon({
    effectsByPage: [[...effectPage, { id: "old", type: "account_credited", created_at: "2025-01-01T00:00:00Z", asset_type: "native", amount: "1.0000000" }]],
    transactionsByPage: [[...SIGNED_TRANSACTIONS, { hash: "old", created_at: "2025-01-01T00:00:00Z", source_account: ADDRESS, fee_charged: "1" }]],
  });
  const app = createApp({ horizon: horizon.server, env: testEnv() });
  const client = await startApp(app);
  t.after(client.close);

  const badKey = await client.get(`/api/account/not-a-key/balance-history?asset=native`);
  assert.equal(badKey.status, 400);
  assert.equal(badKey.body.error, "Invalid Stellar public key");

  const badAsset = await client.get(`/api/account/${ADDRESS}/balance-history?asset=BROKEN`);
  assert.equal(badAsset.status, 400);
  assert.match(badAsset.body.error, /Invalid asset/);

  const badInterval = await client.get(`/api/account/${ADDRESS}/balance-history?interval=week`);
  assert.equal(badInterval.status, 400);
  assert.match(badInterval.body.error, /Invalid interval/);

  const badRange = await client.get(
    `/api/account/${ADDRESS}/balance-history?from=2026-01-02T00:00:00Z&to=2026-01-01T00:00:00Z`
  );
  assert.equal(badRange.status, 400);
  assert.match(badRange.body.error, /Invalid date range/);

  const url = `/api/account/${ADDRESS}/balance-history?asset=native&from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}&interval=day&events=true`;
  const first = await client.get(url);
  assert.equal(first.status, 200);
  assert.equal(first.body.address, ADDRESS);
  assert.equal(first.body.asset, "native");
  assert.equal(first.body.interval, "day");
  assert.equal(first.body.points.length, 4);
  assert.deepEqual(first.body.series, first.body.points);
  assert.equal(first.body.points.at(-1).balance, "109.9999700");
  assert.ok(Array.isArray(first.body.events));
  assert.ok(first.body.events.some((event) => event.type === "transaction_fee"));
  assert.deepEqual(horizon.calls.loadAccount, [ADDRESS]);
  assert.equal(horizon.calls.effectPages, 1);
  assert.equal(horizon.calls.transactionPages, 1);

  // Second identical request is served from the cache per account/asset/window.
  const second = await client.get(url);
  assert.equal(second.status, 200);
  assert.deepEqual(second.body, first.body);
  assert.deepEqual(horizon.calls.loadAccount, [ADDRESS]);
  assert.equal(horizon.calls.effectPages, 1);
});

test("GET /api/account/:address/balance-history pages backwards and stops at the window start", async (t) => {
  const makeEffect = (id, createdAt) => ({
    id,
    paging_token: `token-${id}`,
    type: "account_credited",
    created_at: createdAt,
    asset_type: "native",
    amount: "1.0000000",
  });
  const page1 = Array.from({ length: 200 }, (_, i) =>
    makeEffect(String(1000 + (199 - i)), "2026-01-03T00:00:00Z")
  );
  const page2 = [
    makeEffect("20", "2026-01-02T00:00:00Z"),
    makeEffect("19", "2025-12-01T00:00:00Z"),
  ];
  const horizon = stubHorizon({
    account: nativeAccount("105.0000000"),
    effectsByPage: [page1, page2],
    transactionsByPage: [[{ hash: "old", created_at: "2025-12-01T00:00:00Z", source_account: ADDRESS, fee_charged: "1" }]],
  });
  const app = createApp({ horizon: horizon.server, env: testEnv() });
  const client = await startApp(app);
  t.after(client.close);

  const url = `/api/account/${ADDRESS}/balance-history?asset=native&from=${encodeURIComponent("2026-01-01T00:00:00Z")}&to=${encodeURIComponent("2026-01-04T00:00:00Z")}&interval=day`;
  const { status, body } = await client.get(url);
  assert.equal(status, 200);
  assert.equal(horizon.calls.effectPages, 2);
  assert.equal(body.pagesWalked, 2);
  assert.equal(body.points.at(-1).balance, "105.0000000");
  // The older-than-window record is not included as a change event.
  assert.equal(body.events, undefined);
});

test("GET /api/account/:address/balance-history reports capped pages and gaps", async (t) => {
  const page = Array.from({ length: 200 }, (_, i) => ({
    id: String(9000 - i),
    paging_token: `token-${i}`,
    type: "account_credited",
    created_at: "2026-01-03T00:00:00Z",
    asset_type: "native",
    amount: "0.0000001",
  }));
  const pages = Array.from({ length: BALANCE_HISTORY_MAX_PAGES + 2 }, () => page);
  const horizon = stubHorizon({
    account: nativeAccount("2000.0000000"),
    effectsByPage: pages,
    transactionsByPage: [[{ hash: "old", created_at: "2025-12-01T00:00:00Z", source_account: ADDRESS, fee_charged: "1" }]],
  });
  const app = createApp({ horizon: horizon.server, env: testEnv() });
  const client = await startApp(app);
  t.after(client.close);

  const url = `/api/account/${ADDRESS}/balance-history?asset=native&from=${encodeURIComponent("2025-12-01T00:00:00Z")}&to=${encodeURIComponent("2026-01-04T00:00:00Z")}&interval=day`;
  const { status, body } = await client.get(url);
  assert.equal(status, 200);
  assert.equal(horizon.calls.effectPages, BALANCE_HISTORY_MAX_PAGES);
  assert.equal(body.truncated, true);
  assert.equal(body.pagesWalked, BALANCE_HISTORY_MAX_PAGES);
  assert.match(body.warning, /capped/);
  assert.ok(body.gap);
  assert.equal(body.gap.reason, "page_cap");
});

test("GET /api/account/:address/balance-history returns 404 and 502 errors", async (t) => {
  const missing = stubHorizon();
  missing.server.loadAccount = async () => {
    throw Object.assign(new Error("Resource Missing"), { response: { status: 404 } });
  };
  const missingApp = createApp({ horizon: missing.server, env: testEnv() });
  const missingClient = await startApp(missingApp);
  t.after(missingClient.close);
  const missingRes = await missingClient.get(
    `/api/account/${ADDRESS}/balance-history?asset=native&from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}`
  );
  assert.equal(missingRes.status, 404);
  assert.match(missingRes.body.error, /Account not found/);

  const failing = stubHorizon({
    effectsError: new Error("Horizon effects failed"),
  });
  const failingApp = createApp({ horizon: failing.server, env: testEnv() });
  const failingClient = await startApp(failingApp);
  t.after(failingClient.close);
  const failingRes = await failingClient.get(
    `/api/account/${ADDRESS}/balance-history?asset=native&from=${encodeURIComponent(FROM)}&to=${encodeURIComponent(TO)}`
  );
  assert.equal(failingRes.status, 502);
  assert.equal(failingRes.body.error, "Could not load balance history");
  assert.match(failingRes.body.detail, /Horizon effects failed/);
});
