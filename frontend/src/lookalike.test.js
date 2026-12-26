import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { buildMuxedAddress } from "./addressFormat.js";
import {
  VERY_SMALL_AMOUNT,
  addressBlocks,
  buildLookalikeIndex,
  classifyLookalikeRow,
  classifyLookalikeRows,
  collectKnownAddresses,
  counterpartyAddress,
  differingPositions,
  findLookalikeMatches,
  findResemblanceMatches,
  hasLookalikeMatch,
  isVerySmallAmount,
  lookalikeMarkerLabel,
} from "./lookalike.js";

function sharedPair(prefixLength = 2, suffixLength = 2) {
  const seen = new Map();
  for (let attempt = 0; attempt < 100000; attempt += 1) {
    const publicKey = Keypair.random().publicKey();
    const bucket = `${publicKey.slice(0, prefixLength)}|${publicKey.slice(-suffixLength)}`;
    const previous = seen.get(bucket);
    if (previous && previous !== publicKey) {
      return [previous, publicKey];
    }
    seen.set(bucket, publicKey);
  }
  throw new Error("Could not generate a prefix/suffix pair.");
}

function addressNotMatching(reference, prefixLength, suffixLength) {
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    const value = Keypair.random().publicKey();
    if (
      value.slice(0, prefixLength) !== reference.slice(0, prefixLength) ||
      value.slice(-suffixLength) !== reference.slice(-suffixLength)
    ) {
      return value;
    }
  }
  throw new Error("Could not find a non-matching address.");
}

const [knownAddress, lookalikeAddress] = sharedPair(2, 2);
const unrelatedAddress = addressNotMatching(knownAddress, 2, 2);
const ownAddress = Keypair.random().publicKey();
const contact = { address: knownAddress, label: "Alice" };
const lengths = { prefixLength: 2, suffixLength: 2 };

describe("look-alike address matching", () => {
  it("finds same prefix and suffix with a different full key", () => {
    expect(knownAddress).not.toBe(lookalikeAddress);
    expect(knownAddress.slice(0, 2)).toBe(lookalikeAddress.slice(0, 2));
    expect(knownAddress.slice(-2)).toBe(lookalikeAddress.slice(-2));

    const matches = findLookalikeMatches(lookalikeAddress, [contact], lengths);
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      address: knownAddress,
      baseAccount: knownAddress,
      label: "Alice",
      candidateBase: lookalikeAddress,
      prefixLength: 2,
      suffixLength: 2,
    });
    expect(findResemblanceMatches(lookalikeAddress, [contact], lengths)).toEqual(
      matches
    );
    expect(hasLookalikeMatch(lookalikeAddress, [contact], lengths)).toBe(true);
  });

  it("does not match the same key, a different prefix, or a different suffix", () => {
    expect(findLookalikeMatches(knownAddress, [contact], lengths)).toEqual([]);
    expect(findLookalikeMatches(unrelatedAddress, [contact], lengths)).toEqual(
      []
    );
    expect(
      findLookalikeMatches(lookalikeAddress, [contact], {
        prefixLength: 3,
        suffixLength: 5,
      })
    ).toEqual([]);
  });

  it("uses configurable lengths and keeps the index lookup linear", () => {
    const index = buildLookalikeIndex([contact], lengths);
    expect(index.size).toBe(1);
    expect(findLookalikeMatches(lookalikeAddress, index)).toHaveLength(1);

    const indexLengths = { prefixLength: 3, suffixLength: 3 };
    const known = [];
    for (let number = 0; number < 2000; number += 1) {
      const prefix = number.toString(36).toUpperCase().padStart(3, "0");
      const suffix = ((number * 17 + 5) % 46656).toString(36).toUpperCase().padStart(3, "0");
      known.push(`G${prefix}${"A".repeat(48)}${suffix}`);
    }
    const knownIndex = buildLookalikeIndex(known, indexLengths);
    expect(knownIndex.size).toBe(known.length);
    const matched = known[42];
    const candidate = `G${matched.slice(1, 4)}BBBB${matched.slice(-3)}`;
    const found = findLookalikeMatches(candidate, knownIndex);
    expect(found).toHaveLength(1);
    expect(found[0].address).toBe(matched);
    expect(knownIndex.buckets instanceof Map).toBe(true);
  });

  it("compares muxed addresses on their base account", () => {
    const muxedSameBase = buildMuxedAddress(knownAddress, "7");
    expect(
      findLookalikeMatches(muxedSameBase, [contact], lengths)
    ).toEqual([]);

    const muxedLookalike = buildMuxedAddress(lookalikeAddress, "9");
    const matches = findLookalikeMatches(muxedLookalike, [contact], lengths);
    expect(matches).toHaveLength(1);
    expect(matches[0].candidateBase).toBe(lookalikeAddress);
  });

  it("compares a federation contact on its resolved account", () => {
    const federation = {
      label: "Alice federation",
      address: "alice*example.org",
      kind: "federation",
      resolvedAddress: knownAddress,
    };
    const matches = findLookalikeMatches(lookalikeAddress, [federation], lengths);
    expect(matches).toHaveLength(1);
    expect(matches[0].baseAccount).toBe(knownAddress);
    expect(matches[0].kind).toBe("federation");
  });

  it("includes the user's own address in the known set", () => {
    const known = collectKnownAddresses({
      contacts: [contact],
      ownAddress,
      transactions: [
        { from: ownAddress, to: knownAddress, amount: "1" },
        { from: unrelatedAddress, to: ownAddress, amount: "1" },
      ],
      trades: [
        {
          base_account: ownAddress,
          counter_account: unrelatedAddress,
          base_amount: "1",
          counter_amount: "2",
        },
      ],
    });
    const bases = known.map((entry) => entry.baseAccount);
    expect(bases).toContain(ownAddress);
    expect(bases).toContain(knownAddress);
    expect(bases).toContain(unrelatedAddress);
    expect(new Set(bases).size).toBe(bases.length);
    expect(known.find((entry) => entry.baseAccount === ownAddress).source).toBe(
      "own"
    );

    expect(
      findLookalikeMatches(unrelatedAddress, [knownAddress], lengths)
    ).toEqual([]);
  });

  it("validates length options", () => {
    expect(() =>
      buildLookalikeIndex([], { prefixLength: -1, suffixLength: 2 })
    ).toThrow(/non-negative integer/);
    expect(() =>
      buildLookalikeIndex([], { prefixLength: 0, suffixLength: 0 })
    ).toThrow(/cannot both be 0/);
  });
});

describe("row markers", () => {
  const contacts = [contact];
  const index = buildLookalikeIndex(contacts, lengths);
  const historyFromOwn = {
    from: ownAddress,
    to: lookalikeAddress,
    amount: "0.0000001",
    transaction_hash: "a".repeat(64),
  };
  const historyIncoming = {
    from: lookalikeAddress,
    to: ownAddress,
    amount: "0.001",
    transaction_hash: "b".repeat(64),
  };

  it("marks history rows with a look-alike counterparty and tiny amount", () => {
    const flag = classifyLookalikeRow(historyFromOwn, index, {
      ownAddress,
    });
    expect(flag.marked).toBe(true);
    expect(flag.small).toBe(true);
    expect(flag.matches).toHaveLength(1);
    expect(flag.label).toMatch(/Look-alike/);
    expect(flag.label).toMatch(/resembles Alice/);
    expect(flag.accessibleLabel).toBe(flag.label);
    expect(lookalikeMarkerLabel(flag)).toBe(flag.label);
    expect(counterpartyAddress(historyFromOwn, ownAddress)).toBe(
      lookalikeAddress
    );
    expect(counterpartyAddress(historyIncoming, ownAddress)).toBe(
      lookalikeAddress
    );

    expect(
      classifyLookalikeRow({ ...historyFromOwn, amount: "5" }, index, {
        ownAddress,
      }).marked
    ).toBe(false);
    expect(
      classifyLookalikeRow({ ...historyFromOwn, to: knownAddress }, index, {
        ownAddress,
      }).marked
    ).toBe(false);
    expect(
      classifyLookalikeRow(
        { ...historyFromOwn, to: buildMuxedAddress(knownAddress, "4") },
        index,
        { ownAddress }
      ).marked
    ).toBe(false);
  });

  it("marks trade rows and classifies a list with one shared index", () => {
    const trade = {
      base_account: ownAddress,
      counter_account: lookalikeAddress,
      base_amount: "10",
      counter_amount: "0.0000001",
      ledger_close_time: "2026-12-24T00:00:00Z",
    };
    const flag = classifyLookalikeRow(trade, index, { ownAddress });
    expect(flag.marked).toBe(true);
    expect(flag.small).toBe(true);
    expect(counterpartyAddress(trade, ownAddress)).toBe(lookalikeAddress);

    const all = classifyLookalikeRows(
      [historyFromOwn, { ...historyFromOwn, amount: "5" }],
      contacts,
      { ...lengths, ownAddress }
    );
    expect(all.map((item) => item.marked)).toEqual([true, false]);
  });

  it("recognizes very small amounts and address comparison helpers", () => {
    expect(isVerySmallAmount("0.0000001")).toBe(true);
    expect(isVerySmallAmount("0.01")).toBe(true);
    expect(isVerySmallAmount(VERY_SMALL_AMOUNT)).toBe(true);
    expect(isVerySmallAmount("0.0100001")).toBe(false);
    expect(isVerySmallAmount("0")).toBe(false);
    expect(isVerySmallAmount("not a number")).toBe(false);

    const blocks = addressBlocks("GABCDEFGHIJKLMNOP", 4);
    expect(blocks).toEqual(["GABC", "DEFG", "HIJK", "LMNO", "P"]);
    expect(differingPositions("GABCD", "GABXD")).toEqual([3]);
    expect(differingPositions("GAB", "GAB")).toEqual([]);
  });
});
