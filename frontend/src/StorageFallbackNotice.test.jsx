// @vitest-environment jsdom
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { expectNoA11yViolations } from "./a11y";
import StorageFallbackNotice from "./StorageFallbackNotice";

const store = { message: () => "Browser storage is unavailable.", subscribe: () => () => {} };

describe("StorageFallbackNotice", () => {
  it("is hidden while storage persists", () => {
    expect(renderToStaticMarkup(h(StorageFallbackNotice, { fallback: false, store }))).toBe("");
  });

  it("says clearly that settings will not persist", () => {
    const html = renderToStaticMarkup(h(StorageFallbackNotice, { fallback: true, store }));
    expect(html).toContain("Settings are not saved");
    expect(html).toContain("will not persist");
    expect(html).toContain("Browser storage is unavailable.");
  });

  it("is accessible", async () => {
    await expectNoA11yViolations(h(StorageFallbackNotice, { fallback: true, store }));
  });
});
