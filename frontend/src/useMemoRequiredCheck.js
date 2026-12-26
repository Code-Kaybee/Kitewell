import { useCallback, useEffect, useRef, useState } from "react";
import {
  checkMemoRequired,
  clearMemoRequiredCache,
  hasTransactionMemo,
  resolveCheckableDestination,
} from "./memoRequired";

/**
 * Manage SEP-29 `config.memo_required` checks for a form destination.
 *
 * - Runs automatically when a valid Stellar destination (G…, M…, or C…) is entered.
 * - Evicts the cached result for the previous destination whenever the destination
 *   changes, clears stale state immediately, and resets any no-memo confirmation.
 * - Exposes `verifyBeforeSign` to re-run a fresh Horizon check right before signing.
 */
export function useMemoRequiredCheck({
  destination = "",
  memoType = "text",
  memo = "",
  networkKey = "",
  networkContext = null,
  server = null,
  enabled = true,
} = {}) {
  const trimmed = typeof destination === "string" ? destination.trim() : "";
  const target = resolveCheckableDestination(trimmed);
  const isCheckable =
    Boolean(enabled) &&
    (target.kind === "account" || target.kind === "contract");
  const scopeKey = `${networkKey}|${trimmed}`;

  const [state, setState] = useState({
    scopeKey: "",
    check: null,
    checking: false,
  });
  const [confirmation, setConfirmation] = useState({
    scopeKey: "",
    confirmed: false,
  });
  const [lastScopeKey, setLastScopeKey] = useState(scopeKey);

  if (lastScopeKey !== scopeKey) {
    setLastScopeKey(scopeKey);
    if (confirmation.confirmed || confirmation.scopeKey) {
      setConfirmation({ scopeKey: "", confirmed: false });
    }
  }

  const check = state.scopeKey === scopeKey ? state.check : null;
  const checking =
    isCheckable && (state.scopeKey !== scopeKey || state.checking);
  const confirmedWithoutMemo =
    confirmation.scopeKey === scopeKey && confirmation.confirmed;
  const memoSet = hasTransactionMemo(memoType, memo);
  const isBlocked = Boolean(
    check?.memoRequired === true && !memoSet && !confirmedWithoutMemo
  );

  const setConfirmedWithoutMemo = useCallback(
    (next) => {
      setConfirmation({ scopeKey, confirmed: Boolean(next) });
    },
    [scopeKey]
  );

  const previousRef = useRef({ destination: "", server: null, networkContext: null });

  useEffect(() => {
    const prev = previousRef.current;
    if (prev.destination && prev.destination !== trimmed) {
      clearMemoRequiredCache(prev.destination, {
        server: prev.server,
        networkContext: prev.networkContext,
      });
    }
    previousRef.current = { destination: trimmed, server, networkContext };

    if (!isCheckable) return undefined;

    let cancelled = false;
    checkMemoRequired(trimmed, { server, networkContext }).then((result) => {
      if (cancelled) return;
      setState({ scopeKey, check: result, checking: false });
    });

    return () => {
      cancelled = true;
    };
  }, [scopeKey, trimmed, isCheckable, server, networkContext]);

  const verifyBeforeSign = useCallback(
    async ({
      destinationOverride = null,
      memoTypeOverride = null,
      memoOverride = null,
    } = {}) => {
      const targetDest =
        typeof destinationOverride === "string"
          ? destinationOverride.trim()
          : trimmed;
      const targetScope = `${networkKey}|${targetDest}`;
      const effectiveMemoSet =
        memoTypeOverride !== null || memoOverride !== null
          ? hasTransactionMemo(
              memoTypeOverride ?? memoType,
              memoOverride ?? memo
            )
          : memoSet;

      const resolved = resolveCheckableDestination(targetDest);
      if (resolved.kind !== "account" && resolved.kind !== "contract") {
        return { allowed: true, check: null };
      }

      const fresh = await checkMemoRequired(targetDest, {
        server,
        networkContext,
        bypassCache: true,
      });
      setState({ scopeKey: targetScope, check: fresh, checking: false });

      const effectiveConfirmed =
        confirmation.scopeKey === targetScope && confirmation.confirmed;
      const allowed = !(
        fresh.memoRequired === true &&
        !effectiveMemoSet &&
        !effectiveConfirmed
      );
      return { allowed, check: fresh };
    },
    [trimmed, networkKey, networkContext, memoType, memo, memoSet, server, confirmation]
  );

  return {
    check,
    status: checking ? "checking" : (check?.status ?? "idle"),
    checking,
    hasMemo: memoSet,
    confirmedWithoutMemo,
    setConfirmedWithoutMemo,
    isBlocked,
    verifyBeforeSign,
  };
}
