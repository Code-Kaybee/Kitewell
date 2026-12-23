// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { SponsorRefusalNotice } from "./SponsorRefusalNotice";

let root;
let container;
afterEach(async () => {
  if (root) await act(async () => root.unmount());
  container?.remove();
  root = null;
});

it("shows the sponsor refusal and offers self-pay", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const onSelfPay = vi.fn();
  await act(async () => root.render(createElement(SponsorRefusalNotice, { message: "Sponsor quota reached.", onSelfPay })));
  expect(container.querySelector('[role="alert"]').textContent).toContain("Sponsor quota reached.");
  await act(async () => container.querySelector("button").click());
  expect(onSelfPay).toHaveBeenCalledOnce();
});
