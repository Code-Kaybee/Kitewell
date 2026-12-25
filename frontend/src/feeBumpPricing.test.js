import * as StellarSdk from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  calculateFeeBumpPricing,
  isStuckTransaction,
  transactionFeeComponents,
} from "./feeBumpPricing";

const PASSPHRASE = StellarSdk.Networks.TESTNET;

function sorobanInner() {
  const source = StellarSdk.Keypair.random();
  const contract = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 1));
  return new StellarSdk.TransactionBuilder(
    new StellarSdk.Account(source.publicKey(), "1"),
    { fee: "100", networkPassphrase: PASSPHRASE }
  )
    .addOperation(
      StellarSdk.Operation.invokeContractFunction({
        contract,
        function: "run",
        args: [],
      })
    )
    .setTimeout(30)
    .setSorobanData(
      new StellarSdk.SorobanDataBuilder().setResourceFee("4321").build()
    )
    .build();
}

describe("calculateFeeBumpPricing", () => {
  it("computes the classic minimum across the inner operations and outer wrapper", () => {
    const pricing = calculateFeeBumpPricing({
      innerFee: "500",
      operationCount: 2,
    });

    expect(pricing).toMatchObject({
      minimumFeePerOperation: "250",
      minimumOuterFee: "750",
      recommendedFeePerOperation: "250",
      recommendedOuterFee: "750",
      resourceFee: "0",
    });
  });

  it("excludes Soroban resource fees from the rate and includes them in the total", () => {
    const inner = sorobanInner();
    const components = transactionFeeComponents(inner);
    const pricing = calculateFeeBumpPricing({
      ...components,
      operationCount: 1,
    });
    const feeBump = StellarSdk.TransactionBuilder.buildFeeBumpTransaction(
      StellarSdk.Keypair.random().publicKey(),
      pricing.minimumFeePerOperation,
      inner,
      PASSPHRASE
    );

    expect(components).toEqual({
      innerFee: "4421",
      inclusionFee: "100",
      resourceFee: "4321",
    });
    expect(pricing).toMatchObject({
      minimumFeePerOperation: "100",
      minimumOuterFee: "4521",
      resourceFee: "4321",
    });
    expect(feeBump.fee).toBe(pricing.minimumOuterFee);
  });

  it("uses the chosen fee-stat percentile when it exceeds the minimum", () => {
    const pricing = calculateFeeBumpPricing({
      innerFee: "0",
      operationCount: 1,
      feeStats: { p99: "800" },
    });

    expect(pricing).toMatchObject({
      minimumFeePerOperation: "100",
      recommendedFeePerOperation: "800",
      recommendedOuterFee: "1600",
      feeStatsAvailable: true,
    });
  });

  it("uses the current network base fee for its protocol floor", () => {
    const pricing = calculateFeeBumpPricing({
      innerFee: "0",
      operationCount: 2,
      feeStats: { p99: "150", baseFee: "220" },
    });

    expect(pricing).toMatchObject({
      minimumFeePerOperation: "220",
      recommendedFeePerOperation: "220",
      minimumOuterFee: "660",
    });
  });

  it("uses the protocol minimum when fee stats are unavailable and escalates a second bump", () => {
    const pricing = calculateFeeBumpPricing({
      innerFee: "0",
      operationCount: 1,
      previousFeePerOperation: "250",
    });

    expect(pricing).toMatchObject({
      minimumFeePerOperation: "251",
      recommendedFeePerOperation: "251",
      minimumOuterFee: "502",
      feeStatsAvailable: false,
    });
  });

  it("rejects a Soroban resource fee larger than the total inner fee", () => {
    expect(() =>
      calculateFeeBumpPricing({
        innerFee: "100",
        resourceFee: "101",
        operationCount: 1,
      })
    ).toThrow(/resource fee exceeds/i);
  });
});

describe("isStuckTransaction", () => {
  it("flags only pending submissions that passed the wait threshold", () => {
    const record = { state: "pending", createdAt: 1_000 };

    expect(isStuckTransaction(record, 30_999)).toBe(false);
    expect(isStuckTransaction(record, 31_000)).toBe(true);
    expect(isStuckTransaction({ ...record, state: "success" }, 31_000)).toBe(false);
  });
});
