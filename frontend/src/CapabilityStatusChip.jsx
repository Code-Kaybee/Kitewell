import { useEffect, useSyncExternalStore } from "react";
import { capabilities, networkMismatchReason } from "./capabilities";

const LABELS = {
  unknown: "Checking backend…",
  full: "Backend connected",
  partial: "Backend partial",
  offline: "Backend offline",
};

/**
 * Header chip for the centralized capability state (#831).
 *
 * The reason is exposed through `title` and `aria-label`, so it is available
 * to a pointer hover and to a keyboard focus without opening a panel.
 */
export default function CapabilityStatusChip({
  networkId,
  walletPassphrase,
  activePassphrase,
  probe = capabilities,
}) {
  const state = useSyncExternalStore(probe.subscribe, probe.getState, probe.getState);

  useEffect(() => {
    if (networkId) void probe.refresh({ networkId }).catch(() => {});
  }, [probe, networkId]);

  const mismatch = networkMismatchReason({
    backendNetworkId: state.networkId,
    requestedNetworkId: state.requestedNetworkId ?? networkId,
    supported: state.supported,
    walletPassphrase,
    activePassphrase,
  });
  const reason = mismatch || state.reason || LABELS[state.status] || "Backend status";
  const label = LABELS[state.status] ?? "Backend status";

  return (
    <span
      className={`capability-chip capability-chip--${state.status}`}
      role="status"
      tabIndex={0}
      title={reason}
      aria-label={`${label}. ${reason}`}
    >
      <span className="capability-chip__dot" aria-hidden="true" />
      {label}
    </span>
  );
}
