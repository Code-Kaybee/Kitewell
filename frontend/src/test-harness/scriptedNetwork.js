import * as StellarSdk from "@stellar/stellar-sdk";
import { fixtures } from "./fixtures";

const HORIZON = "https://horizon-testnet.stellar.org";
const RPC = "https://soroban-testnet.stellar.org";
const API = "http://localhost:8787";

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Stateful, fetch-level Horizon and RPC scripts. Every unknown URL fails. */
export function createScriptedNetwork() {
  const accounts = new Map([
    [fixtures.wallet.publicKey(), { sequence: 100n, xlm: 1000, trustlines: [] }],
    [fixtures.destination.publicKey(), { sequence: 20n, xlm: 10, trustlines: [] }],
    [fixtures.issuer.publicKey(), { sequence: 1n, xlm: 100, trustlines: [] }],
    [fixtures.alternate.publicKey(), { sequence: 1n, xlm: 25, trustlines: [] }],
  ]);
  const submitted = [];
  const builders = new Map();
  const scripts = [];
  const requests = [];
  const streams = [];
  const paths = [{ source_amount: "5", destination_amount: "4.9", path: [] }];

  function account(address) {
    const state = accounts.get(address);
    if (!state) return null;
    return {
      id: address,
      account_id: address,
      sequence: String(state.sequence),
      subentry_count: state.trustlines.length,
      balances: [
        { asset_type: "native", balance: state.xlm.toFixed(7) },
        ...state.trustlines.map(({ code, issuer, balance = "0" }) => ({
          asset_type: code.length <= 4 ? "credit_alphanum4" : "credit_alphanum12",
          asset_code: code, asset_issuer: issuer, balance,
        })),
      ],
      data_attr: {},
      thresholds: { low_threshold: 1, med_threshold: 1, high_threshold: 1 },
      signers: [{ key: address, weight: 1, type: "ed25519_public_key" }],
      last_modified_ledger: 1000,
    };
  }

  function validate(xdr) {
    const tx = StellarSdk.TransactionBuilder.fromXDR(xdr, fixtures.passphrase);
    const source = accounts.get(tx.source);
    if (!source) throw new Error(`Unknown source account ${tx.source}`);
    if (BigInt(tx.sequence) !== source.sequence + 1n) throw new Error("Bad transaction sequence");
    const pair = [fixtures.wallet, fixtures.destination, fixtures.issuer, fixtures.alternate]
      .find((candidate) => candidate.publicKey() === tx.source);
    if (!pair || !tx.signatures.some((signature) => pair.verify(tx.hash(), signature.signature()))) {
      throw new Error("Invalid signature or network passphrase");
    }
    source.sequence += 1n;
    submitted.push(tx);
    return tx;
  }

  async function dispatch(input, init = {}) {
    const url = new URL(typeof input === "string" ? input : input.url);
    const method = init.method ?? "GET";
    requests.push(`${method} ${url.href}`);
    const scriptIndex = scripts.findIndex((entry) => entry.match(url, method));
    if (scriptIndex >= 0) {
      const [script] = scripts.splice(scriptIndex, 1);
      if (script.delay) await new Promise((resolve) => setTimeout(resolve, script.delay));
      if (script.error) throw script.error;
      return json(script.body, script.status ?? 200);
    }
    if (url.origin === API && method === "GET") {
      if (url.pathname === "/health") return json({ status: "ok" });
      if (url.pathname === "/api/network") {
        return json({ network: "TESTNET", passphrase: fixtures.passphrase,
          contract: { kitewell: fixtures.contractId } });
      }
      const historyMatch = url.pathname.match(/^\/api\/account\/([^/]+)\/balance-history$/);
      if (historyMatch) {
        const address = decodeURIComponent(historyMatch[1]);
        const state = accounts.get(address);
        const balance = state ? state.xlm.toFixed(7) : "0.0000000";
        const asset = url.searchParams.get("asset") || "native";
        const to = url.searchParams.get("to") || new Date().toISOString();
        const from = url.searchParams.get("from") || new Date(Date.parse(to) - 7 * 24 * 3600 * 1000).toISOString();
        const point = { ledger: 1000, closedAt: to, balance };
        return json({
          address,
          asset,
          interval: url.searchParams.get("interval") || "day",
          from,
          to,
          currentBalance: balance,
          currentLedger: 1000,
          points: [point],
          series: [point],
          earliestTrustworthy: point,
          gap: null,
          truncated: false,
          pagesWalked: 0,
          maxPages: 10,
          warning: null,
          ...(url.searchParams.get("events") === "true" ? { events: [], changes: [] } : {}),
        });
      }
      const accountMatch = url.pathname.match(/^\/api\/account\/([^/]+)$/);
      if (accountMatch) {
        const body = account(accountMatch[1]);
        if (!body) return json({ error: "Account not found" }, 404);
        return json({ ...body, balances: body.balances.map((balance) => ({
          key: balance.asset_type === "native" ? "native" : `${balance.asset_code}:${balance.asset_issuer}`,
          isNative: balance.asset_type === "native",
          code: balance.asset_code ?? "XLM", issuer: balance.asset_issuer ?? null,
          balance: balance.balance,
        })) });
      }
      if (/^\/api\/payments\//.test(url.pathname)) return json({ records: [], nextCursor: null });
    }
    if (url.origin === HORIZON) {
      const accountMatch = url.pathname.match(/^\/accounts\/([^/]+)$/);
      if (method === "GET" && accountMatch) {
        const body = account(accountMatch[1]);
        return body ? json(body) : json({ title: "Resource Missing" }, 404);
      }
      if (method === "GET" && url.pathname === "/ledgers") {
        return json({ _embedded: { records: [{ sequence: 1000, base_reserve_in_stroops: 5000000, base_fee_in_stroops: 100 }] } });
      }
      if (method === "GET" && url.pathname === "/fee_stats") {
        return json({ last_ledger_base_fee: "100", fee_charged: { mode: "100", p10: "100", p99: "200" } });
      }
      if (method === "GET" && url.pathname.startsWith("/paths/strict-")) {
        return json({ _embedded: { records: paths } });
      }
      if (method === "GET" && /\/payments$/.test(url.pathname)) {
        return json({ _embedded: { records: [] }, _links: { next: { href: url.href } } });
      }
      if (method === "POST" && url.pathname === "/transactions") {
        const body = new URLSearchParams(String(init.body));
        const tx = validate(body.get("tx"));
        for (const op of tx.operations) {
          if (op.type === "payment") {
            const sender = accounts.get(tx.source);
            const recipient = accounts.get(op.destination);
            if (op.asset.isNative() && recipient) {
              sender.xlm -= Number(op.amount);
              recipient.xlm += Number(op.amount);
            }
          }
          if (op.type === "changeTrust") {
            accounts.get(tx.source).trustlines.push({ code: op.line.code, issuer: op.line.issuer });
          }
        }
        return json({ hash: tx.hash().toString("hex"), successful: true });
      }
    }
    if (url.origin === RPC && method === "POST") {
      const request = JSON.parse(String(init.body));
      const { id, params = {} } = request;
      if (request.method === "getAccount") {
        const body = account(params.address);
        return json({ jsonrpc: "2.0", id, result: body });
      }
      if (request.method === "simulateTransaction") {
        const tx = StellarSdk.TransactionBuilder.fromXDR(params.transaction, fixtures.passphrase);
        const op = tx.operations[0];
        const methodName = op.func?.invokeContract?.()?.functionName?.()?.toString?.() ?? "register";
        const args = op.func?.invokeContract?.()?.args?.() ?? [];
        let retval;
        if (methodName === "builder_count") retval = StellarSdk.nativeToScVal(builders.size, { type: "u32" });
        else if (methodName === "lab_name") retval = StellarSdk.nativeToScVal("Kitewell", { type: "string" });
        else if (methodName === "get_builder") {
          const builder = builders.get(StellarSdk.scValToNative(args[0]));
          retval = StellarSdk.xdr.ScVal.scvVec(builder ? [StellarSdk.nativeToScVal(builder, { type: "string" })] : []);
        } else if (methodName === "get_admin") retval = StellarSdk.xdr.ScVal.scvVec([]);
        else retval = StellarSdk.nativeToScVal("", { type: "string" });
        return json({ jsonrpc: "2.0", id, result: {
          minResourceFee: "100", transactionData: null,
          result: { retval: retval.toXDR("base64") },
        } });
      }
      if (request.method === "sendTransaction") {
        const tx = validate(params.transaction);
        const invoke = tx.operations[0]?.func?.invokeContract?.();
        if (invoke?.functionName?.()?.toString?.() === "register") {
          const args = invoke.args();
          builders.set(StellarSdk.scValToNative(args[0]), StellarSdk.scValToNative(args[1]));
        }
        return json({ jsonrpc: "2.0", id, result: { status: "PENDING", hash: tx.hash().toString("hex") } });
      }
      if (request.method === "getTransaction") {
        return json({ jsonrpc: "2.0", id, result: { status: "SUCCESS", hash: params.hash } });
      }
    }
    throw new Error(`Unexpected network request: ${method} ${url.href}`);
  }

  return {
    accounts, submitted, builders, paths, requests, streams,
    script(match, { body, status, error, delay } = {}) { scripts.push({ match, body, status, error, delay }); },
    install() {
      const previous = globalThis.fetch;
      const previousEventSource = globalThis.EventSource;
      globalThis.fetch = dispatch;
      globalThis.EventSource = class ScriptedEventSource {
        constructor(url) {
          this.url = url;
          this.ready = dispatch(url);
          streams.push(this);
        }
        emit(body) { this.onmessage?.({ data: JSON.stringify(body) }); }
        close() { this.closed = true; }
      };
      return () => { globalThis.fetch = previous; globalThis.EventSource = previousEventSource; };
    },
    validate,
  };
}

/** Thin RPC transport for tests using the SDK server's method contract. */
export function createRpcTransport() {
  let id = 0;
  const call = async (method, params) => {
    const response = await fetch(RPC, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    const payload = await response.json();
    if (payload.error) throw new Error(payload.error.message);
    return payload.result;
  };
  return {
    async getAccount(address) {
      const entry = await call("getAccount", { address });
      return new StellarSdk.Account(address, entry.sequence);
    },
    async simulateTransaction(transaction) {
      const result = await call("simulateTransaction", { transaction: transaction.toXDR() });
      result.result.retval = StellarSdk.xdr.ScVal.fromXDR(result.result.retval, "base64");
      return result;
    },
    async prepareTransaction(transaction) {
      await call("simulateTransaction", { transaction: transaction.toXDR() });
      return transaction;
    },
    async sendTransaction(transaction) { return call("sendTransaction", { transaction: transaction.toXDR() }); },
    async getTransaction(hash) { return call("getTransaction", { hash }); },
  };
}
