import { useState } from "react";
import { StrKey, nativeToScVal } from "@stellar/stellar-sdk";
import {
  createPasskey,
  deployPasskeyAccount,
  invokeAsPasskeyAccount,
  passkeysSupported,
} from "./passkeyAccount";
import { shortenAddress } from "./addressFormat";

/**
 * Register, rename and unregister as a passkey account. The connected wallet
 * pays; the passkey authorises.
 *
 * @param {object} props
 * @param {string|null} props.payer Connected wallet address.
 * @param {string|null} props.contractId Registry contract.
 * @param {boolean} props.testnet
 * @param {string} props.wasmHash Installed passkey account wasm.
 * @param {() => object} props.getRpc
 * @param {string} props.networkPassphrase
 * @param {(xdr: string) => Promise<string>} props.signTransaction
 * @param {(address: string) => object|null} props.load saved { account, credentialId }
 * @param {(value: object) => void} props.save
 */
export default function PasskeyPanel({
  payer,
  contractId,
  testnet,
  wasmHash,
  getRpc,
  networkPassphrase,
  signTransaction,
  load,
  save,
  supported = passkeysSupported(),
  actions = { createPasskey, deployPasskeyAccount, invokeAsPasskeyAccount },
}) {
  const [saved, setSaved] = useState(() => load());
  const [existing, setExisting] = useState("");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState(null);

  const account = saved?.account ?? null;
  const blocked = !testnet
    ? "Passkey accounts are for Testnet only. Switch network to use them."
    : !supported
      ? "This browser does not support passkeys (WebAuthn)."
      : !payer
        ? "Connect a wallet first. It pays the fees; the passkey only authorises."
        : "";

  const remember = (value) => {
    save(value);
    setSaved(value);
  };

  async function run(label, action) {
    setBusy(label);
    setError("");
    setDone(null);
    try {
      await action();
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setBusy("");
    }
  }

  const create = () => run("create", async () => {
    const { credentialId, publicKey } = await actions.createPasskey();
    const { account: deployed, hash } = await actions.deployPasskeyAccount({
      rpc: getRpc(), networkPassphrase, source: payer, wasmHash, publicKey, signTransaction,
    });
    remember({ account: deployed, credentialId });
    setDone({ text: "Passkey account deployed.", hash, payer });
  });

  const connect = (event) => {
    event.preventDefault();
    const address = existing.trim();
    if (!StrKey.isValidContract(address)) {
      setError("Enter the account's contract address (C…).");
      return;
    }
    setError("");
    setExisting("");
    remember({ account: address, credentialId: null });
  };

  const invoke = (method, args, text) => run(method, async () => {
    if (!contractId) throw new Error("No registry contract is configured (contracts/README.md).");
    const result = await actions.invokeAsPasskeyAccount({
      rpc: getRpc(), networkPassphrase, source: payer, account, contractId, method, args,
      credentialId: saved.credentialId, signTransaction,
    });
    setDone({ text, ...result });
  });

  const withName = (method, text) => {
    const trimmed = name.trim();
    if (!trimmed || [...trimmed].length > 64) {
      setError("Enter a builder name of 1 to 64 characters.");
      return;
    }
    invoke(method, [nativeToScVal(trimmed, { type: "string" })], text);
  };

  return (
    <section className="form" aria-labelledby="passkey-heading">
      <h3 id="passkey-heading" className="subhead">Passkey account (Testnet)</h3>
      <p className="muted">
        A test contract account that a passkey authorises. It has no recovery, so do not keep value in it.
      </p>
      {blocked ? (
        <p className="muted">{blocked}</p>
      ) : !account ? (
        <>
          <button type="button" className="btn btn--secondary" disabled={Boolean(busy)} onClick={create}>
            {busy === "create" ? "Creating…" : "Create passkey account"}
          </button>
          <form className="form" onSubmit={connect}>
            <label className="label" htmlFor="passkey-existing">Or use an account you already deployed</label>
            <input id="passkey-existing" className="input" placeholder="C…" maxLength={56} value={existing} onChange={(e) => setExisting(e.target.value)} />
            <button type="submit" className="btn btn--secondary" disabled={Boolean(busy)}>Use this account</button>
          </form>
        </>
      ) : (
        <>
          <p>
            Passkey account <code title={account}>{shortenAddress(account)}</code>, fees paid by{" "}
            <code title={payer}>{shortenAddress(payer)}</code>.
          </p>
          <label className="label" htmlFor="passkey-name">Builder name</label>
          <input id="passkey-name" className="input" value={name} onChange={(e) => setName(e.target.value)} />
          <div>
            <button type="button" className="btn btn--secondary" disabled={Boolean(busy)} onClick={() => withName("register", "Registered.")}>Register</button>{" "}
            <button type="button" className="btn btn--secondary" disabled={Boolean(busy)} onClick={() => withName("rename", "Renamed.")}>Rename</button>{" "}
            <button type="button" className="btn btn--secondary" disabled={Boolean(busy)} onClick={() => invoke("unregister", [], "Unregistered.")}>Unregister</button>{" "}
            <button type="button" className="btn btn--secondary" disabled={Boolean(busy)} onClick={() => { remember(null); setDone(null); }}>Forget account</button>
          </div>
        </>
      )}
      <div role="status">
        {busy && busy !== "create" && <p className="muted">Waiting for your passkey, then your wallet…</p>}
        {done && (
          <div className="info-box">
            <p>{done.text}</p>
            {done.authorizer && <p>Authorised by <code>{done.authorizer}</code> (passkey)</p>}
            <p>Paid by <code>{done.payer}</code></p>
            <p className="muted">Transaction <code>{done.hash}</code></p>
          </div>
        )}
      </div>
      {error && <p className="info-box info-box--warning" role="alert">{error}</p>}
    </section>
  );
}
