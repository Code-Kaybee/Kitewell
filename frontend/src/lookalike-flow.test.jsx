import { JSDOM } from "jsdom";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { createMockWallet } from "./test-harness/mockWallet";
import {
  createRpcTransport,
  createScriptedNetwork,
} from "./test-harness/scriptedNetwork";

const injected = vi.hoisted(() => ({ wallet: null, rpc: null }));
vi.mock("@stellar/freighter-api", () => ({
  isConnected: (...args) => injected.wallet.api.isConnected(...args),
  setAllowed: (...args) => injected.wallet.api.setAllowed(...args),
  getAddress: (...args) => injected.wallet.api.getAddress(...args),
  getNetwork: (...args) => injected.wallet.api.getNetwork(...args),
  getNetworkDetails: (...args) => injected.wallet.api.getNetworkDetails(...args),
  signTransaction: (...args) => injected.wallet.api.signTransaction(...args),
  signAuthEntry: (...args) => injected.wallet.api.signAuthEntry(...args),
}));
vi.mock("@stellar/stellar-sdk", async (importOriginal) => {
  const sdk = await importOriginal();
  return {
    ...sdk,
    rpc: {
      ...sdk.rpc,
      Server: function MockRpcServer() {
        return injected.rpc;
      },
    },
  };
});

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
  url: "http://localhost/",
});
for (const name of [
  "window",
  "document",
  "navigator",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLTextAreaElement",
  "Event",
  "KeyboardEvent",
  "localStorage",
]) {
  Object.defineProperty(globalThis, name, {
    configurable: true,
    value: dom.window[name],
  });
}

const { renderFlow } = await import("./test-harness/renderFlow");
const App = (await import("./App.jsx")).default;
const { persistentStore } = await import("./persistentStore.js");
const { saveContact } = await import("./contacts.js");
const { setActiveNetwork } = await import("./network");
const { resetHorizon429BackoffForTests } = await import("./stellar");

function sharedPair(prefixLength = 2, suffixLength = 2) {
  const seen = new Map();
  for (let attempt = 0; attempt < 100000; attempt += 1) {
    const publicKey = Keypair.random().publicKey();
    const bucket = `${publicKey.slice(0, prefixLength)}|${publicKey.slice(-suffixLength)}`;
    const previous = seen.get(bucket);
    if (previous && previous !== publicKey) return [previous, publicKey];
    seen.set(bucket, publicKey);
  }
  throw new Error("Could not generate a prefix/suffix pair.");
}

const flush = async (ms = 25) => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
};

describe("look-alike destination flow", () => {
  let network;
  let restoreFetch;
  let view;

  beforeEach(async () => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    setActiveNetwork("TESTNET");
    resetHorizon429BackoffForTests();
    const memory = new Map();
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (key) => memory.get(key) ?? null,
        setItem: (key, value) => memory.set(key, String(value)),
        removeItem: (key) => memory.delete(key),
        clear: () => memory.clear(),
      },
    });
    injectWallet();
    await persistentStore.open();
    await persistentStore.clear("contacts");
    const [contactAddress, lookalikeAddress] = sharedPair(2, 2);
    await saveContact(
      "TESTNET",
      null,
      { label: "Alice", address: contactAddress },
      { now: Date.now() }
    );
    network = createScriptedNetwork();
    restoreFetch = network.install();
    injected.rpc = createRpcTransport();
    view = renderFlow(App);
    await flush();
    window.__lookalike = lookalikeAddress;
  });

  afterEach(() => {
    view?.unmount();
    restoreFetch?.();
    vi.clearAllTimers();
  });

  function injectWallet() {
    injected.wallet = createMockWallet();
  }

  it("blocks a look-alike send until the comparison screen is confirmed", async () => {
    await view.click("Connect Freighter");
    await flush(80);
    // Move to Send and fill a native payment.
    const sendTab = [...view.host.querySelectorAll("button")].find(
      (button) => button.textContent.trim() === "Send"
    );
    expect(sendTab).toBeTruthy();
    await act(async () => sendTab.click());
    await flush(80);
    await view.select("Asset", "native");
    await view.type("Destination (G… or M…)", window.__lookalike);
    const amountInput = view.host.querySelector("#send-amount");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      ).set;
      setter.call(amountInput, "5");
      amountInput.dispatchEvent(new Event("input", { bubbles: true }));
      amountInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    const signButton = [...view.host.querySelectorAll("button")].find(
      (button) => button.textContent.trim() === "Sign & send"
    );
    expect(signButton).toBeTruthy();
    await act(async () => signButton.click());
    await flush(80);

    expect(view.host.textContent).toContain("Destination resembles a known counterparty");
    expect(view.host.textContent).toContain("Alice");
    expect(injected.wallet.signingRequests).toHaveLength(0);

    const confirmButton = [...view.host.querySelectorAll("button")].find(
      (button) => button.textContent.trim() === "Confirm and continue"
    );
    expect(confirmButton).toBeTruthy();
    await act(async () => confirmButton.click());
    await flush(100);
    expect(injected.wallet.signingRequests).toHaveLength(0);
    expect(view.host.textContent).not.toContain("Destination resembles a known counterparty");
    expect(view.host.textContent).toContain("Unsigned envelope XDR");
  });
});
