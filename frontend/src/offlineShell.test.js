import { describe, expect, it, vi } from "vitest";
import { applyWaitingUpdate, dismissUpdate, isUpdateReady, registerOfflineShell, startOfflineShell } from "./offlineShell.js";

function fakeRegistration({ waiting = null } = {}) {
  const handlers = {};
  return {
    waiting,
    installing: null,
    addEventListener: (name, fn) => { handlers[name] = fn; },
    update: vi.fn(() => Promise.resolve()),
    handlers,
  };
}

function fakeWorker(state = "installing") {
  const handlers = {};
  return {
    state,
    postMessage: vi.fn(),
    addEventListener: (name, fn) => { handlers[name] = fn; },
    handlers,
  };
}

function fakeNavigator({ controller = {}, registration, rejects = false } = {}) {
  const handlers = {};
  return {
    serviceWorker: {
      controller,
      register: vi.fn(() => (rejects ? Promise.reject(new Error("SecurityError")) : Promise.resolve(registration))),
      addEventListener: (name, fn) => { handlers[name] = fn; },
      handlers,
    },
  };
}

const options = (navigator, extra = {}) => ({
  baseUrl: "/kitewell/",
  navigator,
  location: { reload: vi.fn() },
  document: { visibilityState: "visible", addEventListener: vi.fn() },
  ...extra,
});

describe("registering the offline shell", () => {
  it("does nothing where service workers do not exist", async () => {
    expect(await registerOfflineShell(options({}))).toBeNull();
  });

  it("does nothing, quietly, where a browser refuses workers (private modes)", async () => {
    expect(await registerOfflineShell(options(fakeNavigator({ rejects: true })))).toBeNull();
  });

  it("registers under the site scope and never lets the worker file itself be cached", async () => {
    const navigator = fakeNavigator({ registration: fakeRegistration() });
    await registerOfflineShell(options(navigator));
    expect(navigator.serviceWorker.register).toHaveBeenCalledWith("/kitewell/sw.js", {
      scope: "/kitewell/",
      updateViaCache: "none",
    });
  });

  it("does not announce an update after the very first install", async () => {
    const registration = fakeRegistration();
    await registerOfflineShell(options(fakeNavigator({ controller: null, registration })));
    const worker = fakeWorker();
    registration.installing = worker;
    registration.handlers.updatefound();
    worker.state = "installed";
    worker.handlers.statechange();
    expect(isUpdateReady()).toBe(false); // there was no previous release to replace
  });

  it("announces a release that finishes installing while an older one controls the page", async () => {
    const registration = fakeRegistration();
    await registerOfflineShell(options(fakeNavigator({ controller: {}, registration })));
    const worker = fakeWorker();
    registration.installing = worker;
    registration.handlers.updatefound();
    expect(isUpdateReady()).toBe(false); // still installing
    worker.state = "installed";
    worker.handlers.statechange();
    expect(isUpdateReady()).toBe(true);
    dismissUpdate();
    expect(isUpdateReady()).toBe(false);
  });

  it("announces a release that was already waiting when the page opened", async () => {
    const registration = fakeRegistration({ waiting: fakeWorker("installed") });
    await registerOfflineShell(options(fakeNavigator({ controller: {}, registration })));
    expect(isUpdateReady()).toBe(true);
    dismissUpdate();
  });

  it("applies a waiting release only when asked, then reloads once the new worker takes over", async () => {
    const waiting = fakeWorker("installed");
    const registration = fakeRegistration({ waiting });
    const navigator = fakeNavigator({ controller: {}, registration });
    const opts = options(navigator);
    await startOfflineShell(opts);

    expect(waiting.postMessage).not.toHaveBeenCalled(); // nothing happens by itself
    expect(opts.location.reload).not.toHaveBeenCalled();

    applyWaitingUpdate();
    expect(waiting.postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
    expect(opts.location.reload).not.toHaveBeenCalled(); // waits for the takeover
    navigator.serviceWorker.handlers.controllerchange();
    expect(opts.location.reload).toHaveBeenCalledTimes(1);
    dismissUpdate();
  });

  it("looks for a new release when a long-open tab is shown again", async () => {
    const registration = fakeRegistration();
    const opts = options(fakeNavigator({ registration }));
    await registerOfflineShell(opts);
    const [, onVisible] = opts.document.addEventListener.mock.calls.find(([name]) => name === "visibilitychange");
    onVisible();
    expect(registration.update).toHaveBeenCalledTimes(1);
  });
});
