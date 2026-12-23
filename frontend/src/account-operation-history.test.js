import { describe, expect, it, vi } from "vitest";
import {
  accountOperationsToCsv,
  accountOperationsToJsonl,
  streamAccountOperationHistory,
} from "./accountOperationHistory";

function operation(id, createdAt, type = "payment", transaction = {}) {
  return {
    id,
    paging_token: id,
    type,
    created_at: createdAt,
    transaction_hash: `hash-${id}`,
    transaction,
  };
}

function serverWithPages(pages) {
  const calls = [];
  const server = {
    operations: () => {
      const request = {
        cursorValue: null,
        forAccount: vi.fn(() => request),
        limit: vi.fn(() => request),
        order: vi.fn(() => request),
        join: vi.fn(() => request),
        cursor: vi.fn((value) => {
          request.cursorValue = value;
          return request;
        }),
        call: vi.fn(async () => {
          calls.push(request.cursorValue);
          const page = pages[request.cursorValue ?? "start"];
          return { records: page ?? [] };
        }),
      };
      return request;
    },
  };
  return { server, calls };
}

const commonOptions = {
  accountId: "GACCOUNT",
  from: "2026-03-02",
  to: "2026-03-03",
};

describe("streamAccountOperationHistory", () => {
  it("pages Horizon, filters inclusively by date and type, and keeps fee/memo details", async () => {
    const feeTx = {
      fee_charged: "123",
      operation_count: 2,
      source_account: "GSOURCE",
      memo_type: "text",
      memo: "rent",
    };
    const { server, calls } = serverWithPages({
      start: [
        operation("1", "2026-03-01T23:59:59Z"),
        operation("2", "2026-03-02T00:00:00Z", "payment", feeTx),
      ],
      2: [
        operation("3", "2026-03-03T23:59:59Z", "account_merge"),
        operation("4", "2026-03-04T00:00:00Z"),
      ],
    });

    const chunks = [];
    for await (const chunk of streamAccountOperationHistory({
      ...commonOptions,
      recordTypes: ["payment"],
      pageSize: 2,
      chunkSize: 1,
      server,
    })) {
      chunks.push(chunk);
    }

    expect(calls).toEqual([null, "2"]);
    expect(chunks.flatMap(({ records }) => records)).toMatchObject([
      {
        id: "2",
        fee_charged: "123",
        operation_count: 2,
        transaction_source_account: "GSOURCE",
        memo_type: "text",
        memo: "rent",
      },
    ]);
    expect(chunks.at(-1)).toMatchObject({
      cursor: "3",
      done: true,
      counts: { pages: 2, scanned: 3, inRange: 2, selected: 1, byType: { payment: 1 } },
    });
    expect(chunks.every(({ records }) => records.length <= 1)).toBe(true);
  });

  it("resumes from an emitted cursor with the prior cumulative counts", async () => {
    const first = serverWithPages({
      start: [
        operation("10", "2026-03-02T01:00:00Z"),
        operation("11", "2026-03-02T02:00:00Z"),
      ],
    });
    const firstIterator = streamAccountOperationHistory({
      ...commonOptions,
      pageSize: 2,
      chunkSize: 1,
      server: first.server,
    });
    const checkpoint = (await firstIterator.next()).value;
    await firstIterator.return();

    const resumed = serverWithPages({
      10: [operation("11", "2026-03-02T02:00:00Z"), operation("12", "2026-03-03T02:00:00Z")],
      12: [],
    });
    const result = [];
    for await (const chunk of streamAccountOperationHistory({
      ...commonOptions,
      pageSize: 2,
      chunkSize: 1,
      cursor: checkpoint.cursor,
      counts: checkpoint.counts,
      server: resumed.server,
    })) {
      result.push(chunk);
    }

    expect(checkpoint.cursor).toBe("10");
    expect(resumed.calls).toEqual(["10", "12"]);
    expect(result.flatMap(({ records }) => records).map(({ id }) => id)).toEqual(["11", "12"]);
    expect(result.at(-1).counts).toMatchObject({ scanned: 3, selected: 3 });
  });

  it("attaches the latest safe cursor and counts when cancellation interrupts a page", async () => {
    const controller = new AbortController();
    let resolveSecondPage;
    const pages = serverWithPages({
      start: [operation("20", "2026-03-02T01:00:00Z")],
    });
    const call = pages.server.operations;
    pages.server.operations = () => {
      const request = call();
      const originalCall = request.call;
      request.call = vi.fn(() => {
        if (request.cursorValue === "20") {
          return new Promise((resolve) => {
            resolveSecondPage = resolve;
          });
        }
        return originalCall();
      });
      return request;
    };

    const iterator = streamAccountOperationHistory({
      ...commonOptions,
      pageSize: 1,
      chunkSize: 1,
      server: pages.server,
      signal: controller.signal,
    });
    const first = await iterator.next();
    const pending = iterator.next();
    controller.abort("stop");

    await expect(pending).rejects.toMatchObject({
      name: "AbortError",
      cursor: "20",
      counts: { scanned: 1, selected: 1 },
    });
    resolveSecondPage?.({ records: [] });
    expect(first.value.cursor).toBe("20");

    const resumed = serverWithPages({
      20: [operation("21", "2026-03-02T02:00:00Z")],
    });
    const next = await streamAccountOperationHistory({
      ...commonOptions,
      pageSize: 1,
      chunkSize: 1,
      cursor: first.value.cursor,
      counts: first.value.counts,
      server: resumed.server,
    }).next();
    expect(next.value.records.map(({ id }) => id)).toEqual(["21"]);
    expect(next.value.counts).toMatchObject({ scanned: 2, selected: 2 });
  });
});

describe("account operation exports", () => {
  it("serializes deterministic JSONL and a fixed-column CSV including operation data", () => {
    const row = {
      type: "payment",
      paging_token: "7",
      id: "7",
      created_at: "2026-03-02T00:00:00Z",
      transaction_hash: "hash",
      memo: "a,b",
      transaction: { memo_type: "text", fee_charged: "100" },
      fee_charged: "100",
    };

    const jsonl = accountOperationsToJsonl([row]);
    const reordered = {
      ...Object.fromEntries(Object.entries(row).reverse()),
      transaction: Object.fromEntries(Object.entries(row.transaction).reverse()),
    };
    expect(jsonl).toBe(accountOperationsToJsonl([reordered]));
    expect(jsonl.indexOf('"created_at"')).toBeLessThan(jsonl.indexOf('"id"'));
    expect(jsonl.indexOf('"fee_charged"')).toBeLessThan(jsonl.indexOf('"memo"'));
    expect(jsonl).toContain('"memo":"a,b"');
    expect(accountOperationsToJsonl([])).toBe("");

    const csv = accountOperationsToCsv([row]);
    expect(csv.startsWith("id,paging_token,type,created_at,")).toBe(true);
    expect(csv).toContain('"a,b"');
    expect(csv.split("\r\n")[0].endsWith("operation_json")).toBe(true);
    expect(csv).toContain('""fee_charged"":""100""');
  });
});
