import { describe, expect, it } from "vitest";
import {
  buildDiagnosticBundle,
  createGlobalErrorCollector,
  formatDiagnosticBundle,
  redactText,
  redactValue,
} from "./diagnostics";

const SECRET = `S${"A".repeat(55)}`;
const SIGNED = `AAAAA${"B".repeat(80)}`;
const CREDENTIALED = "https://alice:hunter2@horizon.example/accounts";
const TOKEN = "abcdefghijklmnop.qrstuvwxyz012345.ABCDEFGHIJKLMNOP";

describe("diagnostic redaction", () => {
  it("removes a Stellar secret key", () => {
    const text = redactText(`key ${SECRET} leaked`);
    expect(text).not.toContain(SECRET);
    expect(text).toContain("[redacted]");
  });

  it("removes a signed envelope", () => {
    expect(redactText(`xdr ${SIGNED}`)).not.toContain(SIGNED);
  });

  it("removes credentials from a URL", () => {
    const text = redactText(CREDENTIALED);
    expect(text).not.toContain("hunter2");
    expect(text).toContain("[redacted]@horizon.example");
  });

  it("removes token assignments and three-part tokens", () => {
    expect(redactText(`token=${TOKEN}`)).not.toContain(TOKEN);
    expect(redactText(`Authorization: Bearer ${TOKEN}`)).not.toContain(TOKEN);
    expect(redactText(`api_key: ${TOKEN}`)).not.toContain(TOKEN);
  });

  it("masks sensitive query parameters", () => {
    const text = redactText("https://api.example/read?token=abc123&network=TESTNET");
    expect(text).not.toContain("abc123");
    expect(text).toContain("network=TESTNET");
  });

  it("redacts sensitive object fields without mutating the input", () => {
    const input = { token: TOKEN, nested: { secret: SECRET, keep: "ok" }, note: `use ${SECRET}` };
    const output = redactValue(input);
    expect(output.token).toBe("[redacted]");
    expect(output.nested.secret).toBe("[redacted]");
    expect(output.nested.keep).toBe("ok");
    expect(output.note).not.toContain(SECRET);
    expect(input.token).toBe(TOKEN);
  });

  it("builds and formats a bundle with no secret left", () => {
    const error = new Error(`failed with ${SECRET} at ${CREDENTIALED}`);
    const bundle = buildDiagnosticBundle({
      componentName: "Send panel",
      networkId: "TESTNET",
      error,
      globalErrors: [{ kind: "error", message: `boom ${SECRET}` }],
      userAgent: "test-agent",
      url: "https://lab.example/kitewell/?token=abc123",
      now: () => Date.parse("2026-12-24T00:00:00Z"),
    });
    const text = formatDiagnosticBundle(bundle);
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("abc123");
    expect(text).toContain("Send panel");
    expect(text).toContain("TESTNET");
    expect(text).toContain("test-agent");
    expect(text).toContain("2026-12-24T00:00:00.000Z");
  });
});

function fakeTarget() {
  const listeners = new Map();
  return {
    listeners,
    addEventListener(type, handler) {
      const set = listeners.get(type) ?? new Set();
      set.add(handler);
      listeners.set(type, set);
    },
    removeEventListener(type, handler) {
      listeners.get(type)?.delete(handler);
    },
    dispatch(type, event) {
      for (const handler of [...(listeners.get(type) ?? [])]) handler(event);
    },
  };
}

describe("bounded global error collection", () => {
  it("keeps only the newest entries and never stores a secret", () => {
    const target = fakeTarget();
    const collector = createGlobalErrorCollector({ target, maxEntries: 3, now: () => 0 });
    collector.start();
    for (let i = 0; i < 5; i += 1) {
      target.dispatch("error", { error: new Error(`failure ${i} ${SECRET}`) });
    }
    const entries = collector.getEntries();
    expect(entries).toHaveLength(3);
    expect(entries[0].message).toContain("failure 2");
    expect(entries[2].message).toContain("failure 4");
    expect(JSON.stringify(entries)).not.toContain(SECRET);
  });

  it("records unhandled rejections and removes listeners on stop", () => {
    const target = fakeTarget();
    const collector = createGlobalErrorCollector({ target, maxEntries: 10 });
    collector.start();
    collector.start();
    expect(target.listeners.get("error")?.size).toBe(1);
    expect(target.listeners.get("unhandledrejection")?.size).toBe(1);
    target.dispatch("unhandledrejection", { reason: new Error("rejected") });
    expect(collector.getEntries()[0].kind).toBe("unhandledrejection");
    collector.stop();
    expect(target.listeners.get("error")?.size).toBe(0);
    expect(target.listeners.get("unhandledrejection")?.size).toBe(0);
  });

  it("notifies subscribers and clears", () => {
    const target = fakeTarget();
    const collector = createGlobalErrorCollector({ target, maxEntries: 10 });
    let seen = 0;
    const unsubscribe = collector.subscribe(() => { seen += 1; });
    collector.start();
    target.dispatch("error", { message: "one" });
    expect(seen).toBe(1);
    collector.clear();
    expect(collector.getEntries()).toHaveLength(0);
    unsubscribe();
  });
});
