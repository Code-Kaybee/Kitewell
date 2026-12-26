import { describe, expect, it, vi } from "vitest";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  batchResultCsv,
  batchTotals,
  chooseBatchRun,
  clearBatchState,
  decideRowAction,
  flagDuplicates,
  loadBatchState,
  maxResignsFor,
  memoProblem,
  parsePayoutCsv,
  planChunks,
  runBatch,
  saveBatchState,
  validatePayoutRows,
} from "./batchPayout";

const DEST = StellarSdk.Keypair.random().publicKey();
const DEST2 = StellarSdk.Keypair.random().publicKey();
const ISSUER = StellarSdk.Keypair.random().publicKey();

describe("CSV parsing (#778)", () => {
  it("handles BOM, CRLF, quoted fields, header case, blank lines", () => {
    const text =
      "\uFEFFDestination,AMOUNT,Asset,Memo\r\n" +
      `${DEST},10,XLM,"thanks, friend"\r\n` +
      "\r\n" +
      `${DEST2},2.5,USDC,"say ""hi"""\n`;
    const { rows, errors } = parsePayoutCsv(text);
    expect(errors).toEqual([]);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ destination: DEST, amount: "10", memo: "thanks, friend" });
    expect(rows[1].memo).toBe('say "hi"');
  });

  it("reports errors by row and column without discarding valid rows", () => {
    const { rows, errors } = parsePayoutCsv(
      `destination,amount\n${DEST},10\n,5\n${DEST2},1.12345678\n`
    );
    expect(rows).toHaveLength(3);
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ row: 3, column: "destination" }),
        expect.objectContaining({ row: 4, column: "amount" }),
      ])
    );
  });

  it("flags duplicates before signing", () => {
    const { rows } = parsePayoutCsv(
      `destination,amount\n${DEST},10\n${DEST},10\n${DEST},11\n`
    );
    const flagged = flagDuplicates(rows);
    expect(flagged[1].duplicateOf).toBe(2);
    expect(flagged[2].duplicateOf).toBeNull();
  });
});

describe("validation and policy decisions (#778)", () => {
  const senderAssets = [
    { isNative: true, code: "XLM", issuer: null },
    { isNative: false, code: "USDC", issuer: ISSUER },
  ];
  // Shaped like the SDK's AccountResponse: `data` is a function and the
  // base64 data entries are in `data_attr`.
  const accountWith = (balances, extra = {}) => async () => ({
    balances,
    data: async () => ({ value: "" }),
    data_attr: {},
    ...extra,
  });
  const notFound = async () => {
    const error = new Error("not found");
    error.response = { status: 404 };
    throw error;
  };

  it("policy matrix: missing account, no trustline, unauthorised, limit", () => {
    const native = { isNative: true, code: "XLM" };
    const credit = { isNative: false, code: "USDC", issuer: ISSUER };
    expect(decideRowAction({}, native, { exists: false }, "create-account").action).toBe("create-account");
    expect(decideRowAction({}, credit, { exists: false }, "create-account").action).toBe("skip");
    expect(decideRowAction({}, credit, { exists: false }, "claimable").action).toBe("claimable");
    expect(decideRowAction({}, credit, { exists: true, trustline: "no_trustline" }, "claimable").action).toBe("claimable");
    expect(decideRowAction({}, credit, { exists: true, trustline: "unauthorised" }, "skip").action).toBe("skip");
    expect(decideRowAction({}, credit, { exists: true, trustline: "limit" }, "skip").action).toBe("skip");
    expect(decideRowAction({}, credit, { exists: true, trustline: "ok" }, "skip").action).toBe("payment");
    // Per-row policy overrides the default.
    expect(
      decideRowAction({ policy: "claimable" }, credit, { exists: true, trustline: "no_trustline" }, "skip").action
    ).toBe("claimable");
  });

  it("pre-checks existence/trustline/limit and memo-required", async () => {
    const rows = [
      { rowNumber: 2, destination: DEST, amount: "10", asset: "USDC", memo: "", policy: null, status: "pending" },
      { rowNumber: 3, destination: DEST2, amount: "10", asset: "XLM", memo: "", policy: null, status: "pending" },
    ];
    const validated = await validatePayoutRows(rows, {
      senderAssets,
      loadAccount: accountWith([
        {
          asset_code: "USDC",
          asset_issuer: ISSUER,
          balance: "95.0000000",
          limit: "100.0000000",
          is_authorized: true,
        },
      ]),
      defaultPolicy: "skip",
    });
    expect(validated[0].check.trustline).toBe("limit");
    expect(validated[0].action).toBe("skip");
    expect(validated[1].action).toBe("payment");

    const missing = await validatePayoutRows([rows[1]], {
      senderAssets,
      loadAccount: notFound,
      defaultPolicy: "create-account",
    });
    expect(missing[0].action).toBe("create-account");

    const memoRequired = await validatePayoutRows([rows[1]], {
      senderAssets,
      loadAccount: accountWith([], { data_attr: { "config.memo_required": "MQ==" } }),
    });
    expect(memoRequired[0].problems.join(" ")).toContain("requires a memo");
    expect(memoRequired[0].action).toBe("skip");

    // Any other value ("MA==" is "0") does not require a memo.
    const notRequired = await validatePayoutRows([rows[1]], {
      senderAssets,
      loadAccount: accountWith([], { data_attr: { "config.memo_required": "MA==" } }),
    });
    expect(notRequired[0].problems).toEqual([]);
    expect(notRequired[0].action).toBe("payment");
  });

  it("resolves federation once per unique address, bounded concurrency", async () => {
    const resolveFederation = vi.fn(async () => DEST);
    const loadAccount = vi.fn(async () => ({ balances: [], data: {} }));
    const rows = Array.from({ length: 6 }, (_, i) => ({
      rowNumber: i + 2,
      destination: "alice*example.com",
      amount: "1",
      asset: "XLM",
      memo: "",
      policy: null,
      status: "pending",
    }));
    const validated = await validatePayoutRows(rows, {
      senderAssets,
      resolveFederation,
      loadAccount,
      concurrency: 2,
    });
    expect(resolveFederation).toHaveBeenCalledTimes(1);
    expect(loadAccount).toHaveBeenCalledTimes(1);
    expect(validated.every((row) => row.destination === DEST)).toBe(true);
  });

  it("rejects assets the sender does not hold", async () => {
    const [row] = await validatePayoutRows(
      [{ rowNumber: 2, destination: DEST, amount: "1", asset: "EUR", memo: "", policy: null, status: "pending" }],
      { senderAssets, loadAccount: accountWith([]) }
    );
    expect(row.action).toBe("skip");
    expect(row.problems.join(" ")).toContain("Unknown asset");
  });
});

describe("chunk packing and totals (#778)", () => {
  const row = (n, extra = {}) => ({
    rowNumber: n,
    destination: DEST,
    amount: "1.5",
    asset: "XLM",
    memo: "",
    action: "payment",
    assetSpec: { isNative: true, code: "XLM" },
    status: "pending",
    ...extra,
  });

  it("packs at the operation limit with sequence numbers", () => {
    const rows = Array.from({ length: 250 }, (_, i) => row(i + 2));
    const chunks = planChunks(rows, { startingSequence: "41" });
    expect(chunks.map((c) => c.rows.length)).toEqual([100, 100, 50]);
    expect(chunks.map((c) => c.sequence)).toEqual(["42", "43", "44"]);
    expect(maxResignsFor(chunks)).toBe(250);
  });

  it("breaks chunks when the memo changes", () => {
    const chunks = planChunks([
      row(2, { memo: "a" }),
      row(3, { memo: "a" }),
      row(4, { memo: "b" }),
    ]);
    expect(chunks.map((c) => c.rows.length)).toEqual([2, 1]);
    expect(chunks[1].memo).toBe("b");
  });

  it("totals include fees and claimable reserve impact", () => {
    const totals = batchTotals(
      [row(2), row(3, { action: "claimable" }), row(4, { action: "skip" })],
      { feePerOpStroops: 100, baseReserveStroops: 5000000 }
    );
    expect(totals.operationCount).toBe(2);
    expect(totals.perAsset).toEqual([{ asset: "XLM", amount: "3.0000000" }]);
    expect(totals.feeStroops).toBe(200n);
    expect(totals.reserveStroops).toBe(10000000n);
    expect(totals.skipped).toBe(1);
  });
});

describe("runner: isolation and safe resume (#778)", () => {
  const makeState = (count) => {
    const rows = Array.from({ length: count }, (_, i) => ({
      rowNumber: i + 2,
      destination: DEST,
      amount: "1",
      asset: "XLM",
      memo: "",
      action: "payment",
      status: "pending",
    }));
    return {
      rows,
      chunks: planChunks(rows).map((chunk) => ({
        ...chunk,
        rows: chunk.rows.map(
          (r) => rows.find((row) => row.rowNumber === r.rowNumber)
        ),
      })),
      maxResigns: count,
      resigns: 0,
      complete: false,
    };
  };

  it("isolates the failing row and retries the remainder", async () => {
    const state = makeState(3);
    let calls = 0;
    const final = await runBatch(state, {
      submitChunk: async () => {
        calls += 1;
        if (calls === 1) {
          const error = new Error("failed");
          error.failedIndex = 1;
          error.code = "op_no_trust";
          throw error;
        }
        return { hash: "hash1" };
      },
      checkTx: async () => "unknown",
    });
    expect(final.rows.map((r) => r.status)).toEqual(["applied", "failed", "applied"]);
    expect(final.rows[1].failureCode).toBe("op_no_trust");
    expect(final.complete).toBe(true);
    expect(calls).toBe(2);
  });

  it("unknown outcome stops; resume only retries when known not applied", async () => {
    const state = makeState(2);
    let submissions = 0;
    const unknown = await runBatch(state, {
      submitChunk: async () => {
        submissions += 1;
        const error = new Error("unknown");
        error.unknownOutcome = true;
        error.hash = "maybehash";
        throw error;
      },
      checkTx: async () => "unknown",
    });
    expect(unknown.complete).toBe(false);
    expect(unknown.rows.every((r) => r.status === "submitted")).toBe(true);

    // Still unknown: no resubmission.
    const stillUnknown = await runBatch(structuredClone(unknown), {
      submitChunk: async () => {
        submissions += 1;
        return { hash: "x" };
      },
      checkTx: async () => "unknown",
    });
    expect(submissions).toBe(1);
    expect(stillUnknown.complete).toBe(false);

    // Known applied: marked applied without resubmitting.
    const applied = await runBatch(structuredClone(unknown), {
      submitChunk: async () => {
        submissions += 1;
        return { hash: "x" };
      },
      checkTx: async () => "applied",
    });
    expect(submissions).toBe(1);
    expect(applied.rows.every((r) => r.status === "applied")).toBe(true);

    // Known not applied: safe to retry exactly once.
    const retried = await runBatch(structuredClone(unknown), {
      submitChunk: async () => {
        submissions += 1;
        return { hash: "finalhash" };
      },
      checkTx: async () => "not-applied",
    });
    expect(submissions).toBe(2);
    expect(retried.rows.every((r) => r.status === "applied" && r.txHash === "finalhash")).toBe(true);
  });

  it("persists and reloads run state; result CSV has status + hash", () => {
    const store = new Map();
    const storage = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, v),
    };
    const state = makeState(1);
    state.rows[0].status = "applied";
    state.rows[0].txHash = "abc123";
    saveBatchState("TESTNET", DEST, state, storage);
    expect(loadBatchState("TESTNET", DEST, storage).rows[0].txHash).toBe("abc123");
    const csv = batchResultCsv(state.rows);
    expect(csv).toContain("transaction_hash");
    expect(csv).toContain("abc123");
    expect(csv).toContain("applied");
  });

  it("resumes a stored unfinished run instead of a rebuilt one, so paid rows are not sent again", async () => {
    // Two chunks of one row each (the memo differs); the first is paid, then the run stops.
    const stored = makeState(2);
    stored.rows[1].memo = "second";
    stored.chunks = planChunks(stored.rows).map((chunk) => ({
      ...chunk,
      rows: chunk.rows.map((r) => stored.rows.find((row) => row.rowNumber === r.rowNumber)),
    }));
    stored.chunks[0].status = "applied";
    stored.chunks[0].txHash = "paid1";
    Object.assign(stored.rows[0], { status: "applied", txHash: "paid1" });
    const reloaded = JSON.parse(JSON.stringify(stored));

    // What the panel would rebuild from the parsed CSV: every row pending again.
    const fresh = makeState(2);
    const choice = chooseBatchRun(reloaded, fresh);
    expect(choice).toMatchObject({ resumed: true, blocked: false });
    expect(choice.state.rows[0]).toMatchObject({ status: "applied", txHash: "paid1" });

    const submitted = [];
    const final = await runBatch(choice.state, {
      submitChunk: async (rows) => {
        submitted.push(...rows.map((row) => row.rowNumber));
        return { hash: "paid2" };
      },
      checkTx: async () => "unknown",
    });
    expect(submitted).toEqual([3]);
    expect(final.rows.map((r) => r.txHash)).toEqual(["paid1", "paid2"]);
    expect(final.complete).toBe(true);

    // A finished stored run blocks another run until it is discarded.
    expect(chooseBatchRun(final, fresh)).toEqual({ state: null, resumed: false, blocked: true });
    expect(chooseBatchRun(null, fresh)).toEqual({ state: fresh, resumed: false, blocked: false });
  });

  it("clears a stored run", () => {
    const store = new Map();
    const storage = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, v),
      removeItem: (k) => store.delete(k),
    };
    saveBatchState("TESTNET", DEST, makeState(1), storage);
    clearBatchState("TESTNET", DEST, storage);
    expect(loadBatchState("TESTNET", DEST, storage)).toBeNull();
  });
});

describe("batch memos", () => {
  it("rejects a text memo over 28 bytes instead of shortening it", () => {
    const { errors } = parsePayoutCsv(
      `destination,amount,memo\n${DEST},1,${"é".repeat(15)}`
    );
    expect(errors).toEqual([
      expect.objectContaining({ row: 2, column: "memo" }),
    ]);
  });

  it("validates id and hash memos by type", () => {
    expect(memoProblem("12345", "id")).toBe("");
    expect(memoProblem("12a", "id")).toMatch(/64-bit/);
    expect(memoProblem("ab".repeat(32), "hash")).toBe("");
    expect(memoProblem("abc", "hash")).toMatch(/64 hexadecimal/);
  });

  it("keeps the memo type and splits chunks when only the type differs", () => {
    const { rows } = parsePayoutCsv(
      `destination,amount,memo,memo_type\n${DEST},1,12,id\n${DEST2},1,12,text`
    );
    const chunks = planChunks(rows.map((row) => ({ ...row, action: "payment" })));
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toMatchObject({ memo: "12", memoType: "id" });
    expect(chunks[1]).toMatchObject({ memo: "12", memoType: "text" });
  });

  it("passes the stored time bound to the applied check", async () => {
    const checkTx = vi.fn(async () => "unknown");
    const state = {
      rows: [{ rowNumber: 2, status: "submitted", txHash: "abc" }],
      chunks: [
        { index: 0, rows: [{ rowNumber: 2 }], status: "submitted-unknown", txHash: "abc", maxTime: 1900000000 },
      ],
    };
    await runBatch(state, { submitChunk: vi.fn(), checkTx });
    expect(checkTx).toHaveBeenCalledWith("abc", { maxTime: 1900000000 });
  });
});
