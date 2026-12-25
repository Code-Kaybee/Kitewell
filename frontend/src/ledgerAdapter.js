import { StrKey, TransactionBuilder, xdr as StellarXdr } from "@stellar/stellar-sdk";
import { Buffer } from "buffer";
import { describeInvocation } from "./authEntrySigning";
import { decodeEnvelope } from "./envelopeDecoder";
import { WALLET_ERROR, WalletError } from "./walletErrors";

/**
 * Ledger hardware wallets over WebHID, using the Stellar device app.
 *
 * Every operation opens the device, does its work under a timeout and releases
 * it again, so a failed attempt never needs a page reload.
 */

const NAME = "Ledger";
/** The first app release with Soroban support. */
export const MIN_APP_VERSION = "5.2.0";
export const MAX_ACCOUNT_INDEX = 2147483647;
export const TIMEOUTS = Object.freeze({ open: 60_000, read: 15_000, sign: 120_000 });

export const derivationPath = (index) => {
  if (!Number.isInteger(index) || index < 0 || index > MAX_ACCOUNT_INDEX) {
    throw new WalletError(WALLET_ERROR.UNAVAILABLE, "The account index must be a whole number from 0.");
  }
  return `44'/148'/${index}'`;
};

async function loadLedger() {
  // The Ledger libraries expect Node's Buffer as a global.
  globalThis.Buffer ??= Buffer;
  const [{ default: Transport }, { default: App }] = await Promise.all([
    import("@ledgerhq/hw-transport-webhid"),
    import("@ledgerhq/hw-app-str"),
  ]);
  return { openTransport: () => Transport.create(), App };
}

const failure = (code, message, cause) => new WalletError(code, message, { cause });

/** One message for each thing that can go wrong between the browser and the device. */
export function ledgerError(error) {
  if (error instanceof WalletError) return error;
  const name = error?.name ?? "";
  const status = error?.statusCode;
  const text = `${name} ${error?.message ?? ""}`;

  if (name === "StellarUserRefusedError" || status === 0x6985) {
    return failure(WALLET_ERROR.REJECTED, "The request was rejected on the Ledger.", error);
  }
  if (name === "StellarHashSigningNotEnabledError" || status === 0x6c66) {
    return failure(WALLET_ERROR.UNAVAILABLE, "This needs hash signing, which is off. Enable it in the Stellar app's settings on the Ledger, then try again.", error);
  }
  if (name === "StellarDataTooLargeError" || status === 0xb004) {
    return failure(WALLET_ERROR.UNAVAILABLE, "This transaction is too large for the Ledger to display and sign. Split it into smaller transactions.", error);
  }
  if (name === "StellarDataParsingFailedError" || status === 0xb005) {
    return failure(WALLET_ERROR.UNAVAILABLE, "The Ledger's Stellar app could not read this transaction. Update the app and try again.", error);
  }
  if (status === 0x5515 || status === 0x6b0c || name === "LockedDeviceError") {
    return failure(WALLET_ERROR.LOCKED, "The Ledger is locked. Enter your PIN on the device, then try again.", error);
  }
  if ([0x6e00, 0x6e01, 0x6d00, 0x6511].includes(status)) {
    return failure(WALLET_ERROR.UNAVAILABLE, "Open the Stellar app on the Ledger, then try again.", error);
  }
  if (/TransportOpenUserCancelled|no device selected|Access denied to use Ledger/i.test(text)) {
    return failure(WALLET_ERROR.REJECTED, "No Ledger was chosen. Plug it in, unlock it and pick it in the browser's list.", error);
  }
  if (/DisconnectedDevice|disconnected/i.test(text)) {
    return failure(WALLET_ERROR.UNAVAILABLE, "The Ledger was unplugged. Plug it back in, unlock it, open the Stellar app and try again.", error);
  }
  if (/already open|InvalidStateError|TransportRaceCondition|Unable to open/i.test(text)) {
    return failure(WALLET_ERROR.UNAVAILABLE, "The Ledger is busy, possibly in another tab or in Ledger Live. Close it there and try again.", error);
  }
  return failure(WALLET_ERROR.UNAVAILABLE, `The Ledger request failed: ${error?.message || "unknown error"}`, error);
}

function within(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(failure(WALLET_ERROR.UNAVAILABLE, message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

const olderThan = (version, minimum) => {
  const have = String(version).split(".").map(Number);
  const need = minimum.split(".").map(Number);
  for (let i = 0; i < need.length; i += 1) {
    if ((have[i] ?? 0) !== need[i]) return (have[i] ?? 0) < need[i];
  }
  return false;
};

let queue = Promise.resolve();

/** Open the device, check the app, run `work`, and always release the device. */
function withDevice(work, { load = loadLedger, hid = globalThis.navigator?.hid, timeouts = TIMEOUTS } = {}) {
  const run = async () => {
    if (!hid) {
      throw failure(WALLET_ERROR.UNAVAILABLE, "This browser has no WebHID, which the Ledger needs. Use Chrome, Edge or another Chromium browser.");
    }
    let transport = null;
    let abandoned = false;
    try {
      const { openTransport, App } = await load();
      const opening = openTransport();
      // A device that opens after we gave up must still be released.
      opening.then((late) => { if (abandoned) void late.close(); }, () => {});
      transport = await within(opening, timeouts.open, "The Ledger did not open in time. Try again.");
      const app = new App(transport);
      const config = await within(app.getAppConfiguration(), timeouts.read, "The Ledger did not answer. Unlock it and open the Stellar app.");
      if (olderThan(config.version, MIN_APP_VERSION)) {
        throw failure(WALLET_ERROR.UNAVAILABLE, `The Stellar app on this Ledger is version ${config.version}. Update it to ${MIN_APP_VERSION} or later in Ledger Live.`);
      }
      return await work(app, config);
    } catch (error) {
      abandoned = !transport;
      throw ledgerError(error);
    } finally {
      try { await transport?.close(); } catch { /* already gone */ }
    }
  };
  const result = queue.then(run, run);
  queue = result.catch(() => {});
  return result;
}

async function readAddress(app, index, timeouts) {
  const { rawPublicKey } = await within(app.getPublicKey(derivationPath(index)), timeouts.read, "The Ledger did not answer. Unlock it and open the Stellar app.");
  return StrKey.encodeEd25519PublicKey(rawPublicKey);
}

/** The addresses at the given indices, read in one device session. */
export function discoverLedgerAccounts(indices, deps = {}) {
  const timeouts = deps.timeouts ?? TIMEOUTS;
  return withDevice(async (app) => {
    const accounts = [];
    for (const index of indices) accounts.push({ index, address: await readAddress(app, index, timeouts) });
    return accounts;
  }, deps);
}

const short = (value) => (value && value.length > 16 ? `${value.slice(0, 6)}…${value.slice(-6)}` : value);

/** The operations of a transaction, in the terms the device shows. */
export function transactionSummary(envelope, networkPassphrase) {
  const decoded = decodeEnvelope(envelope, networkPassphrase);
  const lines = [`Source ${short(decoded.source)}`, `Fee ${decoded.fee} stroops`];
  if (decoded.memo.value !== null) lines.push(`Memo (${decoded.memo.type}) ${decoded.memo.value}`);
  decoded.operations.forEach((operation, index) => {
    const parts = [`${index + 1}. ${operation.type}`];
    if (operation.amount) parts.push(`${operation.amount} ${operation.asset}`);
    else if (operation.asset) parts.push(operation.asset);
    if (operation.destination) parts.push(`to ${short(operation.destination)}`);
    if (operation.contract?.function) parts.push(`${operation.contract.function} on ${short(operation.contract.address)}`);
    lines.push(parts.join(" · "));
  });
  return lines;
}

export function authEntrySummary(preimageXdr) {
  const preimage = StellarXdr.HashIdPreimage.fromXDR(preimageXdr, "base64");
  const auth = preimage.sorobanAuthorization?.() ?? preimage.value();
  const walk = (call) => [`Authorize ${call.functionName} on ${short(call.contractId) ?? "the network"}`, ...call.subInvocations.flatMap(walk)];
  return [...walk(describeInvocation(auth.invocation())), `Signature expires at ledger ${auth.signatureExpirationLedger()}`];
}

/**
 * @param {object} [options]
 * @param {number} [options.accountIndex] Which account of the device signs.
 * @param {(prompt: {lines: string[]}|null) => void} [options.onPrompt] Shown
 *   while the device waits for the user, cleared afterwards.
 */
export function createLedgerAdapter({ accountIndex = 0, onPrompt, load, hid = globalThis.navigator?.hid, timeouts = TIMEOUTS } = {}) {
  const path = derivationPath(accountIndex);
  const deps = { load, hid, timeouts };
  let address = null;

  const sign = (account, lines, operation) => withDevice(async (app, config) => {
    const onDevice = await readAddress(app, accountIndex, timeouts);
    if (onDevice !== account) {
      throw failure(WALLET_ERROR.WRONG_ACCOUNT, `The connected Ledger holds ${short(onDevice)} at account ${accountIndex}, not ${short(account)}. Plug in the right device or reconnect.`);
    }
    onPrompt?.({ lines: lines() });
    try {
      return await operation(app, config);
    } finally {
      onPrompt?.(null);
    }
  }, deps);

  return {
    id: "ledger",
    name: NAME,
    accountIndex,
    async isAvailable() { return Boolean(hid); },
    async connect() {
      [{ address }] = await discoverLedgerAccounts([accountIndex], deps);
      return address;
    },
    async getAddress() { return address; },
    async getNetwork() { return { network: null, networkPassphrase: null }; },
    signTransaction(envelope, { networkPassphrase, address: account }) {
      // Works for fee bumps too: the outer envelope has its own signature base.
      const transaction = TransactionBuilder.fromXDR(envelope, networkPassphrase);
      const payload = transaction.signatureBase();
      return sign(account, () => transactionSummary(envelope, networkPassphrase), async (app, config) => {
        if (config.maxDataSize && payload.length > config.maxDataSize) {
          throw ledgerError({ name: "StellarDataTooLargeError" });
        }
        const { signature } = await within(app.signTransaction(path, payload), timeouts.sign, "Nothing was confirmed on the Ledger in time.");
        transaction.addSignature(account, Buffer.from(signature).toString("base64"));
        return transaction.toXDR();
      });
    },
    signAuthEntry(preimageXdr, { address: account }) {
      return sign(account, () => authEntrySummary(preimageXdr), async (app) => {
        const { signature } = await within(
          app.signSorobanAuthorization(path, Buffer.from(preimageXdr, "base64")),
          timeouts.sign,
          "Nothing was confirmed on the Ledger in time.",
        );
        return Buffer.from(signature).toString("base64");
      });
    },
    subscribe(listener) { listener({ address }); return () => {}; },
    async disconnect() { address = null; },
  };
}
