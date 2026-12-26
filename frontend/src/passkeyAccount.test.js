import { createHash, generateKeyPairSync, sign as ecSign, verify } from "node:crypto";
import * as StellarSdk from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  createPasskey,
  derToCompactSignature,
  signPasskeyEntries,
  signPayload,
} from "./passkeyAccount";

const ORDER = 0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551n;
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const base64url = (bytes) => Buffer.from(bytes).toString("base64url");

/** What an authenticator returns from `navigator.credentials.get`. */
function authenticator({ challenge } = {}) {
  return {
    async get({ publicKey: options }) {
      const authenticatorData = Buffer.alloc(37);
      authenticatorData[32] = 0x05;
      const clientDataJSON = Buffer.from(JSON.stringify({
        type: "webauthn.get",
        challenge: challenge ?? base64url(options.challenge),
        origin: "http://localhost",
      }));
      const signed = Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]);
      return { response: { authenticatorData, clientDataJSON, signature: ecSign("sha256", signed, privateKey) } };
    },
  };
}

const fields = (scVal) => Object.fromEntries(scVal.map().map((entry) => [entry.key().sym().toString(), entry.val().bytes()]));

describe("passkey signing", () => {
  it("returns the contract's signature struct, with a low-S signature that verifies", async () => {
    const payload = createHash("sha256").update("payload").digest();
    // ECDSA picks a random nonce, so both halves of s turn up over several tries.
    for (let i = 0; i < 16; i += 1) {
      const result = fields(await signPayload(payload, { credentials: authenticator() }));
      expect(Object.keys(result)).toEqual(["authenticator_data", "client_data_json", "signature"]);
      expect(BigInt(`0x${result.signature.subarray(32).toString("hex")}`) <= ORDER / 2n).toBe(true);
      const signed = Buffer.concat([result.authenticator_data, createHash("sha256").update(result.client_data_json).digest()]);
      expect(verify("sha256", signed, { key: publicKey, dsaEncoding: "ieee-p1363" }, result.signature)).toBe(true);
    }
  });

  it("refuses an assertion over a different challenge", async () => {
    await expect(signPayload(Buffer.alloc(32, 1), { credentials: authenticator({ challenge: "AAAA" }) }))
      .rejects.toThrow(/something other than/);
  });

  it("says when the prompt was cancelled", async () => {
    const credentials = { get: async () => { throw Object.assign(new Error("no"), { name: "NotAllowedError" }); } };
    await expect(signPayload(Buffer.alloc(32), { credentials })).rejects.toThrow(/cancelled or timed out/);
  });

  it("refuses bytes that are not a DER signature", () => {
    expect(() => derToCompactSignature(Buffer.from([1, 2, 3]))).toThrow(/DER/);
  });
});

describe("createPasskey", () => {
  const credential = (spki, algorithm = -7) => ({
    create: async () => ({
      rawId: Buffer.from("id"),
      response: { getPublicKey: () => spki, getPublicKeyAlgorithm: () => algorithm },
    }),
  });

  it("returns the uncompressed point and the credential id", async () => {
    const spki = publicKey.export({ type: "spki", format: "der" });
    const created = await createPasskey({ credentials: credential(spki) });
    expect(created.credentialId).toBe(base64url("id"));
    expect(Buffer.from(created.publicKey)).toEqual(spki.subarray(-65));
  });

  it("refuses another algorithm", async () => {
    await expect(createPasskey({ credentials: credential(Buffer.alloc(91), -257) })).rejects.toThrow(/P-256/);
  });
});

describe("signPasskeyEntries", () => {
  const passphrase = StellarSdk.Networks.TESTNET;
  const source = StellarSdk.Keypair.random().publicKey();
  const other = StellarSdk.Keypair.random().publicKey();
  const account = StellarSdk.StrKey.encodeContract(Buffer.alloc(32, 1));

  const entry = (address) => new StellarSdk.xdr.SorobanAuthorizationEntry({
    credentials: StellarSdk.xdr.SorobanCredentials.sorobanCredentialsAddress(
      new StellarSdk.xdr.SorobanAddressCredentials({
        address: StellarSdk.Address.fromString(address).toScAddress(),
        nonce: StellarSdk.xdr.Int64.fromString("5"),
        signatureExpirationLedger: 0,
        signature: StellarSdk.xdr.ScVal.scvVoid(),
      })
    ),
    rootInvocation: new StellarSdk.xdr.SorobanAuthorizedInvocation({
      function: StellarSdk.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new StellarSdk.xdr.InvokeContractArgs({
          contractAddress: StellarSdk.Address.fromString(account).toScAddress(),
          functionName: "register",
          args: [],
        })
      ),
      subInvocations: [],
    }),
  });
  const options = (sign) => ({ account, source, networkPassphrase: passphrase, latestLedger: 1000, sign });

  it("signs the account's entry and leaves the source to its envelope", async () => {
    const seen = [];
    const [mine, payer] = await signPasskeyEntries([entry(account), entry(source)], options(async (payload) => {
      seen.push(payload);
      return StellarSdk.xdr.ScVal.scvU32(1);
    }));
    expect(seen).toHaveLength(1);
    expect(mine.credentials().value().signatureExpirationLedger()).toBe(1120);
    expect(mine.credentials().value().signature().u32()).toBe(1);
    expect(payer.credentials().switch().name).toBe("sorobanCredentialsSourceAccount");
  });

  it("refuses a third signer, and a call that never asks the account", async () => {
    const sign = async () => StellarSdk.xdr.ScVal.scvVoid();
    await expect(signPasskeyEntries([entry(other)], options(sign))).rejects.toThrow(/passkey cannot do/);
    await expect(signPasskeyEntries([], options(sign))).rejects.toThrow(/does not ask/);
  });
});
