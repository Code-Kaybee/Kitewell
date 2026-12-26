// @vitest-environment jsdom
import { act, createElement as h } from "react";
import { describe, expect, it, vi } from "vitest";
import { renderElement } from "./a11y";
import AddressDisplay from "./AddressDisplay.jsx";
import LookalikeConfirmation from "./LookalikeConfirmation.jsx";
import { differingPositions } from "./lookalike.js";

const KNOWN =
  "GABC0000000000000000000000000000000000000000000000000000";
const CANDIDATE =
  "GABC1111111111111111111111111111111111111111111111111111";

describe("LookalikeConfirmation", () => {
  it("shows both full addresses in four-character blocks and highlights differences", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const matches = [
      {
        address: KNOWN,
        baseAccount: KNOWN,
        label: "Alice",
        kind: "account",
      },
    ];
    const { container, unmount } = await renderElement(
      h(LookalikeConfirmation, {
        candidate: CANDIDATE,
        matches,
        onConfirm,
        onCancel,
      })
    );
    expect(container.textContent).toContain(KNOWN);
    expect(container.textContent).toContain(CANDIDATE);
    expect(container.querySelector('[role="alertdialog"]')).toBeTruthy();
    expect(container.querySelectorAll(".address-block").length).toBe(
      Math.ceil(KNOWN.length / 4) * 2
    );
    const diffs = container.querySelectorAll(".address-block__char--diff");
    expect(diffs.length).toBe(differingPositions(KNOWN, CANDIDATE).length * 2);
    expect(diffs.length).toBeGreaterThan(0);

    await act(async () => {
      container.querySelector("button.btn--primary").click();
    });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    await act(async () => {
      container.querySelector("button.btn--secondary").click();
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
    await unmount();
  });
});

describe("AddressDisplay", () => {
  it("switches between shortened and full address text", async () => {
    const { container, unmount } = await renderElement(
      h(AddressDisplay, { address: KNOWN })
    );
    expect(container.textContent).toContain("GABC00…000000");
    expect(container.textContent).not.toContain(KNOWN);
    const toggle = container.querySelector(".address-display__toggle");
    expect(toggle.getAttribute("aria-label")).toContain("Show full address");
    await act(async () => {
      toggle.click();
    });
    expect(container.textContent).toContain(KNOWN);
    expect(toggle.getAttribute("aria-label")).toContain("Show short address");
    await act(async () => {
      toggle.click();
    });
    expect(container.textContent).toContain("GABC00…000000");
    await unmount();
  });
});
