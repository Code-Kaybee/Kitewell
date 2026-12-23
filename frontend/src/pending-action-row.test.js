import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import LabAdminPanel from "./LabAdminPanel";
import {
  describePendingAction,
  pendingActionRowState,
} from "./pendingActionRow";

const ADMIN = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

describe("pendingActionRowState", () => {
  const action = { earliestLedger: 20, expiryLedger: 40 };

  it("reports ledgers left and keeps execute disabled before the delay", () => {
    expect(pendingActionRowState(action, 15)).toEqual({
      ledgersLeft: 5,
      canExecute: false,
      canCancel: true,
      expired: false,
    });
  });

  it("enables execute on the earliest ledger and keeps it enabled at expiry", () => {
    expect(pendingActionRowState(action, 20)).toMatchObject({
      ledgersLeft: 0,
      canExecute: true,
    });
    expect(pendingActionRowState(action, 40)).toMatchObject({
      ledgersLeft: 0,
      canExecute: true,
      expired: false,
    });
  });

  it("disables execute and cancel after expiry", () => {
    expect(pendingActionRowState(action, 41)).toEqual({
      ledgersLeft: 0,
      canExecute: false,
      canCancel: false,
      expired: true,
    });
  });
});

describe("LabAdminPanel pending-action row", () => {
  it("shows ledgers left and disables execute until the action can succeed", () => {
    const markup = renderToStaticMarkup(
      createElement(LabAdminPanel, {
        adminState: {
          admin: ADMIN,
          pendingAdmin: null,
          roles: ["Admin"],
          ledgerSeq: 12,
          pendingActions: [
            {
              id: 3,
              action: ["GrantRole", ADMIN, ["Pauser"]],
              earliestLedger: 20,
              expiryLedger: 40,
            },
          ],
        },
        publicKey: ADMIN,
        proposeAdminForm: { address: "" },
        setProposeAdminForm: vi.fn(),
        onProposeAdmin: vi.fn(),
        onAcceptAdmin: vi.fn(),
        loading: "",
        Spinner: () => null,
      })
    );

    expect(markup).toContain("Pending actions");
    expect(markup).toContain(describePendingAction({ action: ["GrantRole", ADMIN, ["Pauser"]] }));
    expect(markup).toContain("8 ledgers left");
    expect(markup).toMatch(/disabled[^>]*>Execute</);
    expect(markup).toContain("Cancel");
  });

  it("enables execute once the current ledger reaches the earliest ledger", () => {
    const markup = renderToStaticMarkup(
      createElement(LabAdminPanel, {
        adminState: {
          admin: ADMIN,
          pendingAdmin: null,
          roles: ["Admin"],
          ledgerSeq: 20,
          pendingActions: [
            {
              id: 3,
              action: ["Unpause"],
              earliestLedger: 20,
              expiryLedger: 40,
            },
          ],
        },
        publicKey: ADMIN,
        proposeAdminForm: { address: "" },
        setProposeAdminForm: vi.fn(),
        onProposeAdmin: vi.fn(),
        onAcceptAdmin: vi.fn(),
        loading: "",
        Spinner: () => null,
      })
    );

    expect(markup).toContain("0 ledgers left");
    expect(markup).not.toMatch(/disabled[^>]*>Execute</);
  });
});
