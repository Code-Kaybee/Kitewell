import { describe, expect, it } from "vitest";
import { IDBFactory } from "fake-indexeddb";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { buildMuxedAddress } from "./addressFormat.js";
import { createPersistentStore } from "./persistentStore.js";
import {
  MAX_CONTACTS,
  contactNetworkKey,
  filterContacts,
  findDuplicateContact,
  findRelatedContacts,
  groupContactsByBase,
  normalizeContact,
  normalizeContacts,
} from "./contactValidation.js";
import {
  contactsForNetwork,
  contactsFromCsv,
  contactsFromJson,
  contactsToCsv,
  contactsToJson,
  deleteContact,
  importContactsFile,
  readContacts,
  resolvePickedContact,
  saveContact,
  updateContact,
  validateContactRows,
  withContactResolution,
} from "./contacts.js";

const now = Date.parse("2026-12-24T00:00:00Z");
const alice = Keypair.random().publicKey();
const bob = Keypair.random().publicKey();
const carol = Keypair.random().publicKey();
const contract = StrKey.encodeContract(new Uint8Array(32).fill(7));
const muxedAlice = buildMuxedAddress(alice, "7");
const secret = Keypair.random().secret();

describe("contact row validation", () => {
  it("accepts G, M, C, and resolved federation rows", () => {
    const account = normalizeContact({ label: "Alice", address: alice }, now);
    expect(account).toMatchObject({
      label: "Alice",
      address: alice,
      kind: "account",
      baseAccount: alice,
      muxedId: null,
      resolvedAddress: null,
      resolvedAt: null,
      memo: "",
      memoType: "text",
      note: "",
      createdAt: new Date(now).toISOString(),
      updatedAt: new Date(now).toISOString(),
    });

    const muxed = normalizeContact({ label: "Alice 7", address: muxedAlice }, now);
    expect(muxed).toMatchObject({
      kind: "muxed",
      baseAccount: alice,
      muxedId: "7",
    });

    const contractContact = normalizeContact(
      { label: "Pool", address: contract, note: "Liquidity pool" },
      now
    );
    expect(contractContact).toMatchObject({
      kind: "contract",
      baseAccount: contract,
    });

    const federation = normalizeContact(
      {
        label: "Alice federation",
        address: "alice*example.org",
        resolvedAddress: alice,
        resolvedAt: new Date(now - 1000).toISOString(),
      },
      now
    );
    expect(federation).toMatchObject({
      kind: "federation",
      baseAccount: alice,
      resolvedAddress: alice,
      resolvedAt: new Date(now - 1000).toISOString(),
    });
  });

  it("rejects bad addresses, mismatched fields, and unresolved federation", () => {
    expect(() => normalizeContact({ label: "Bad", address: "not-an-address" }, now)).toThrow(
      /Invalid contact address/
    );
    expect(() =>
      normalizeContact({ label: "Bad", address: muxedAlice, baseAccount: bob }, now)
    ).toThrow(/base account does not match/);
    expect(() =>
      normalizeContact({ label: "Bad", address: "alice*example.org" }, now)
    ).toThrow(/resolved account/);
    expect(() =>
      normalizeContact(
        {
          label: "Bad",
          address: "alice*example.org",
          resolvedAddress: alice,
        },
        now
      )
    ).toThrow(/resolution time/);
    expect(() =>
      normalizeContact({ label: "Bad", address: alice, surprise: true }, now)
    ).toThrow(/Invalid contact entry/);
  });

  it("refuses labels and notes shaped like secrets, matching the store rule", () => {
    expect(() =>
      normalizeContact({ label: secret, address: alice }, now)
    ).toThrow(/Sensitive data/);
    expect(() =>
      normalizeContact(
        { label: "Alice", address: alice, note: "token: abc123" },
        now
      )
    ).toThrow(/Sensitive data/);
    expect(() =>
      normalizeContact(
        { label: "Alice", address: alice, note: `seed ${secret}` },
        now
      )
    ).toThrow(/Sensitive data/);
  });

  it("applies memo rules for text, id, and hash memos", () => {
    expect(
      normalizeContact({ label: "Alice", address: alice, memoType: "id", memo: "42" }, now)
    ).toMatchObject({ memo: "42", memoType: "id" });
    expect(
      normalizeContact(
        { label: "Alice", address: alice, memoType: "hash", memo: "AB".repeat(32) },
        now
      )
    ).toMatchObject({ memo: "ab".repeat(32), memoType: "hash" });
    expect(() =>
      normalizeContact({ label: "Alice", address: alice, memoType: "id", memo: "abc" }, now)
    ).toThrow();
    expect(() =>
      normalizeContact({ label: "Alice", address: alice, memo: "x".repeat(29) }, now)
    ).toThrow();
  });
});

describe("muxed and base grouping", () => {
  const base = normalizeContact({ label: "Alice", address: alice }, now);
  const muxed = normalizeContact({ label: "Alice 7", address: muxedAlice }, now);
  const other = normalizeContact({ label: "Bob", address: bob }, now);

  it("groups a muxed id with its base as related", () => {
    const groups = groupContactsByBase([base, muxed, other]);
    expect(groups).toHaveLength(2);
    const aliceGroup = groups.find((group) => group.baseAccount === alice);
    expect(aliceGroup.related).toBe(true);
    expect(aliceGroup.contacts.map((contact) => contact.label)).toEqual([
      "Alice",
      "Alice 7",
    ]);
    expect(findRelatedContacts([base, muxed], muxed).map((item) => item.address)).toEqual([
      alice,
    ]);
    expect(findDuplicateContact([base, muxed], muxed)).toBeTruthy();
    expect(normalizeContacts([base, muxed], now)).toHaveLength(2);
    expect(() => normalizeContacts([base, base], now)).toThrow(/Duplicate contact/);
  });

  it("filters by label part or address prefix", () => {
    expect(filterContacts([base, muxed, other], "ali").map((item) => item.label)).toEqual([
      "Alice",
      "Alice 7",
    ]);
    expect(filterContacts([base, muxed, other], alice.slice(0, 12))).toHaveLength(1);
    expect(filterContacts([base, muxed, other], muxedAlice.slice(0, 12))).toHaveLength(1);
    expect(filterContacts([base, muxed, other], "nothing")).toHaveLength(0);
  });
});

describe("JSON and CSV export and import", () => {
  const good = normalizeContact(
    {
      label: "Alice",
      address: alice,
      memoType: "text",
      memo: "thanks",
      note: 'Line one, "quoted"\nLine two',
    },
    now
  );
  const muxed = normalizeContact(
    { label: "Alice 7", address: muxedAlice, memoType: "id", memo: "7" },
    now
  );

  it("round-trips CSV with commas, quotes, and newlines", () => {
    const csv = contactsToCsv([good, muxed], now);
    const parsed = contactsFromCsv(csv, { now });
    expect(parsed.rejected).toEqual([]);
    expect(parsed.accepted).toEqual([good, muxed]);
  });

  it("round-trips the JSON file format", () => {
    const json = contactsToJson([good], now);
    const parsed = contactsFromJson(json, { now });
    expect(parsed.rejected).toEqual([]);
    expect(parsed.accepted).toEqual([good]);
    expect(() => contactsFromJson('{"format":"kitewell-contacts","version":2,"contacts":[]}', { now })).toThrow(
      /version/
    );
  });

  it("lists rejected mixed rows with reasons for JSON and CSV", () => {
    const rows = [
      { label: "Good", address: alice },
      { label: "Bad", address: "nope" },
      { label: "Good again", address: alice },
      { label: "Leak", address: bob, note: `secret: ${secret}` },
    ];
    const jsonResult = contactsFromJson(JSON.stringify(rows), { now });
    expect(jsonResult.accepted).toHaveLength(1);
    expect(jsonResult.rejected).toHaveLength(3);
    expect(jsonResult.rejected.map((item) => item.reason)).toEqual([
      expect.stringMatching(/Invalid contact address/),
      expect.stringMatching(/Duplicate contact/),
      expect.stringMatching(/Sensitive data/),
    ]);

    const csv = [
      "label,address,memoType,memo,note",
      `Good,${alice},text,hello,ok`,
      "Bad,nope,text,,",
      `Good again,${alice},text,,`,
    ].join("\r\n");
    const csvResult = contactsFromCsv(csv, { now });
    expect(csvResult.accepted).toHaveLength(1);
    expect(csvResult.rejected).toHaveLength(2);
    expect(csvResult.rejected[0].line).toBe(3);
    expect(csvResult.rejected[0].reason).toMatch(/Invalid contact address/);
    expect(csvResult.rejected[1].reason).toMatch(/Duplicate contact/);
  });

  it("rejects existing duplicates and rows over the contact cap", () => {
    const existing = normalizeContacts([good], now);
    const result = validateContactRows(
      [
        { label: "Duplicate", address: alice },
        { label: "Bob", address: bob },
        { label: "Carol", address: carol },
      ],
      { now, existing, limit: 2 }
    );
    expect(result.accepted.map((item) => item.address)).toEqual([bob]);
    expect(result.rejected).toHaveLength(2);
    expect(result.rejected[0].reason).toMatch(/already exists/);
    expect(result.rejected[1].reason).toMatch(/limit reached/);
    expect(MAX_CONTACTS).toBe(500);
  });
});

describe("network scoping and contacts store", () => {
  it("keeps contacts in the network bucket and hides removed custom networks", async () => {
    const store = createPersistentStore({ indexedDB: new IDBFactory(), now: () => now });
    await store.open();
    const custom = {
      horizonUrl: "https://horizon.example",
      passphrase: "Example network",
    };
    const savedTestnet = await saveContact(
      "TESTNET",
      null,
      { label: "Alice", address: alice },
      { store, now }
    );
    await saveContact(
      "FUTURENET",
      null,
      { label: "Bob", address: bob },
      { store, now }
    );
    await saveContact(
      "CUSTOM",
      custom,
      { label: "Carol", address: carol },
      { store, now }
    );

    expect((await readContacts("TESTNET", null, store)).map((item) => item.label)).toEqual([
      "Alice",
    ]);
    expect((await readContacts("FUTURENET", null, store)).map((item) => item.label)).toEqual([
      "Bob",
    ]);
    expect(contactsForNetwork("TESTNET", null, store)).toEqual([savedTestnet]);
    expect(contactsForNetwork("FUTURENET", null, store).map((item) => item.label)).toEqual([
      "Bob",
    ]);
    const customKey = contactNetworkKey("CUSTOM", custom);
    expect(customKey.startsWith("CUSTOM:")).toBe(true);
    expect((await readContacts("CUSTOM", custom, store)).map((item) => item.label)).toEqual([
      "Carol",
    ]);
    expect(store.keys("contacts")).toContain(customKey);
    expect((await readContacts("TESTNET", null, store)).some((item) => item.label === "Carol")).toBe(
      false
    );

    await expect(
      saveContact("TESTNET", null, { label: "Again", address: alice }, { store, now })
    ).rejects.toThrow(/already exists/);
    const updated = await updateContact(
      "TESTNET",
      null,
      savedTestnet,
      { label: "Alice Prime" },
      { store, now: now + 1000 }
    );
    expect(updated.createdAt).toBe(savedTestnet.createdAt);
    expect(updated.updatedAt).toBe(new Date(now + 1000).toISOString());
    expect((await readContacts("TESTNET", null, store))[0].label).toBe("Alice Prime");
    const muxedUpdate = await updateContact(
      "TESTNET",
      null,
      updated,
      { address: muxedAlice },
      { store, now: now + 2000 }
    );
    expect(muxedUpdate).toMatchObject({
      kind: "muxed",
      baseAccount: alice,
      muxedId: "7",
      createdAt: savedTestnet.createdAt,
    });

    await deleteContact("TESTNET", null, muxedUpdate, store);
    expect(await readContacts("TESTNET", null, store)).toEqual([]);
    store.close();
  });

  it("imports good rows into the active network and reports bad rows", async () => {
    const store = createPersistentStore({ indexedDB: new IDBFactory(), now: () => now });
    await store.open();
    const csv = [
      "label,address,memoType,memo,note",
      `Good,${alice},text,hello,ok`,
      "Bad,nope,text,,",
    ].join("\n");
    const result = await importContactsFile("TESTNET", null, csv, {
      store,
      now,
      fileName: "contacts.csv",
    });
    expect(result.accepted).toHaveLength(1);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0].reason).toMatch(/Invalid contact address/);
    expect((await readContacts("TESTNET", null, store)).map((item) => item.label)).toEqual([
      "Good",
    ]);
    expect(await readContacts("FUTURENET", null, store)).toEqual([]);
    store.close();
  });
});

describe("federation resolution changes", () => {
  const contact = normalizeContact(
    {
      label: "Alice federation",
      address: "alice*example.org",
      resolvedAddress: alice,
      resolvedAt: new Date(now - 1000).toISOString(),
    },
    now
  );

  it("returns both values when the resolution changed", async () => {
    const changed = await resolvePickedContact(contact, {
      resolveFederation: async () => bob,
      now: now + 2000,
    });
    expect(changed.status).toBe("changed");
    expect(changed.storedAddress).toBe(alice);
    expect(changed.currentAddress).toBe(bob);
    expect(changed.updatedContact).toMatchObject({
      resolvedAddress: bob,
      baseAccount: bob,
      resolvedAt: new Date(now + 2000).toISOString(),
    });
    expect(changed.updatedContact.address).toBe("alice*example.org");
  });

  it("uses the stored value when resolution did not change", async () => {
    const same = await resolvePickedContact(contact, {
      resolveFederation: async () => alice,
      now,
    });
    expect(same).toMatchObject({
      status: "ok",
      destination: alice,
      contact,
    });
    expect(withContactResolution(contact, bob, now + 5).baseAccount).toBe(bob);
  });
});
