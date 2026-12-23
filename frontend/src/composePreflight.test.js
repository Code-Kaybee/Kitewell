import { describe, expect, it } from "vitest";
import { Asset } from "@stellar/stellar-sdk";
import { checkComposedOperations } from "./composePreflight";

const issuer = "GISSUER";
const native = Asset.native();
const creditAsset = { code: "USD", issuer, isNative: () => false };
const nativeLine = balance => ({ asset_type: "native", balance });
const trust = (balance, flags = {}) => ({
  asset_type: "credit_alphanum4", asset_code: "USD", asset_issuer: issuer, balance,
  limit: "100", is_authorized: true, ...flags,
});
const record = (balance = "20", lines = [], fields = {}) => ({
  balances: [nativeLine(balance), ...lines],
  subentry_count: lines.length,
  ...fields,
});
const payment = (destination, asset = native, amount = "1", source) => ({ type: "payment", destination, asset, amount, source });
const change = limit => ({ type: "changeTrust", line: creditAsset, limit });

function check(operations, { A = record(), B = record(), I = record(), fee = 100n } = {}) {
  return checkComposedOperations({
    source: "A", nativeAsset: native, fee, baseReserve: 5_000_000n,
    accounts: new Map([["A", A], ["B", B], [issuer, I]]),
    operations,
  });
}

describe("composer preflight", () => {
  it("uses the new trustline when the issuer pays into it later", () => {
    const issue = payment("A", creditAsset, "1", issuer);
    expect(check([issue])).toMatchObject([{ index: 0, code: "op_no_trust" }]);
    expect(check([change("20"), issue])).toEqual([]);
  });

  it("handles missing authorization, limits, liabilities and trustline removal", () => {
    const transfer = payment("B", creditAsset);
    const A = record("20", [trust("20")]);
    expect(check([transfer], { A, B: record("20", [trust("0", { is_authorized: false })]) })).toMatchObject([{ code: "op_not_authorized" }]);
    expect(check([transfer], { A, B: record("20", [trust("98", { buying_liabilities: "2" })]) })).toMatchObject([{ code: "op_line_full" }]);
    expect(check([transfer], { A: record("20", [trust("5", { selling_liabilities: "5" })]) })).toMatchObject([{ code: "op_underfunded" }]);
    expect(check([change("0")], { A })).toMatchObject([{ code: "op_invalid_limit" }]);
  });

  it("uses sponsorship and deducts fees before reserving account data", () => {
    const data = { type: "manageData", name: "invoice", value: "paid" };
    expect(check([data], { A: record("1.001", [], { subentry_count: 1, num_sponsored: 1 }) })).toMatchObject([{ code: "op_low_reserve" }]);
    expect(check([data], { A: record("1.501", [], { subentry_count: 1, num_sponsored: 1 }) })).toEqual([]);
    expect(check([data], { A: record("1") })).toMatchObject([{ index: -1, code: "tx_insufficient_balance" }]);
  });

  it("creates the destination before a later payment and rejects duplicate creation", () => {
    const create = { type: "createAccount", destination: "B", startingBalance: "1" };
    expect(check([create, payment("B"), create], { B: null })).toMatchObject([{ index: 2, code: "op_already_exists" }]);
    expect(check([{ ...create, startingBalance: "0.9" }], { B: null })).toMatchObject([{ code: "op_low_reserve" }]);
  });

  it("reserves liabilities for a standing offer and a later claimable balance", () => {
    const sell = { type: "manageSellOffer", selling: native, buying: creditAsset, amount: "5", priceRatio: { n: 1n, d: 1n } };
    const claim = { type: "createClaimableBalance", asset: native, amount: "4", claimants: [{}] };
    expect(check([sell, claim], { A: record("10", [trust("0")]) })).toMatchObject([
      { index: 0, severity: "warning", code: "order_book_not_simulated" },
      { index: 1, severity: "blocker", code: "op_underfunded" },
    ]);
  });

  it("blocks merge while subentries remain, then removes the merged account from the projection", () => {
    const merge = { type: "accountMerge", destination: "B" };
    expect(check([merge], { A: record("20", [trust("0")]) })).toMatchObject([{ code: "op_has_sub_entries" }]);
    expect(check([merge, payment("B")])).toMatchObject([{ index: 1, code: "op_no_source_account" }]);
  });
});
