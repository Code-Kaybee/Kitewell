import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import * as StellarSdk from "@stellar/stellar-sdk";
import {
  CONTRACT_ERROR_TABLES,
  decodeSorobanFailure,
  decodedSorobanError,
} from "./sorobanErrorDecode";
import { describeContractError } from "./kitewellClient";

const CONTRACT_PATH = fileURLToPath(
  new URL("../../contracts/kitewell/src/lib.rs", import.meta.url)
);
const OUTER = "CCWLNS5HECRJ2GM3Q6JZZDV334ZXYO6EKZLFPLQRXO6SUDAKMS4U3E3X";
const INNER = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

function symbol(value) {
  return StellarSdk.nativeToScVal(value, { type: "symbol" });
}

function contractError(code) {
  return StellarSdk.xdr.ScVal.scvError(
    StellarSdk.xdr.ScError.sceContract(code)
  );
}

function diagnostic(contractId, topics, data, successful = false) {
  return {
    inSuccessfulContractCall: successful,
    event: {
      contractId,
      topic: topics,
      value: data ?? StellarSdk.xdr.ScVal.scvVoid(),
    },
  };
}

/** A real `xdr.DiagnosticEvent`, round-tripped through XDR like an RPC reply. */
function xdrDiagnostic(contractId, topics, data, successful = false) {
  const { xdr } = StellarSdk;
  const event = new xdr.DiagnosticEvent({
    inSuccessfulContractCall: successful,
    event: new xdr.ContractEvent({
      ext: new xdr.ExtensionPoint(0),
      contractId: contractId ? StellarSdk.StrKey.decodeContract(contractId) : null,
      type: xdr.ContractEventType.diagnostic(),
      body: new xdr.ContractEventBody(
        0,
        new xdr.ContractEventV0({ topics, data: data ?? xdr.ScVal.scvVoid() })
      ),
    }),
  });
  return xdr.DiagnosticEvent.fromXDR(event.toXDR());
}

function contractBytes(contractId) {
  return StellarSdk.xdr.ScVal.scvBytes(StellarSdk.StrKey.decodeContract(contractId));
}

function trappedResultXdr() {
  const failed = StellarSdk.xdr.OperationResult.opInner(
    StellarSdk.xdr.OperationResultTr.invokeHostFunction(
      StellarSdk.xdr.InvokeHostFunctionResult.invokeHostFunctionTrapped()
    )
  );
  return new StellarSdk.xdr.TransactionResult({
    feeCharged: StellarSdk.xdr.Int64.fromString("100"),
    result: StellarSdk.xdr.TransactionResultResult.txFailed([failed]),
    ext: new StellarSdk.xdr.TransactionResultExt(0),
  }).toXDR("base64");
}

describe("decodeSorobanFailure", () => {
  it("maps a contract error simulation string", () => {
    const decoded = decodeSorobanFailure(
      "HostError: Error(Contract, #4)"
    );
    expect(decoded).toMatchObject({
      category: "contract",
      code: 4,
      message: CONTRACT_ERROR_TABLES.kitewell[4].message,
    });
  });

  it("classifies a missing authorization", () => {
    expect(
      decodeSorobanFailure("HostError: Error(Auth, InvalidAction)")
    ).toMatchObject({ category: "auth", code: null });
  });

  it("distinguishes a simulation budget failure from an applied one", () => {
    expect(
      decodeSorobanFailure({
        error: "HostError: Error(Budget, ExceededLimit)",
        phase: "simulate",
      }).message
    ).toBe("The simulation exceeded the resource budget.");
    expect(
      decodeSorobanFailure({
        error: "HostError: Error(Budget, ExceededLimit)",
        phase: "confirm",
      }).message
    ).toBe("The contract call exceeded its resource budget while it was applied.");
  });

  it("classifies a storage failure", () => {
    expect(
      decodeSorobanFailure("HostError: Error(Storage, MissingValue)")
    ).toMatchObject({ category: "storage" });
  });

  it("classifies an archived ledger entry", () => {
    expect(
      decodeSorobanFailure(
        "trying to get archived entry; restore the entry before invoking"
      )
    ).toMatchObject({ category: "archived" });
  });

  it("classifies an unknown host failure", () => {
    expect(decodeSorobanFailure("HostError: Error(Context, InvalidAction)")).toMatchObject({
      category: "host",
    });
  });

  it("reads the innermost contract error from diagnostic events", () => {
    const decoded = decodeSorobanFailure({
      status: "FAILED",
      diagnosticEvents: [
        diagnostic(OUTER, [symbol("fn_call"), symbol("register")], symbol("register")),
        diagnostic(INNER, [symbol("fn_call"), symbol("transfer")], symbol("transfer")),
        diagnostic(INNER, [symbol("error"), contractError(6)], contractError(6)),
        diagnostic(INNER, [symbol("fn_return")], StellarSdk.xdr.ScVal.scvVoid()),
        diagnostic(OUTER, [symbol("fn_return")], StellarSdk.xdr.ScVal.scvVoid()),
      ],
    });

    expect(decoded).toMatchObject({
      category: "contract",
      code: 6,
      contractId: INNER,
      functionName: "transfer",
      message: CONTRACT_ERROR_TABLES.kitewell[6].message,
    });
    expect(decoded.diagnostics).toHaveLength(5);
    expect(decoded.diagnostics[2].topics[0]).toBe("error");
  });

  it("reads the innermost contract error from real XDR diagnostic events", () => {
    const decoded = decodeSorobanFailure({
      status: "FAILED",
      diagnosticEvents: [
        xdrDiagnostic(null, [symbol("fn_call"), contractBytes(OUTER), symbol("register")]),
        xdrDiagnostic(OUTER, [symbol("fn_call"), contractBytes(INNER), symbol("transfer")]),
        xdrDiagnostic(INNER, [symbol("error"), contractError(6)], StellarSdk.xdr.ScVal.scvString("failing")),
        xdrDiagnostic(INNER, [symbol("fn_return"), symbol("transfer")]),
      ],
    });

    expect(decoded).toMatchObject({
      category: "contract",
      code: 6,
      contractId: INNER,
      functionName: "transfer",
      message: CONTRACT_ERROR_TABLES.kitewell[6].message,
    });
    expect(decoded.diagnostics[2].inSuccessfulContractCall).toBe(false);
  });

  it("does not read a host error event as a contract code", () => {
    const hostError = StellarSdk.xdr.ScVal.scvError(
      StellarSdk.xdr.ScError.sceBudget(StellarSdk.xdr.ScErrorCode.scecExceededLimit())
    );
    const decoded = decodeSorobanFailure({
      status: "FAILED",
      diagnosticEvents: [xdrDiagnostic(INNER, [symbol("error"), hostError])],
    });
    expect(decoded.code).toBeNull();
    expect(decoded.category).not.toBe("contract");
  });

  it("falls back to the result XDR when diagnostics are absent", () => {
    const decoded = decodeSorobanFailure({
      status: "FAILED",
      resultXdr: trappedResultXdr(),
    });
    expect(decoded.category).toBe("host");
    expect(decoded.message).toMatch(/trap/i);
    expect(decoded.diagnostics).toEqual([]);
  });

  it("names a contract code this build has no message for", () => {
    expect(decodeSorobanFailure("Error(Contract, #99)")).toMatchObject({
      category: "contract",
      code: 99,
      message: "The contract failed with error code 99.",
    });
  });

  it("survives malformed result XDR", () => {
    expect(
      decodeSorobanFailure({ status: "FAILED", resultXdr: "%%%%" })
    ).toMatchObject({
      category: "host",
      message: "The transaction result could not be read.",
    });
  });

  it("describes a trap with no error value", () => {
    expect(decodeSorobanFailure("HostError: VM call trapped: Unreachable")).toMatchObject({
      category: "host",
      code: null,
      message: "The contract trapped before returning an error value.",
    });
  });
});

describe("Kitewell error table", () => {
  it("matches the Error enum in the Rust contract", () => {
    const source = readFileSync(CONTRACT_PATH, "utf8");
    const enumBody = source.match(/pub enum Error \{([\s\S]*?)\}/)?.[1] || "";
    const variants = [...enumBody.matchAll(/(\w+)\s*=\s*(\d+)/g)].map((match) => ({
      name: match[1],
      code: Number(match[2]),
    }));

    expect(variants.length).toBeGreaterThan(0);
    expect(Object.keys(CONTRACT_ERROR_TABLES.kitewell).map(Number).sort((a, b) => a - b)).toEqual(
      variants.map((variant) => variant.code)
    );
    for (const variant of variants) {
      expect(CONTRACT_ERROR_TABLES.kitewell[variant.code].name).toBe(variant.name);
    }
  });
});

describe("describeContractError", () => {
  it("returns the decoded sentence", () => {
    expect(describeContractError(new Error("HostError: Error(Contract, #1)"))).toBe(
      CONTRACT_ERROR_TABLES.kitewell[1].message
    );
  });
});

describe("decodedSorobanError", () => {
  it("attaches the decoded value to the thrown error", () => {
    const error = decodedSorobanError(new Error("Error(Contract, #3)"), {
      phase: "simulate",
    });
    expect(error.decoded.category).toBe("contract");
    expect(error.decoded.code).toBe(3);
    expect(error.message).toBe(CONTRACT_ERROR_TABLES.kitewell[3].message);
  });
});
