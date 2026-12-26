import { fetchHealth, fetchNetworkInfo } from "./api";
import { capabilities } from "./capabilities";

/** Identifies a selected network. A custom network may reuse a preset passphrase. */
export const labNetworkKey = ({ id, passphrase }) => `${id}:${passphrase}`;

/** The selected network as the browser knows it, with no backend contract. */
function browserNetwork({ id, horizonUrl, friendbotUrl, explorerBase, rpcUrl, passphrase }) {
  return {
    network: id,
    horizonUrl,
    friendbotUrl,
    explorerBase,
    sorobanRpcUrl: rpcUrl,
    passphrase,
    contract: { kitewell: null, status: "not_deployed", wasmHash: null },
  };
}

/**
 * Backend health and the backend's configuration for the selected network. The
 * backend knows no custom network, and an unreachable backend must not hide
 * contracts deployed from this browser, so both fall back to the browser's own.
 */
export async function loadLabNetwork(selected) {
  // When the probe already knows the backend cannot serve this network, go
  // straight to the browser's own data instead of waiting for a failed fetch.
  const backendUsable = capabilities.can("network", { networkId: selected.id });
  const [health, network] = await Promise.allSettled([
    backendUsable ? fetchHealth() : Promise.reject(new Error("Backend offline.")),
    selected.id === "CUSTOM" || !backendUsable
      ? browserNetwork(selected)
      : fetchNetworkInfo(selected.id),
  ]);
  const failed = [health, network].find((result) => result.status === "rejected");
  // An answer for another network would lend its contract id to this one.
  const usable =
    network.status === "fulfilled" && network.value?.passphrase === selected.passphrase;
  return {
    health: health.status === "fulfilled" ? health.value : null,
    network: usable ? network.value : browserNetwork(selected),
    error: failed
      ? failed.reason?.message || "Backend offline. Start it with: npm run dev:backend"
      : usable
        ? null
        : "The backend answered for a different network.",
  };
}
