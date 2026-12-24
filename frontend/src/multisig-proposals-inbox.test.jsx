// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  openSessionMock,
  listProposalsMock,
  createProposalMock,
  signProposalMock,
  submitProposalMock,
  deleteProposalMock,
  inspectMock,
  addSignatureMock,
  submitOfflineMock,
} = vi.hoisted(() => ({
  openSessionMock: vi.fn(),
  listProposalsMock: vi.fn(),
  createProposalMock: vi.fn(),
  signProposalMock: vi.fn(),
  submitProposalMock: vi.fn(),
  deleteProposalMock: vi.fn(),
  inspectMock: vi.fn(),
  addSignatureMock: vi.fn(),
  submitOfflineMock: vi.fn(),
}));

vi.mock("./multisigEnvelope", () => ({
  inspectMultisigEnvelope: inspectMock,
  addSignatureToEnvelopeWithFreighter: addSignatureMock,
  submitMultisigEnvelope: submitOfflineMock,
  openMultisigProposalSession: openSessionMock,
  listStoredMultisigProposals: listProposalsMock,
  createStoredMultisigProposal: createProposalMock,
  signStoredMultisigProposal: signProposalMock,
  submitStoredMultisigProposal: submitProposalMock,
  deleteStoredMultisigProposal: deleteProposalMock,
}));

const { default: MultisigCosignPanel } = await import("./MultisigCosignPanel");
const ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

function proposal(overrides = {}) {
  return {
    id: "proposal-1",
    hash: "a".repeat(64),
    xdr: "unsigned-xdr",
    description: "Quarterly payment",
    state: "collecting",
    weightCollected: 1,
    weightNeeded: 2,
    creator: ACCOUNT,
    signers: [{ key: ACCOUNT, weight: 1, signed: false }],
    ...overrides,
  };
}

let root;
let container;

async function click(button) {
  await act(async () => {
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  vi.clearAllMocks();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  openSessionMock.mockResolvedValue({ token: "session-token" });
  listProposalsMock.mockResolvedValue([proposal()]);
  createProposalMock.mockResolvedValue(proposal());
  signProposalMock.mockResolvedValue(
    proposal({
      state: "ready",
      weightCollected: 2,
      signers: [{ key: ACCOUNT, weight: 1, signed: true }],
    })
  );
  submitProposalMock.mockResolvedValue(proposal({ state: "submitted" }));
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("MultisigCosignPanel proposal inbox", () => {
  it("authenticates and loads proposals into the signer inbox", async () => {
    await act(async () => {
      root.render(createElement(MultisigCosignPanel, { publicKey: ACCOUNT }));
    });

    await click([...container.querySelectorAll("button")].find((button) =>
      button.textContent.includes("Authenticate & load inbox")
    ));

    expect(openSessionMock).toHaveBeenCalledWith(ACCOUNT);
    expect(listProposalsMock).toHaveBeenCalledWith("session-token");
    expect(container.textContent).toContain("Multisig proposal inbox");
    expect(container.textContent).toContain("Quarterly payment");
  });

  it("creates, signs, and submits a stored proposal while keeping paste-XDR available", async () => {
    await act(async () => {
      root.render(
        createElement(MultisigCosignPanel, {
          publicKey: ACCOUNT,
          onToast: vi.fn(),
        })
      );
    });
    const xdrInput = container.querySelector("#multisig-envelope-xdr");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        "value"
      ).set;
      setter.call(xdrInput, "signed-envelope-xdr");
      xdrInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const description = container.querySelector("#multisig-proposal-description");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value"
      ).set;
      setter.call(description, "Quarterly payment");
      description.dispatchEvent(new Event("input", { bubbles: true }));
    });

    await click([...container.querySelectorAll("button")].find((button) =>
      button.textContent.includes("Create stored proposal")
    ));
    expect(openSessionMock).toHaveBeenCalledOnce();
    expect(createProposalMock).toHaveBeenCalledWith(
      "session-token",
      "signed-envelope-xdr",
      "Quarterly payment"
    );

    await click([...container.querySelectorAll("button")].find((button) =>
      button.textContent === "Sign"
    ));
    expect(signProposalMock).toHaveBeenCalledWith(
      "session-token",
      expect.objectContaining({ id: "proposal-1" }),
      ACCOUNT
    );
    expect(container.textContent).toContain("ready");

    await click([...container.querySelectorAll("button")].find((button) =>
      button.textContent === "Submit"
    ));
    expect(submitProposalMock).toHaveBeenCalledWith("session-token", "proposal-1");
    expect(container.textContent).toContain("submitted");
    expect(container.querySelector("#multisig-envelope-xdr")).toBeTruthy();
    expect(container.textContent).toContain("Check signatures");
  });
});
