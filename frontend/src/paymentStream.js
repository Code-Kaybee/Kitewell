import * as StellarSdk from "@stellar/stellar-sdk";
import { getActiveNetworkId, getNetworkById } from "./network";
import { mapTransactionFee, mapTransactionSources } from "./historyFee";
import { paymentMemoFields } from "./paymentMemo";
import { requireApiBase } from "./config";
import { capabilities } from "./capabilities";
import { createStreamManager } from "./streamManager";

/**
 * Stream payments for the connected account while the history tab is open.
 *
 * Horizon serves `/accounts/<id>/payments` as a Server-Sent Events stream, which
 * needs a browser `EventSource`; the transport and the account loader are
 * therefore injected so the rules below are testable in the Node test
 * environment. The direct Horizon path runs on the shared stream manager
 * (`./streamManager.js`, issue #770): reconnect with backoff, resume from the
 * last paging token, de-duplication and tab-visibility pause all come from
 * there. The backend gateway path still uses {@link openPaymentsStream}
 * directly, because its named `payment`/`ready` frames are not Horizon
 * records; when the gateway is unreachable the controller falls back to the
 * manager-backed Horizon stream. Records use exactly the fields
 * `getTransactions` in
 * `./stellar.js` already maps, so a streamed payment and a paged payment render
 * the same way.
 */

const PAYMENTS_PATH = "/payments";
const STREAM_LIMIT = 50;

/** Reasons the lab closes a stream, in the order the panel names them. */
export const PAYMENT_STREAM_REASONS = Object.freeze([
  "disconnect",
  "network-change",
  "tab-hidden",
]);

/**
 * Build the Horizon payments stream URL for an account.
 *
 * @param {string} horizonUrl Horizon root, e.g. `https://horizon-testnet.stellar.org`.
 * @param {string} publicKey Account to stream.
 * @param {object} [options]
 * @param {string} [options.cursor] Resume point; omit to start from now.
 * @param {number} [options.limit] Page size.
 * @returns {string} Stream URL.
 */
export function paymentsStreamUrl(horizonUrl, publicKey, { cursor, limit = STREAM_LIMIT } = {}) {
  if (typeof horizonUrl !== "string" || !horizonUrl.trim()) {
    throw new Error("There is no Horizon URL to stream payments from.");
  }
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Stellar account (G…) first.");
  }

  const url = new URL(
    `${horizonUrl.replace(/\/$/, "")}/accounts/${publicKey}${PAYMENTS_PATH}`
  );
  url.searchParams.set("limit", String(limit));
  // Embeds each payment's transaction record, the source of fee and operation count.
  url.searchParams.set("join", "transactions");
  if (cursor !== undefined && cursor !== null && String(cursor).trim()) {
    url.searchParams.set("cursor", String(cursor).trim());
  } else {
    // "now" starts the stream at the current ledger instead of replaying history.
    url.searchParams.set("cursor", "now");
  }
  return url.toString();
}

export function gatewayPaymentsStreamUrl(publicKey, networkId, { cursor } = {}) {
  if (!StellarSdk.StrKey.isValidEd25519PublicKey(publicKey)) {
    throw new Error("Connect a valid Stellar account (G…) first.");
  }
  const url = new URL(`${requireApiBase()}/api/stream/account/${publicKey}`);
  url.searchParams.set("network", networkId);
  url.searchParams.set("types", "payments");
  if (cursor) url.searchParams.set("cursor", cursor);
  return url.toString();
}

function backendReachable() {
  // The capability probe already knows whether the backend and stream route
  // are usable; asking /health again here would make a second, divergent
  // decision for the same request.
  return Promise.resolve(capabilities.can("stream", { networkId: getActiveNetworkId() }));
}

/**
 * Map a Horizon payment event to the fields the history list shows.
 *
 * @param {object} event One streamed record.
 * @returns {object|null} The list record, or null when the event is not a payment.
 */
export function mapStreamPayment(event) {
  if (!event || typeof event !== "object" || event.type !== "payment") return null;
  return {
    id: event.id,
    from: event.from,
    to: event.to,
    amount: event.amount,
    asset_type: event.asset_type,
    asset_code: event.asset_code || "XLM",
    transaction_hash: event.transaction_hash,
    created_at: event.created_at,
    ...mapTransactionFee(event.transaction),
    ...mapTransactionSources(event.transaction),
    ...paymentMemoFields(event.transaction),
  };
}

/** The key that says two events are the same payment. */
function streamKey(event) {
  const token = event?.paging_token ?? event?.id;
  return token === undefined || token === null ? null : String(token);
}

function oneLine(value) {
  if (typeof value !== "string") return "";
  return value.split("\n").map((line) => line.trim()).filter(Boolean).join(" ");
}

/**
 * Open a payments stream over an injected EventSource factory.
 *
 * @param {object} options
 * @param {string} options.url Stream URL from {@link paymentsStreamUrl}.
 * @param {(url: string) => object} [options.createEventSource] EventSource factory.
 * @param {(event: object) => void} [options.onRecord] Called per payment event.
 * @param {(error: object) => void} [options.onError] Called on a stream failure.
 * @param {() => void} [options.onClose] Called when the stream ends.
 * @returns {{ close: () => void }} Handle for the open stream.
 */
export function openPaymentsStream({
  url,
  createEventSource,
  onRecord,
  onError,
  onClose,
  onReady,
} = {}) {
  if (typeof url !== "string" || !url) {
    throw new Error("There is no payments stream URL to open.");
  }
  const factory =
    createEventSource ??
    ((target) => {
      if (typeof globalThis.EventSource !== "function") {
        throw new Error("This session cannot open an event stream.");
      }
      return new globalThis.EventSource(target);
    });

  const source = factory(url);
  if (!source || typeof source.addEventListener !== "function") {
    throw new Error("The payments stream transport is not usable.");
  }

  let open = true;
  source.addEventListener("message", (event) => {
    let payload;
    try {
      payload = JSON.parse(event?.data);
    } catch {
      onError?.(new Error("The payments stream sent an unreadable record."));
      return;
    }
    onRecord?.(payload);
  });
  source.addEventListener("payment", (event) => {
    try {
      const record = JSON.parse(event.data);
      if (!record || typeof record !== "object" || typeof record.id !== "string") throw new Error();
      onRecord?.({ ...record, type: "gateway-payment", paging_token: record.id });
    } catch {
      onError?.(new Error("The payments stream sent an unreadable record."));
    }
  });
  source.addEventListener("ready", () => onReady?.());
  source.addEventListener("replay-error", () => onError?.(new Error("The payments stream could not resume.")));
  source.addEventListener("slow-consumer", () => onError?.(new Error("The payments stream could not keep up.")));
  source.addEventListener("error", (event) => {
    onError?.(
      event?.error ?? new Error(oneLine(event?.message) || "The payments stream failed.")
    );
  });

  return {
    close() {
      if (!open) return false;
      open = false;
      if (typeof source.close === "function") source.close();
      onClose?.();
      return true;
    },
  };
}

function defaultHorizonUrlFor(networkId) {
  const network = getNetworkById(networkId);
  if (!network) throw new Error(`Unsupported network: ${networkId}`);
  return network.horizonUrl;
}

/**
 * Build the payments stream controller the history tab drives.
 *
 * Public behaviour and state names are the pre-#770 ones — status
 * `idle`/`open`/`error`/`closed`, the {@link PAYMENT_STREAM_REASONS} reasons,
 * records newest-first, `ingest`/`fail`/`start`/`stop`/`getRecords`/
 * `getState`/`isOpen` — but the direct Horizon stream now runs on the shared
 * stream manager, so a transient failure reconnects from the last paging
 * token instead of killing the stream:
 *
 * - manager `connecting`/`open` -> `open`
 * - manager `reconnecting` -> `error` with a failure naming the attempt;
 *   `failed` (backoff ceiling) -> `error`; {@link retry} clears it
 * - manager `paused` (tab hidden) -> `closed` with reason `tab-hidden`, and
 *   back to `open` when visible again, resuming from the last token. Note
 *   `isOpen()` stays true while paused: the session is alive, just suspended.
 * - manager `closed` from outside (account disconnect / cap eviction) ->
 *   `closed`, and the session is dropped so the next `start` reopens.
 *
 * The gateway path is unchanged: when the backend is reachable its named
 * frames are read through `openPaymentsStream`; if it is unreachable, or the
 * gateway connection fails, the controller falls back to the direct Horizon
 * stream on the manager.
 *
 * @param {object} options
 * @param {(config: object) => object} [options.openStream] Transport opener.
 *   Injected on its own (no `gatewayAvailable`, no `manager`) it remains the
 *   direct transport, which is the seam the unit tests drive; otherwise it is
 *   used only for the gateway frames.
 * @param {(networkId: string) => string} [options.horizonUrlFor] Network lookup.
 * @param {() => Promise<boolean>} [options.gatewayAvailable] Gateway probe.
 * @param {boolean} [options.gatewayEnabled=true] Set false to skip the
 *   gateway probe and open the direct Horizon stream immediately.
 * @param {object} [options.manager] Shared stream manager for the direct
 *   Horizon path; one is created per controller when omitted.
 * @param {(url: string) => object} [options.createEventSource] EventSource
 *   factory for a controller-owned manager.
 * @param {object|null} [options.visibilityTarget] Visibility target for a
 *   controller-owned manager; null disables visibility pausing.
 * @param {(records: object[], state: object) => void} [options.onChange] Render hook.
 * @returns {{ start: Function, stop: Function, ingest: Function, fail: Function,
 *   retry: Function, getRecords: Function, getState: Function, isOpen: Function }}
 */
export function createPaymentStreamController({
  openStream,
  horizonUrlFor = defaultHorizonUrlFor,
  gatewayAvailable,
  gatewayEnabled = true,
  manager,
  createEventSource,
  visibilityTarget,
  onChange,
} = {}) {
  const transport = openStream ?? openPaymentsStream;
  const useGateway = gatewayEnabled && (!openStream || gatewayAvailable !== undefined);
  // A bare injected transport is the tests' direct seam; every other direct
  // Horizon stream goes through the manager.
  const useManager = Boolean(manager) || !openStream;
  let ownedManager = null;
  const records = [];
  const seen = new Set();
  let handle = null; // gateway / injected-transport handle
  let subscription = null; // stream-manager subscription (direct Horizon)
  let session = null;
  let generation = 0;
  let state = { status: "idle", failure: null, reason: null, networkId: null, account: null };

  function directManager() {
    if (manager) return manager;
    ownedManager ??= createStreamManager({ createEventSource, visibilityTarget });
    return ownedManager;
  }

  function notify() {
    onChange?.([...records], { ...state });
  }

  function setState(patch) {
    state = { ...state, ...patch };
  }

  /** Add one streamed payment to the front, unless it is already shown. */
  function ingest(event) {
    const key = streamKey(event);
    if (key === null) {
      fail(new Error("The payments stream sent a record with no paging token."));
      return false;
    }
    if (seen.has(key)) return false;

    const record = event?.type === "gateway-payment"
      ? Object.fromEntries(Object.entries(event).filter(([field]) => field !== "type" && field !== "paging_token"))
      : mapStreamPayment(event);
    if (!record) return false;

    seen.add(key);
    records.unshift(record);
    // A record arriving proves the stream is live again after a failure.
    setState(session ? { status: "open", failure: null, reason: null } : { failure: null });
    notify();
    return true;
  }

  /** Keep the payments already loaded and show a one-line failure. */
  function fail(error) {
    setState({
      status: "error",
      failure: `Payments stream failed: ${oneLine(error?.message ?? error) || "no reason given."}`,
    });
    notify();
  }

  function closeCurrent() {
    if (subscription) {
      const current = subscription;
      subscription = null;
      return current.unsubscribe();
    }
    if (handle) {
      const current = handle;
      handle = null;
      return current.close();
    }
    return false;
  }

  /** Map a stream-manager state onto the controller's public state names. */
  function applyManagerState(currentGeneration, streamState) {
    if (generation !== currentGeneration) return;
    let patch;
    switch (streamState.status) {
      case "connecting":
      case "open":
        patch = { status: "open", failure: null, reason: null };
        break;
      case "reconnecting":
        patch = {
          status: "error",
          failure:
            `Payments stream failed: ${oneLine(streamState.error?.message) || "no reason given."}` +
            ` (reconnecting, attempt ${streamState.attempt})`,
        };
        break;
      case "failed":
        patch = {
          status: "error",
          failure: `Payments stream failed: ${oneLine(streamState.error?.message) || "no reason given."}`,
        };
        break;
      case "paused":
        patch = { status: "closed", failure: null, reason: "tab-hidden" };
        break;
      case "closed":
        // Closed from outside (disconnect / eviction): drop the session so
        // the next start reopens instead of reusing a dead stream.
        subscription = null;
        session = null;
        patch = {
          status: "closed",
          failure: null,
          reason: state.reason ?? "disconnect",
          networkId: null,
          account: null,
        };
        break;
      default:
        return;
    }
    if (Object.entries(patch).every(([field, value]) => state[field] === value)) return;
    setState(patch);
    notify();
  }

  function openDirect({ publicKey, networkId, horizonUrl, cursor, url, currentGeneration, callbacks }) {
    if (!useManager) {
      handle = transport({ url, ...callbacks });
      return;
    }
    subscription = directManager().subscribe(
      {
        horizonUrl,
        path: `/accounts/${publicKey}${PAYMENTS_PATH}`,
        query: { limit: STREAM_LIMIT, join: "transactions" },
        cursor,
        account: publicKey,
        networkId,
        essential: true,
      },
      {
        onRecord: (event) => { if (generation === currentGeneration) ingest(event); },
        onState: (streamState) => applyManagerState(currentGeneration, streamState),
      }
    );
  }

  function start({ publicKey, networkId = getActiveNetworkId(), cursor } = {}) {
    const sameSession = session && session.networkId === networkId && session.account === publicKey;
    if (sameSession && (handle || subscription)) {
      // The tab re-rendered while the same stream is already running.
      return { reused: true, ...session };
    }

    const horizonUrl = horizonUrlFor(networkId);
    const url = paymentsStreamUrl(horizonUrl, publicKey, { cursor });

    if (handle || subscription) {
      // Testnet to Futurenet (or a new account) closes the old stream first.
      closeCurrent();
    }

    const currentGeneration = ++generation;
    session = { networkId, account: publicKey, url };
    setState({ status: "open", failure: null, reason: null, networkId, account: publicKey });
    notify();

    const callbacks = {
      onRecord: (event) => { if (generation === currentGeneration) ingest(event); },
      onError: (error) => { if (generation === currentGeneration) fail(error); },
      onClose: () => {
        if (generation === currentGeneration && state.status === "open") {
          setState({ status: "closed", reason: state.reason });
        }
      },
    };
    const direct = { publicKey, networkId, horizonUrl, cursor, url, currentGeneration, callbacks };

    if (useGateway) {
      let cancelled = false;
      handle = { close() { cancelled = true; return true; } };
      void (async () => {
        let available;
        try { available = await (gatewayAvailable ?? backendReachable)(); }
        catch { available = false; }
        if (cancelled || generation !== currentGeneration) return;
        handle = null;
        if (!available) {
          try { openDirect(direct); } catch (error) { fail(error); }
          return;
        }
        const target = gatewayPaymentsStreamUrl(publicKey, networkId, { cursor });
        const fallback = () => {
          if (generation !== currentGeneration || subscription) return;
          if (handle) { handle.close(); handle = null; }
          try {
            openDirect(direct);
            session.url = url;
            // A paused (hidden-tab) subscription already reported itself.
            if (subscription?.getState().status !== "paused") {
              setState({ status: "open", failure: null, reason: null });
              notify();
            }
          } catch (error) { fail(error); }
        };
        try {
          let ready = false;
          let switched = false;
          const switchToDirect = () => {
            if (switched) return;
            switched = true;
            fallback();
          };
          handle = transport({ url: target, ...callbacks,
            onReady: () => { ready = true; },
            onError: (error) => {
              if (generation !== currentGeneration || switched) return;
              if (!ready) { switchToDirect(); return; }
              void (gatewayAvailable ?? backendReachable)().then((reachable) => {
                if (!reachable) switchToDirect();
                else fail(error);
              }).catch(() => switchToDirect());
            },
          });
          session.url = target;
        } catch {
          fallback();
        }
      })();
    } else {
      openDirect(direct);
    }
    return { reused: false, ...session };
  }

  /** Close the stream for one of {@link PAYMENT_STREAM_REASONS}. */
  function stop(reason = "disconnect") {
    if (!PAYMENT_STREAM_REASONS.includes(reason)) {
      throw new Error(`Unknown payments stream reason: ${reason}`);
    }
    const currentSubscription = subscription;
    const currentHandle = handle;
    const close = currentSubscription
      ? () => currentSubscription.unsubscribe()
      : currentHandle
        ? () => currentHandle.close()
        : null;
    generation++;
    subscription = null;
    handle = null;
    session = null;
    setState({ status: "closed", reason, networkId: null, account: null });
    const wasOpen = close ? close() : false;
    notify();
    return wasOpen;
  }

  /**
   * Manually retry the direct Horizon stream after it reported `error` at the
   * manager's backoff ceiling. Returns false on the gateway/transport path,
   * where `stop` + `start` is the reopen route.
   */
  function retry() {
    return subscription ? subscription.retry() : false;
  }

  return {
    start,
    stop,
    ingest,
    fail,
    retry,
    getRecords: () => [...records],
    getState: () => ({ ...state }),
    isOpen: () => handle !== null || subscription !== null,
  };
}
