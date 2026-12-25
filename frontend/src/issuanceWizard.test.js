import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  buildStellarTomlFragment,
  deriveIssuanceSteps,
  verifyStellarTomlAsset,
} from "./issuanceWizard";

const ISSUER = "GAWU5QOHUDUU7OHTZM3SSFZGXM3DEGNTTSPLHHT67WN2UVKCYNERQHEW";
const DISTRIBUTOR = Keypair.random().publicKey();

describe("asset issuance wizard helpers", () => {
  it("derives resumable steps from on-chain account and trustline state", () => {
    const steps = deriveIssuanceSteps({
      issuer: ISSUER,
      distributor: DISTRIBUTOR,
      assetCode: "USD1",
      issuerFlags: {
        authRequired: true,
        authRevocable: true,
        authImmutable: false,
        wantAuthRequired: true,
        wantAuthRevocable: true,
        wantAuthImmutable: false,
        homeDomain: "assets.example",
      },
      distributorTrustline: { isAuthorized: true },
      distributorBalance: "1000",
      targetSupply: "1000",
      homeDomain: "assets.example",
      homeDomainVerified: true,
      issuerSubentryCount: 0,
      issuerMasterWeight: 1,
    });
    expect(steps.filter((step) => step.id !== "lock").every((step) => step.done))
      .toBe(true);
    expect(steps.find((step) => step.id === "lock").blockedReason).toBeNull();
  });

  it("blocks issuer locking while subentries remain", () => {
    const lock = deriveIssuanceSteps({
      issuer: ISSUER,
      distributor: DISTRIBUTOR,
      issuerSubentryCount: 1,
    }).find((step) => step.id === "lock");
    expect(lock.blockedReason).toMatch(/subentries/);
  });

  it("does not mark a configured home domain complete before TOML verification", () => {
    const steps = deriveIssuanceSteps({
      issuer: ISSUER,
      distributor: DISTRIBUTOR,
      issuerFlags: { homeDomain: "assets.example" },
      homeDomain: "assets.example",
    });
    expect(steps.find((step) => step.id === "home-domain").done).toBe(false);
  });

  it("generates a TOML fragment with escaped text and supply mode", () => {
    const fragment = buildStellarTomlFragment({
      code: "usd1",
      issuer: ISSUER,
      name: 'Kite "USD"',
      description: "Dollar-backed asset",
      displayDecimals: 2,
      supplyMode: "max",
      supply: "1000000",
    });
    expect(fragment).toContain('code = "USD1"');
    expect(fragment).toContain('name = "Kite \\"USD\\""');
    expect(fragment).toContain('max_number = "1000000"');
    expect(fragment).not.toContain("fixed_number");
  });

  it("reports missing assets and issuer mismatches in a published TOML", () => {
    expect(
      verifyStellarTomlAsset({ rows: [{ code: "USD1", issuer: ISSUER }] }, "USD1", ISSUER)
    ).toEqual({ ok: true, mismatches: [] });
    expect(
      verifyStellarTomlAsset({ rows: [{ code: "USD1", issuer: DISTRIBUTOR }] }, "USD1", ISSUER)
        .mismatches
    ).toEqual([`USD1 lists issuer ${DISTRIBUTOR}, expected ${ISSUER}.`]);
    expect(verifyStellarTomlAsset({ rows: [] }, "USD1", ISSUER).ok).toBe(false);
  });
});
