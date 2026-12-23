import { describe, expect, it, vi } from "vitest";
import { actionBlockReason, classifyFailure, createConnectivity, OFFLINE_REASON } from "./connectivity.js";

const online = { onLine: true };
const offline = { onLine: false };

function fakeWindow() {
  const handlers = new Map();
  return {
    addEventListener: (name, fn) => handlers.set(name, fn),
    removeEventListener: (name) => handlers.delete(name),
    fire: (name) => handlers.get(name)?.(),
    handlers,
  };
}

describe("classifying a failed request", () => {
  it("calls a request that got no answer offline", () => {
    expect(classifyFailure(new TypeError("Failed to fetch"), online)).toBe("offline");
    expect(classifyFailure(new TypeError("Load failed"), online)).toBe("offline");
    expect(classifyFailure(Object.assign(new Error("Network Error"), { isAxiosError: true }), online)).toBe("offline");
    expect(classifyFailure(Object.assign(new Error("x"), { code: "ERR_NETWORK" }), online)).toBe("offline");
  });

  it("calls anything the browser reports as offline offline", () => {
    expect(classifyFailure(new Error("Horizon exploded"), offline)).toBe("offline");
    expect(classifyFailure(Object.assign(new Error("x"), { response: { status: 500 } }), offline)).toBe("offline");
  });

  it("keeps an answered error out of the offline state", () => {
    expect(classifyFailure(Object.assign(new Error("Bad gateway"), { response: { status: 502 } }), online)).toBe("upstream");
    expect(classifyFailure(Object.assign(new Error("Slow down"), { status: 429 }), online)).toBe("upstream");
    expect(classifyFailure(Object.assign(new Error("not found"), { response: { status: 404 } }), online)).toBe("upstream");
  });

  it("leaves everything else alone", () => {
    expect(classifyFailure(new Error("Destination must be a valid Stellar public key"), online)).toBe("other");
    expect(classifyFailure(new TypeError("Cannot read properties of undefined"), online)).toBe("other");
    expect(classifyFailure(undefined, online)).toBe("other");
  });
});

describe("connectivity state", () => {
  it("starts from what the browser says", () => {
    expect(createConnectivity({ target: fakeWindow(), navigator: online }).getState().phase).toBe("online");
    expect(createConnectivity({ target: fakeWindow(), navigator: offline }).getState().phase).toBe("offline");
  });

  it("goes offline, then syncing, and only returns to online when the sync finishes", () => {
    const target = fakeWindow();
    const nav = { onLine: true };
    const state = createConnectivity({ target, navigator: nav });
    const seen = vi.fn();
    state.subscribe(seen);

    nav.onLine = false;
    target.fire("offline");
    expect(state.getState().phase).toBe("offline");

    nav.onLine = true;
    target.fire("online");
    expect(state.getState().phase).toBe("syncing"); // not online yet: actions stay disabled
    state.finishSync();
    expect(state.getState().phase).toBe("online");
    expect(seen).toHaveBeenCalledTimes(3);
  });

  it("goes offline on a request that got no answer and recovers when one gets through", () => {
    const state = createConnectivity({ target: fakeWindow(), navigator: online });
    expect(state.reportFailure(new TypeError("Failed to fetch"))).toBe("offline");
    expect(state.getState()).toEqual({ phase: "offline", reason: "request" });
    state.reportSuccess();
    expect(state.getState().phase).toBe("online");
  });

  it("ignores upstream errors and unrelated errors", () => {
    const state = createConnectivity({ target: fakeWindow(), navigator: online });
    expect(state.reportFailure(Object.assign(new Error("Bad gateway"), { response: { status: 502 } }))).toBe("upstream");
    expect(state.reportFailure(new Error("Invalid amount"))).toBe("other");
    expect(state.getState().phase).toBe("online");
  });

  it("does not let a success hide a browser that is still offline", () => {
    const target = fakeWindow();
    const nav = { onLine: false };
    const state = createConnectivity({ target, navigator: nav });
    state.reportSuccess();
    expect(state.getState().phase).toBe("offline");
  });

  it("stops listening when disposed", () => {
    const target = fakeWindow();
    createConnectivity({ target, navigator: online }).dispose();
    expect(target.handlers.size).toBe(0);
  });
});

describe("the offline action guard", () => {
  it("allows everything online", () => {
    expect(actionBlockReason("online", "Send")).toBe("");
  });

  it("blocks tabs that build, sign or submit while offline or syncing, with a reason", () => {
    expect(actionBlockReason("offline", "Send")).toBe(OFFLINE_REASON);
    expect(actionBlockReason("offline", "Lab")).toBe(OFFLINE_REASON);
    expect(actionBlockReason("syncing", "Send")).toMatch(/Refreshing your data/);
  });

  it("keeps tools that need no network usable", () => {
    expect(actionBlockReason("offline", "Decode")).toBe("");
    expect(actionBlockReason("offline", "Muxed")).toBe("");
  });
});
