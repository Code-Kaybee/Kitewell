// @vitest-environment jsdom
import { createElement as h, useState } from "react";
import { describe, expect, it } from "vitest";
import { renderElement, expectNoA11yViolations } from "./a11y";
import AccessibleDialog from "./AccessibleDialog";
import TabBar from "./TabBar";
import LabField from "./LabField";
import Announcer from "./Announcer.jsx";
import { announce, clearAnnouncementsForTests } from "./announcer";
import { act } from "react";

describe("accessible dialog", () => {
  it("has no axe violations in its default state", async () => {
    await expectNoA11yViolations(
      h(AccessibleDialog, {
        open: true,
        title: "Remove signer",
        description: "This may lock you out.",
        onCancel: () => {},
        onConfirm: () => {},
      }),
      { name: "AccessibleDialog" }
    );
  });

  it("traps focus, closes on Escape and restores focus", async () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      return h(
        "div",
        null,
        h("button", { id: "opener", type: "button", onClick: () => setOpen(true) }, "Open"),
        h(AccessibleDialog, {
          open,
          title: "Confirm",
          description: "Are you sure?",
          onCancel: () => setOpen(false),
          onConfirm: () => setOpen(false),
        })
      );
    }
    const { container, unmount } = await renderElement(h(Harness));
    const opener = container.querySelector("#opener");
    opener.focus();
    await act(async () => {
      opener.click();
    });
    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).toBeTruthy();
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement).toBe(dialog.querySelectorAll("button")[0]);

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
    await unmount();
  });
});

describe("tab bar keyboard pattern", () => {
  it("has no axe violations", async () => {
    await expectNoA11yViolations(
      h(
        "div",
        null,
        h(TabBar, { tabs: ["Wallet", "Send"], activeTab: "Wallet", onChange: () => {} }),
        h(
          "section",
          { id: "panel-wallet", role: "tabpanel", "aria-labelledby": "tab-wallet" },
          h("h2", null, "Wallet panel")
        )
      ),
      { name: "TabBar" }
    );
  });

  it("supports arrows, Home, End and moves focus to the panel heading", async () => {
    const changes = [];
    function Harness() {
      const [tab, setTab] = useState("Wallet");
      return h(
        "div",
        null,
        h(TabBar, {
          tabs: ["Wallet", "Send", "History"],
          activeTab: tab,
          onChange: (next) => {
            changes.push(next);
            setTab(next);
          },
        }),
        h(
          "section",
          { id: `panel-${tab.toLowerCase()}`, role: "tabpanel" },
          h("h2", null, `${tab} panel`)
        )
      );
    }
    const { container, unmount } = await renderElement(h(Harness));
    const tabs = container.querySelectorAll('[role="tab"]');
    expect(tabs[0].tabIndex).toBe(0);
    expect(tabs[1].tabIndex).toBe(-1);

    tabs[0].focus();
    await act(async () => {
      tabs[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(changes.at(-1)).toBe("Send");
    const panelHeading = container.querySelector("#panel-send h2");
    expect(document.activeElement).toBe(panelHeading);
    await unmount();
  });
});

describe("lab field and announcer", () => {
  it("links errors to the field and exposes invalid state", async () => {
    await expectNoA11yViolations(
      h(LabField, { id: "amount", label: "Amount", required: true, error: "Amount is required." })
    );
    const { container, unmount } = await renderElement(
      h(LabField, { id: "amount", label: "Amount", required: true, error: "Amount is required." })
    );
    const input = container.querySelector("#amount");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe("amount-error");
    expect(container.querySelector("#amount-error").textContent).toBe("Amount is required.");
    await unmount();
  });

  it("announces once per channel and de-duplicates", async () => {
    clearAnnouncementsForTests();
    const { container, unmount } = await renderElement(h(Announcer));
    expect(container.querySelectorAll("[aria-live]")).toHaveLength(2);
    expect(announce("Saved", { now: 1000 })).toBe(true);
    expect(announce("Saved", { now: 1100 })).toBe(false);
    expect(announce("Failed", { politeness: "assertive", now: 1000 })).toBe(true);
    await act(async () => {});
    expect(container.querySelector('[role="status"]').textContent).toBe("Saved");
    expect(container.querySelector('[role="alert"]').textContent).toBe("Failed");
    clearAnnouncementsForTests();
    await unmount();
  });
});
