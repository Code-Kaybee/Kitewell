import { StrKey } from "@stellar/stellar-sdk";
import { SUPPORTED_NETWORKS } from "./networkConfig.js";

/** `KITEWELL_CONTRACT_ID`, from before ids were set per network. */
const LEGACY_VARIABLE = "KITEWELL_CONTRACT_ID";

function readId(env, name) {
  const id = typeof env[name] === "string" ? env[name].trim() : "";
  if (id === "") return null;
  if (!StrKey.isValidContract(id)) {
    throw new Error(`Invalid ${name} "${id}": expected a contract id (C…).`);
  }
  return id;
}

/**
 * The Kitewell contract id of every network, from `KITEWELL_CONTRACT_ID_<NETWORK>`.
 * `KITEWELL_CONTRACT_ID` still sets the server's default network; the variable
 * that names the network wins when both are set.
 *
 * @param {Record<string, string|undefined>} env
 * @param {string} defaultNetwork The server's own `NETWORK`.
 * @returns {Record<string, string|null>}
 * @throws {Error} Naming the variable whose value is not a contract id.
 */
export function resolveContractIds(env, defaultNetwork) {
  const legacy = readId(env, LEGACY_VARIABLE);
  return Object.fromEntries(
    SUPPORTED_NETWORKS.map((network) => {
      const name = `${LEGACY_VARIABLE}_${network}`;
      const id = readId(env, name);
      if (network !== defaultNetwork) return [network, id];
      if (id && legacy && id !== legacy) {
        console.warn(`${name} and ${LEGACY_VARIABLE} differ; using ${name}.`);
      }
      return [network, id ?? legacy];
    }),
  );
}
