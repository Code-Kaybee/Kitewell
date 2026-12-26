/** @vitest-environment jsdom */
import axe from "axe-core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import PasskeyPanel from "./PasskeyPanel";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const ACCOUNT = "CAASCIZEEUTCOKBJFIVSYLJOF4YDCMRTGQ2TMNZYHE5DWPB5HY7UAQ2P";
let root;
let container;

async function render(props) {
  container = document.body.appendChild(document.createElement("main"));
  root = createRoot(container);
  await act(async () => root.render(
    <PasskeyPanel
      payer="GPAYER" contractId="CREGISTRY" testnet supported wasmHash="" networkPassphrase="test"
      getRpc={() => ({})} signTransaction={async (xdr) => xdr} load={() => null} save={() => {}}
      {...props}
    />
  ));
}

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const button = (name) => [...container.querySelectorAll("button")].find((item) => item.textContent === name);

describe("PasskeyPanel", () => {
  it.each([
    [{ testnet: false }, /Testnet only/],
    [{ supported: false }, /does not support passkeys/],
    [{ payer: null }, /Connect a wallet/],
  ])("explains why it cannot be used: %o", async (props, message) => {
    await render(props);
    expect(container.textContent).toMatch(message);
    expect(button("Create passkey account")).toBeUndefined();
  });

  it("creates an account and remembers it", async () => {
    const save = vi.fn();
    const actions = {
      createPasskey: async () => ({ credentialId: "cred", publicKey: new Uint8Array(65) }),
      deployPasskeyAccount: async () => ({ account: ACCOUNT, hash: "abc" }),
    };
    await render({ actions, save });
    await act(async () => button("Create passkey account").click());
    expect(save).toHaveBeenCalledWith({ account: ACCOUNT, credentialId: "cred" });
    expect(container.textContent).toContain("Passkey account deployed.");
    const results = await axe.run(container, { rules: { region: { enabled: false } } });
    expect(results.violations).toEqual([]);
  });

  it("shows who authorised and who paid", async () => {
    const invokeAsPasskeyAccount = vi.fn(async () => ({ hash: "abc", authorizer: ACCOUNT, payer: "GPAYER" }));
    await render({ load: () => ({ account: ACCOUNT, credentialId: "cred" }), actions: { invokeAsPasskeyAccount } });
    await act(async () => button("Unregister").click());
    expect(invokeAsPasskeyAccount).toHaveBeenCalledWith(expect.objectContaining({ method: "unregister", account: ACCOUNT, source: "GPAYER" }));
    expect(container.textContent).toContain(`Authorised by ${ACCOUNT}`);
    expect(container.textContent).toContain("Paid by GPAYER");
  });

  it("shows the error and needs a name to register", async () => {
    const invokeAsPasskeyAccount = vi.fn(async () => { throw new Error("Simulation failed: nope"); });
    await render({ load: () => ({ account: ACCOUNT }), actions: { invokeAsPasskeyAccount } });
    await act(async () => button("Register").click());
    expect(invokeAsPasskeyAccount).not.toHaveBeenCalled();
    await act(async () => button("Unregister").click());
    expect(container.querySelector('[role="alert"]').textContent).toBe("Simulation failed: nope");
  });
});
