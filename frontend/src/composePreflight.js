import { parseXlmToStroops } from "./accountReserve";

const NATIVE = "XLM";
const MAX_AMOUNT = (1n << 63n) - 1n;
const amount = value => parseXlmToStroops(value ?? "0");

function assetKey(asset) {
  return asset.isNative() ? NATIVE : `${asset.code}:${asset.issuer}`;
}

function model(record) {
  const balances = new Map(record.balances.map(line => [
    line.asset_type === "native" ? NATIVE : `${line.asset_code}:${line.asset_issuer}`,
    {
      amount: amount(line.balance),
      limit: line.limit === undefined ? MAX_AMOUNT : amount(line.limit),
      buying: amount(line.buying_liabilities),
      selling: amount(line.selling_liabilities),
      authorized: line.is_authorized !== false,
      sponsor: line.sponsor,
    },
  ]));
  return {
    balances,
    data: new Set(Object.keys(record.data_attr ?? {})),
    subentries: BigInt(record.subentry_count ?? 0),
    sponsoring: BigInt(record.num_sponsoring ?? 0),
    sponsored: BigInt(record.num_sponsored ?? 0),
    authRequired: record.flags?.auth_required === true,
    signerCount: (record.signers ?? []).filter(signer => signer.key !== record.account_id).length,
    immutable: record.flags?.auth_immutable === true,
  };
}

function nativeAvailable(account, reserve, extraEntries = 0n) {
  const native = account.balances.get(NATIVE);
  const units = 2n + account.subentries + account.sponsoring - account.sponsored + extraEntries;
  return native.amount - native.selling - reserve * units;
}

function debit(account, address, asset, quantity, reserve) {
  if (asset.issuer === address) return null;
  const line = account.balances.get(assetKey(asset));
  if (!line) return "op_src_no_trust";
  if (!line.authorized) return "op_src_not_authorized";
  const available = asset.isNative() ? nativeAvailable(account, reserve) : line.amount - line.selling;
  return available < quantity ? "op_underfunded" : null;
}

function credit(account, address, asset, quantity) {
  if (asset.issuer === address) return null;
  const line = account.balances.get(assetKey(asset));
  if (!line) return "op_no_trust";
  if (!line.authorized) return "op_not_authorized";
  return line.amount + line.buying + quantity > line.limit ? "op_line_full" : null;
}

function transfer(source, sourceId, destination, destinationId, asset, quantity) {
  if (asset.issuer !== sourceId) source.balances.get(assetKey(asset)).amount -= quantity;
  if (asset.issuer !== destinationId) destination.balances.get(assetKey(asset)).amount += quantity;
}

const messages = {
  tx_insufficient_balance: "The fee would leave the source below its reserve or selling liabilities.",
  op_malformed: "Merge destination must differ from its source.",
  op_no_source_account: "The operation source account does not exist.",
  op_no_destination: "The destination account does not exist.",
  op_src_no_trust: "The source is missing the asset trustline.",
  op_no_trust: "The destination is missing the asset trustline.",
  op_src_not_authorized: "The source trustline cannot send this asset.",
  op_not_authorized: "The destination trustline cannot receive this asset.",
  op_underfunded: "The spendable balance is too low after reserves and selling liabilities.",
  op_line_full: "The destination would exceed its trustline limit after buying liabilities.",
  op_low_reserve: "The operation requires more XLM for reserves.",
  op_already_exists: "The destination account already exists.",
  op_no_issuer: "The asset issuer account does not exist.",
  op_invalid_limit: "The new trustline limit is below the current balance and buying liabilities, or removal would leave a balance or liability.",
  op_self_not_allowed: "An issuer cannot create a trustline to its own asset.",
  op_has_sub_entries: "Merge requires removing non-signer subentries first.",
  op_is_sponsor: "The account still sponsors ledger entries.",
  op_immutable_set: "An immutable account cannot be merged.",
  op_name_not_found: "The data entry does not exist.",
  op_dest_full: "The destination cannot receive the account's native balance.",
};

function blocker(index, code) {
  return { index, severity: "blocker", code, message: messages[code] ?? code };
}

/** Projects supported classic operations in transaction order using exact stroop values. */
export function checkComposedOperations({ operations, accounts, source, baseReserve, fee, nativeAsset }) {
  const state = new Map([...accounts].filter(([, entry]) => entry).map(([id, entry]) => [id, model(entry)]));
  const reserve = BigInt(baseReserve);
  const feeSource = state.get(source);
  if (!feeSource) return [blocker(-1, "op_no_source_account")];
  if (nativeAvailable(feeSource, reserve) < BigInt(fee)) return [blocker(-1, "tx_insufficient_balance")];
  feeSource.balances.get(NATIVE).amount -= BigInt(fee);
  const findings = [];

  for (const [index, operation] of operations.entries()) {
    const sourceId = operation.source ?? source;
    const account = state.get(sourceId);
    const destination = state.get(operation.destination);
    const fail = code => findings.push(blocker(index, code));
    const warn = (code, message) => findings.push({ index, severity: "warning", code, message });
    if (!account) {
      fail("op_no_source_account");
      continue;
    }
    if (operation.type === "payment") {
      const { asset, destination: destinationId } = operation;
      const quantity = amount(operation.amount);
      if (!destination) {
        fail("op_no_destination");
        continue;
      }
      const problem = debit(account, sourceId, asset, quantity, reserve)
        ?? (destinationId === sourceId ? null : credit(destination, destinationId, asset, quantity));
      if (problem) fail(problem);
      else transfer(account, sourceId, destination, destinationId, asset, quantity);
    } else if (operation.type === "createAccount") {
      const quantity = amount(operation.startingBalance);
      if (destination) fail("op_already_exists");
      else if (quantity < 2n * reserve) fail("op_low_reserve");
      else if (nativeAvailable(account, reserve) < quantity) fail("op_underfunded");
      else {
        account.balances.get(NATIVE).amount -= quantity;
        state.set(operation.destination, model({
          balances: [{ asset_type: "native", balance: operation.startingBalance }],
        }));
      }
    } else if (operation.type === "changeTrust") {
      const asset = operation.line;
      const limit = amount(operation.limit);
      const key = assetKey(asset);
      const existing = account.balances.get(key);
      const issuer = state.get(asset.issuer);
      if (asset.issuer === sourceId) fail("op_self_not_allowed");
      else if (!existing && !issuer) fail("op_no_issuer");
      else if (existing && (limit < existing.amount + existing.buying || (limit === 0n && existing.selling > 0n))) fail("op_invalid_limit");
      else if (limit === 0n) {
        if (existing) {
          account.balances.delete(key);
          account.subentries -= 1n;
          if (existing.sponsor) {
            account.sponsored -= 1n;
            const sponsor = state.get(existing.sponsor);
            if (sponsor) sponsor.sponsoring -= 1n;
          }
        } else {
          fail("op_invalid_limit");
        }
      } else if (existing) existing.limit = limit;
      else if (nativeAvailable(account, reserve, 1n) < 0n) fail("op_low_reserve");
      else {
        account.subentries += 1n;
        account.balances.set(key, { amount: 0n, buying: 0n, selling: 0n, limit, authorized: !issuer.authRequired });
      }
    } else if (operation.type === "manageData") {
      const exists = account.data.has(operation.name);
      if (operation.value === null) {
        if (!exists) fail("op_name_not_found");
        else {
          account.data.delete(operation.name);
          if (account.sponsored === 0n) account.subentries -= 1n;
          else warn("reserve_release_unknown", "Horizon does not identify the data entry sponsor. No freed reserve is assumed.");
        }
      } else if (!exists) {
        if (nativeAvailable(account, reserve, 1n) < 0n) fail("op_low_reserve");
        else {
          account.subentries += 1n;
          account.data.add(operation.name);
        }
      }
    } else if (operation.type === "manageSellOffer") {
      const { selling, buying } = operation;
      const quantity = amount(operation.amount);
      const { n, d } = operation.priceRatio;
      const proceeds = (quantity * n + d - 1n) / d;
      const problem = debit(account, sourceId, selling, quantity, reserve)
        ?? credit(account, sourceId, buying, proceeds);
      if (problem) fail(problem);
      else if (nativeAvailable(account, reserve, 1n) < (selling.isNative() ? quantity : 0n)) fail("op_low_reserve");
      else {
        account.subentries += 1n;
        if (selling.issuer !== sourceId) account.balances.get(assetKey(selling)).selling += quantity;
        if (buying.issuer !== sourceId) account.balances.get(assetKey(buying)).buying += proceeds;
        warn("order_book_not_simulated", "Later operations assume the offer remains open. The ledger may fill it immediately.");
      }
    } else if (operation.type === "createClaimableBalance") {
      const quantity = amount(operation.amount);
      const problem = debit(account, sourceId, operation.asset, quantity, reserve);
      if (problem) fail(problem);
      else if (nativeAvailable(account, reserve, BigInt(operation.claimants.length)) < (operation.asset.isNative() ? quantity : 0n)) fail("op_low_reserve");
      else {
        account.sponsoring += BigInt(operation.claimants.length);
        if (operation.asset.issuer !== sourceId) account.balances.get(assetKey(operation.asset)).amount -= quantity;
      }
    } else if (operation.type === "accountMerge") {
      const quantity = account.balances.get(NATIVE).amount;
      if (!destination) fail("op_no_destination");
      else if (operation.destination === sourceId) fail("op_malformed");
      else if (account.immutable) fail("op_immutable_set");
      else if (account.subentries > BigInt(account.signerCount)) fail("op_has_sub_entries");
      else if (account.sponsoring > 0n) fail("op_is_sponsor");
      else if (credit(destination, operation.destination, nativeAsset, quantity)) fail("op_dest_full");
      else {
        transfer(account, sourceId, destination, operation.destination, nativeAsset, quantity);
        state.delete(sourceId);
      }
    } else {
      warn("operation_not_modeled", "This operation has no local ledger rule.");
    }
  }
  return findings;
}
