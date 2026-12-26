// @vitest-environment jsdom
import { act, createElement as h, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import MemoRequiredNotice from "./MemoRequiredNotice";
import { useMemoRequiredCheck } from "./useMemoRequiredCheck";
import { MEMO_REQUIRED_DATA_KEY, clearMemoRequiredCache } from "./memoRequired";
import { renderFlow } from "./test-harness/renderFlow";
import { expectNoA11yViolations } from "./a11y";

const EXCHANGE = "GAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQDZ7H";
const NORMAL = "GABAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEJXA";
const MISSING = "GABQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQGAYDAMBQHGPC";
const BROKEN = "GACAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAJJHP";

function TestPaymentForm({ server, onSign }) {
  const [destination, setDestination] = useState("");
  const [memoType, setMemoType] = useState("text");
  const [memo, setMemo] = useState("");
  const [status, setStatus] = useState("");

  const memoCheck = useMemoRequiredCheck({
    destination,
    memoType,
    memo,
    networkKey: "TESTNET",
    server,
  });

  const handleSubmit = async (event) => {
    event.preventDefault();
    const preSign = await memoCheck.verifyBeforeSign();
    if (!preSign.allowed) {
      setStatus("blocked-before-sign");
      return;
    }
    onSign({
      destination,
      memoType,
      memo,
      allowMissingMemo: memoCheck.confirmedWithoutMemo,
    });
    setStatus("signed");
  };

  return (
    <form onSubmit={handleSubmit}>
      <label htmlFor="dest">Destination</label>
      <input
        id="dest"
        value={destination}
        onChange={(e) => setDestination(e.target.value)}
      />
      <MemoRequiredNotice
        idPrefix="test"
        check={memoCheck.check}
        checking={memoCheck.checking}
        hasMemo={memoCheck.hasMemo}
        canAddMemo={true}
        confirmedWithoutMemo={memoCheck.confirmedWithoutMemo}
        onConfirmChange={memoCheck.setConfirmedWithoutMemo}
      />
      <label htmlFor="memo-type">Memo type</label>
      <select
        id="memo-type"
        value={memoType}
        onChange={(e) => setMemoType(e.target.value)}
      >
        <option value="text">Text</option>
        <option value="id">ID</option>
        <option value="hash">Hash</option>
      </select>
      <label htmlFor="memo-value">Memo</label>
      <input
        id="memo-value"
        value={memo}
        onChange={(e) => setMemo(e.target.value)}
      />
      <button type="submit" disabled={memoCheck.isBlocked}>
        Submit payment
      </button>
      <output>{status}</output>
    </form>
  );
}

let view;

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  clearMemoRequiredCache();
});

afterEach(() => {
  view?.unmount();
  view = null;
});

function createServer(entries) {
  return {
    loadAccount: vi.fn(async (id) => {
      const behavior = entries[id];
      if (typeof behavior === "function") return behavior();
      return behavior ?? { id, data_attr: {} };
    }),
  };
}

describe("SEP-29 memo requirement UI flow", () => {
  it("blocks submission when memo is required, unblocks with ID memo or explicit confirmation, and resets on destination change", async () => {
    const server = createServer({
      [EXCHANGE]: { id: EXCHANGE, data_attr: { [MEMO_REQUIRED_DATA_KEY]: "MQ==" } },
      [NORMAL]: { id: NORMAL, data_attr: {} },
    });
    const onSign = vi.fn();

    view = renderFlow(() => h(TestPaymentForm, { server, onSign }));
    await view.type("Destination", EXCHANGE);

    const submit = view.host.querySelector("button[type='submit']");
    expect(view.host.textContent).toContain("Memo required (SEP-29)");
    expect(submit.disabled).toBe(true);

    // Adding an ID memo satisfies SEP-29 and unblocks submission without override.
    await view.select("Memo type", "id");
    await view.type("Memo", "1042");
    expect(submit.disabled).toBe(false);
    expect(view.host.textContent).toContain("satisfies this requirement");

    // Clearing the memo re-blocks submission.
    await view.type("Memo", "");
    expect(submit.disabled).toBe(true);

    // Explicit, separately labelled confirmation unblocks submission.
    const checkbox = view.host.querySelector("#test-confirm-no-memo");
    expect(checkbox).toBeTruthy();
    await act(async () => {
      checkbox.click();
    });
    expect(checkbox.checked).toBe(true);
    expect(submit.disabled).toBe(false);

    await view.click("Submit payment");
    expect(onSign).toHaveBeenCalledTimes(1);
    expect(onSign).toHaveBeenCalledWith({
      destination: EXCHANGE,
      memoType: "id",
      memo: "",
      allowMissingMemo: true,
    });
    // Entered check + pre-sign check = 2 calls for EXCHANGE.
    expect(server.loadAccount).toHaveBeenCalledTimes(2);

    // Changing destination clears the notice, resets confirmation, and evicts cache for EXCHANGE.
    await view.type("Destination", NORMAL);
    expect(view.host.textContent).not.toContain("Memo required (SEP-29)");
    expect(view.host.querySelector("#test-confirm-no-memo")).toBeNull();
    expect(submit.disabled).toBe(false);

    // Returning to EXCHANGE hits Horizon again because its cache was cleared on destination change.
    await view.type("Destination", EXCHANGE);
    expect(view.host.querySelector("#test-confirm-no-memo").checked).toBe(false);
    expect(submit.disabled).toBe(true);
    const exchangeCalls = server.loadAccount.mock.calls.filter(([id]) => id === EXCHANGE);
    expect(exchangeCalls).toHaveLength(3);
  });

  it("blocks right before signing if config.memo_required was enabled after destination entry", async () => {
    let requiredNow = false;
    const server = createServer({
      [EXCHANGE]: () => ({
        id: EXCHANGE,
        data_attr: requiredNow ? { [MEMO_REQUIRED_DATA_KEY]: "MQ==" } : {},
      }),
    });
    const onSign = vi.fn();

    view = renderFlow(() => h(TestPaymentForm, { server, onSign }));
    await view.type("Destination", EXCHANGE);
    expect(view.host.textContent).not.toContain("Memo required (SEP-29)");

    // Destination turns on SEP-29 before the user signs.
    requiredNow = true;
    await view.click("Submit payment");

    expect(onSign).not.toHaveBeenCalled();
    expect(view.host.querySelector("output").textContent).toBe("blocked-before-sign");
    expect(view.host.textContent).toContain("Memo required (SEP-29)");
    expect(view.host.querySelector("button[type='submit']").disabled).toBe(true);
  });

  it("reports not-found and Horizon errors as unknown rather than not required", async () => {
    const server = createServer({
      [MISSING]: () => {
        const err = new Error("Not found");
        err.response = { status: 404 };
        throw err;
      },
      [BROKEN]: () => {
        throw new Error("Horizon 500");
      },
    });

    view = renderFlow(() => h(TestPaymentForm, { server, onSign: vi.fn() }));
    await view.type("Destination", MISSING);
    expect(view.host.textContent).toContain("Memo requirement unknown");
    expect(view.host.textContent).toContain("not assumed optional");

    await view.type("Destination", BROKEN);
    expect(view.host.textContent).toContain("Memo requirement unknown");
    expect(view.host.textContent).toContain("not assumed optional");
  });

  it("MemoRequiredNotice has no accessibility violations in every rendered state", async () => {
    await expectNoA11yViolations(
      h(MemoRequiredNotice, {
        idPrefix: "a11y-req",
        check: {
          status: "required",
          memoRequired: true,
          accountExists: true,
          isMuxed: false,
          accountId: EXCHANGE,
        },
        hasMemo: false,
        canAddMemo: true,
        confirmedWithoutMemo: false,
        onConfirmChange: () => {},
      })
    );
    await expectNoA11yViolations(
      h(MemoRequiredNotice, {
        idPrefix: "a11y-sat",
        check: {
          status: "required",
          memoRequired: true,
          accountExists: true,
          isMuxed: false,
          accountId: EXCHANGE,
        },
        hasMemo: true,
        canAddMemo: true,
      })
    );
    await expectNoA11yViolations(
      h(MemoRequiredNotice, {
        idPrefix: "a11y-404",
        check: {
          status: "unknown",
          memoRequired: null,
          accountExists: false,
          reason: "not_found",
        },
      })
    );
    await expectNoA11yViolations(
      h(MemoRequiredNotice, {
        idPrefix: "a11y-err",
        check: {
          status: "unknown",
          memoRequired: null,
          accountExists: null,
          reason: "error",
        },
      })
    );
  });
});
