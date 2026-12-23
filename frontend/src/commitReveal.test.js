import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  bytesToHex,
  computeCommitment,
  decodeCommitRevealBackup,
  encodeCommitRevealBackup,
  generateSalt,
} from "./commitReveal";

const nativeSubtleCrypto = globalThis.crypto?.subtle;

describe("commit reveal helpers", () => {
  it("hashes the exact UTF-8 concatenation with the known SHA-256 vector", async () => {
    expect(await computeCommitment("a", "bc"))
      .toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });

  it("matches the salt/value fixture used by the Soroban contract tests", async () => {
    expect(await computeCommitment("slt1", "abc"))
      .toBe("70ff6d5a1279f773a024f7f1f4dc59d427410b8c68b512cd9b6bdd9bd384090c");
  });

  it("hashes multibyte salt and value as UTF-8 without a separator", async () => {
    const encoder = new TextEncoder();
    const input = new Uint8Array([...encoder.encode("雪"), ...encoder.encode("☃")]);
    const expected = await crypto.subtle.digest("SHA-256", input);
    expect(await computeCommitment("雪", "☃")).toBe(bytesToHex(expected));
  });

  it("renders bytes as lowercase hexadecimal", () => {
    expect(bytesToHex(new Uint8Array([0, 15, 171, 255]))).toBe("000fabff");
    expect(bytesToHex(new Uint8Array([1, 2]).buffer)).toBe("0102");
    expect(() => bytesToHex([1, 2])).toThrow(/Uint8Array or ArrayBuffer/);
  });

  describe("salt generation", () => {
    let getRandomValues;

    beforeEach(() => {
      getRandomValues = vi.fn((bytes) => {
        bytes.set([0, 1, 254, 255]);
        return bytes;
      });
      vi.stubGlobal("crypto", { subtle: nativeSubtleCrypto, getRandomValues });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("uses secure random bytes and returns their hex display", () => {
      expect(generateSalt(4)).toBe("0001feff");
      expect(getRandomValues).toHaveBeenCalledOnce();
      expect(getRandomValues.mock.calls[0][0]).toHaveLength(4);
    });

    it("defaults to a 32-byte salt and rejects invalid sizes", () => {
      expect(generateSalt()).toHaveLength(64);
      expect(getRandomValues.mock.calls[0][0]).toHaveLength(32);
      expect(() => generateSalt(0)).toThrow(/between 1 and/);
      expect(() => generateSalt(1.5)).toThrow(/between 1 and/);
    });

    it("does not fall back to a non-cryptographic random source", () => {
      vi.stubGlobal("crypto", {});
      expect(() => generateSalt()).toThrow(/cryptographically secure/);
    });
  });

  describe("JSON backups", () => {
    const secrets = {
      contractId: "CCWLNS5HECRJ2GM3Q6JZZDV334ZXYO6EKZLFPLQRXO6SUDAKMS4U3E3X",
      salt: "00ff",
      slotId: "slot-1",
      value: "private 🪁 value",
      commitment: "",
    };

    beforeEach(async () => {
      secrets.commitment = await computeCommitment(secrets.salt, secrets.value);
    });

    it("encodes and decodes a commitment-validated backup", async () => {
      const encoded = await encodeCommitRevealBackup(secrets);
      expect(JSON.parse(encoded)).toMatchObject({
        format: "kitewell-commit-reveal",
        version: 1,
        contractId: secrets.contractId,
        salt: secrets.salt,
        slotId: secrets.slotId,
        value: secrets.value,
        commitment: secrets.commitment,
      });
      await expect(decodeCommitRevealBackup(encoded)).resolves.toEqual(secrets);
    });

    it("rejects malformed, unsupported, extra-field, and mismatched backups", async () => {
      await expect(decodeCommitRevealBackup("{")).rejects.toThrow(/valid JSON/);
      await expect(decodeCommitRevealBackup(JSON.stringify({}))).rejects.toThrow(/shape/);

      const valid = JSON.parse(await encodeCommitRevealBackup(secrets));
      await expect(decodeCommitRevealBackup(JSON.stringify({ ...valid, version: 2 })))
        .rejects.toThrow(/unsupported/);
      await expect(decodeCommitRevealBackup(JSON.stringify({ ...valid, extra: "data" })))
        .rejects.toThrow(/shape/);
      await expect(decodeCommitRevealBackup(JSON.stringify({ ...valid, value: "changed" })))
        .rejects.toThrow(/does not match/);
      await expect(encodeCommitRevealBackup({ ...secrets, commitment: "00" }))
        .rejects.toThrow(/exactly 32 bytes/);
    });
  });
});
