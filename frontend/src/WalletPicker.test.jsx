/** @vitest-environment jsdom */
import { Networks } from "@stellar/stellar-sdk";
import axe from "axe-core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import WalletPicker from "./WalletPicker";
import { walletOptions } from "./walletRegistry";

const options = walletOptions({ networkPassphrase: Networks.TESTNET, projectId: "" });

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

describe("WalletPicker", () => {
  it("offers each wallet, says what it cannot do and why one is unavailable", async () => {
    const onConnect = vi.fn();
    await render(<WalletPicker options={options} onConnect={onConnect} lastUsed="xbull" />);

    await act(async () => button("Connect Albedo").click());
    expect(onConnect).toHaveBeenCalledWith("albedo");
    expect(button("Connect WalletConnect").disabled).toBe(true);
    expect(container.textContent).toContain("VITE_WALLETCONNECT_PROJECT_ID");
    expect(container.textContent).toContain("Albedo cannot sign Soroban authorization entries");
    expect(container.textContent).toContain("last used");
  });

  it("has no detectable accessibility violations", async () => {
    await render(<WalletPicker options={options} onConnect={() => {}} />);
    const results = await axe.run(container, { rules: { region: { enabled: false } } });
    expect(results.violations).toEqual([]);
  });
});
