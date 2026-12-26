// @vitest-environment jsdom
import { act } from "react";
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ErrorBoundary, {
  MAX_BOUNDARY_RETRIES,
  LastResortFallback,
  PanelSkeleton,
  isChunkLoadError,
} from "./ErrorBoundary";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const SECRET = `S${"A".repeat(55)}`;
const mounted = [];

function mount(element) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  act(() => root.render(element));
  const entry = {
    host,
    button: (name) => [...host.querySelectorAll("button")].find((item) => item.textContent.trim() === name),
    click(name) {
      const found = entry.button(name);
      if (!found) throw new Error(`No button named ${name}`);
      act(() => found.click());
    },
    unmount() {
      act(() => root.unmount());
      host.remove();
    },
  };
  mounted.push(entry);
  return entry;
}

function Boom({ error }) {
  throw error ?? new Error("panel exploded");
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  while (mounted.length) mounted.pop().unmount();
  vi.restoreAllMocks();
});

describe("error boundary", () => {
  it("contains a throwing panel and keeps unaffected panels rendering", () => {
    const view = mount(
      h("div", null,
        h(ErrorBoundary, { name: "Broken" }, h(Boom, null)),
        h("p", null, "unaffected panel")
      )
    );
    expect(view.host.textContent).toContain("unaffected panel");
    expect(view.host.textContent).toContain("Broken could not be displayed");
  });

  it("shows a copyable, redacted diagnostic bundle", () => {
    const view = mount(
      h(ErrorBoundary, { name: "Send panel" }, h(Boom, { error: new Error(`failed with ${SECRET}`) }))
    );
    const textarea = view.host.querySelector("textarea");
    expect(textarea).not.toBeNull();
    expect(textarea.value).not.toContain(SECRET);
    expect(textarea.value).toContain("[redacted]");
    expect(textarea.value).toContain("Send panel");
    expect(view.button("Copy diagnostics")).toBeTruthy();
  });

  it("retries a transient failure once and then recovers", () => {
    let shouldFail = true;
    function Flaky() {
      if (shouldFail) throw new Error("transient");
      return h("p", null, "recovered panel");
    }
    const view = mount(h(ErrorBoundary, { name: "Flaky" }, h(Flaky, null)));
    expect(view.host.textContent).toContain("Try again");
    shouldFail = false;
    view.click("Try again");
    expect(view.host.textContent).toContain("recovered panel");
  });

  it("stops offering retries after repeated failures", () => {
    const view = mount(h(ErrorBoundary, { name: "Loop" }, h(Boom, null)));
    for (let i = 1; i < MAX_BOUNDARY_RETRIES; i += 1) view.click("Try again");
    expect(view.button("Try again")).toBeUndefined();
    expect(view.host.textContent).toContain(`failed ${MAX_BOUNDARY_RETRIES} times`);
    expect(view.button("Reload the page")).toBeTruthy();
  });

  it("offers a reload when a lazy chunk cannot be loaded", () => {
    const error = Object.assign(new Error("Failed to fetch dynamically imported module"), {
      name: "ChunkLoadError",
    });
    expect(isChunkLoadError(error)).toBe(true);
    const view = mount(h(ErrorBoundary, { name: "Lab" }, h(Boom, { error })));
    expect(view.host.textContent).toContain("did not load");
    expect(view.button("Reload to load the latest version")).toBeTruthy();
  });

  it("does not treat a normal error as a chunk failure", () => {
    expect(isChunkLoadError(new Error("bad value"))).toBe(false);
  });

  it("renders a static last-resort fallback and a loading skeleton", () => {
    expect(renderToStaticMarkup(h(LastResortFallback))).toContain("Reload the page");
    expect(renderToStaticMarkup(h(PanelSkeleton, { label: "Lab" }))).toContain("Loading Lab");
  });
});
