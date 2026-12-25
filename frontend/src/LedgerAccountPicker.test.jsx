/** @vitest-environment jsdom */
import axe from "axe-core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import LedgerAccountPicker from "./LedgerAccountPicker";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let root;
let container;

async function render(element) {
  container = document.body.appendChild(document.createElement("main"));
  root = createRoot(container);
  await act(async () => root.render(element));
}

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const button = (name) => [...container.querySelectorAll("button")].find((item) => item.textContent === name);
const found = [{ index: 0, address: "GAAA" }, { index: 1, address: "GBBB" }];

describe("LedgerAccountPicker", () => {
  it("lists accounts with balances and lets one be chosen", async () => {
    const onChoose = vi.fn();
    const loadBalances = vi.fn(async (address) => {
      if (address === "GBBB") throw Object.assign(new Error("missing"), { response: { status: 404 } });
      return [{ isNative: true, balance: "25" }];
    });
    await render(<LedgerAccountPicker discover={async () => found} loadBalances={loadBalances} onChoose={onChoose} onCancel={() => {}} />);

    await act(async () => button("Read accounts").click());
    expect(container.textContent).toContain("25 XLM");
    expect(container.textContent).toContain("Not funded");

    await act(async () => button("Use account 1").click());
    expect(onChoose).toHaveBeenCalledWith(1);
    const results = await axe.run(container, { rules: { region: { enabled: false } } });
    expect(results.violations).toEqual([]);
  });

  it("can be chosen from while balances are still loading", async () => {
    await render(<LedgerAccountPicker discover={async () => found} loadBalances={() => new Promise(() => {})} onChoose={() => {}} onCancel={() => {}} />);
    await act(async () => button("Read accounts").click());
    expect(button("Use account 0").disabled).toBe(false);
  });

  it("shows the device's error", async () => {
    const discover = async () => { throw new Error("The Ledger is locked."); };
    await render(<LedgerAccountPicker discover={discover} loadBalances={async () => []} onChoose={() => {}} onCancel={() => {}} />);
    await act(async () => button("Read accounts").click());
    expect(container.querySelector('[role="alert"]').textContent).toBe("The Ledger is locked.");
  });
});
