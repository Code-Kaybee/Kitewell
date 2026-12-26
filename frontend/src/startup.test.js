import { describe, expect, it } from "vitest";
import { bestEffort, openPersistentStore } from "./startup";

describe("resilient startup", () => {
  it("reports fallback when the store rejects on open", async () => {
    const store = { open: async () => { throw new Error("IndexedDB blocked"); } };
    await expect(openPersistentStore(store)).resolves.toBe(true);
  });

  it("reports fallback when the store says it is in fallback mode", async () => {
    const store = { open: async () => {}, isFallback: () => true };
    await expect(openPersistentStore(store)).resolves.toBe(true);
  });

  it("reports persistence when the store opens normally", async () => {
    const store = { open: async () => {}, isFallback: () => false };
    await expect(openPersistentStore(store)).resolves.toBe(false);
  });

  it("treats a throwing isFallback as fallback", async () => {
    const store = { open: async () => {}, isFallback: () => { throw new Error("broken"); } };
    await expect(openPersistentStore(store)).resolves.toBe(true);
  });

  it("runs best-effort steps without throwing", async () => {
    await expect(bestEffort(async () => { throw new Error("wallet"); })).resolves.toBe(false);
    await expect(bestEffort(async () => {})).resolves.toBe(true);
  });
});
