import { StrKey } from "@stellar/stellar-sdk";

function validPublicKey(value) {
  return StrKey.isValidEd25519PublicKey(String(value ?? "").trim());
}

function validAssetCode(value) {
  const code = String(value ?? "").trim();
  return code.length > 0 && code.length <= 12 && /^[a-zA-Z0-9]+$/.test(code);
}

function amountToStroops(value) {
  const text = String(value ?? "").trim();
  if (!/^\d+(?:\.\d{1,7})?$/.test(text)) return null;
  const [whole, fraction = ""] = text.split(".");
  return BigInt(whole) * 10_000_000n + BigInt(fraction.padEnd(7, "0"));
}

export function deriveIssuanceSteps({
  issuer,
  distributor,
  assetCode,
  issuerFlags = {},
  distributorTrustline,
  distributorBalance,
  targetSupply,
  homeDomain,
  homeDomainVerified = false,
  issuerSubentryCount,
  issuerMasterWeight,
} = {}) {
  const accountsReady = validPublicKey(issuer) && validPublicKey(distributor);
  const codeReady = validAssetCode(assetCode);
  const flagsReady =
    Boolean(issuerFlags.authRequired) ===
      Boolean(issuerFlags.wantAuthRequired) &&
    Boolean(issuerFlags.authRevocable) === Boolean(issuerFlags.wantAuthRevocable) &&
    Boolean(issuerFlags.authImmutable) ===
      Boolean(issuerFlags.wantAuthImmutable);
  const trustlineReady = Boolean(distributorTrustline);
  const authorizationReady =
    !(issuerFlags.wantAuthRequired ?? issuerFlags.authRequired) ||
    distributorTrustline?.isAuthorized === true;
  const targetSupplyStroops = amountToStroops(targetSupply);
  const distributorBalanceStroops = amountToStroops(distributorBalance);
  const balanceReady =
    targetSupplyStroops !== null &&
    targetSupplyStroops > 0n &&
    distributorBalanceStroops !== null &&
    distributorBalanceStroops >= targetSupplyStroops;
  const domainReady =
    !String(homeDomain ?? "").trim() ||
    (String(issuerFlags.homeDomain ?? "").trim() ===
      String(homeDomain).trim() &&
      homeDomainVerified);
  const subentryCount = Number(issuerSubentryCount);
  const lockBlockedReason =
    !Number.isInteger(subentryCount) || subentryCount < 0
      ? "Refresh issuer account details before locking."
      : subentryCount > 0
      ? "The issuer still has subentries; remove them before locking."
      : !flagsReady || !trustlineReady || !authorizationReady || !balanceReady || !domainReady
        ? "Complete the requested flags, trustline, authorization, supply and home-domain steps first."
        : null;

  return [
    { id: "accounts", label: "Choose issuer and distributor", done: accountsReady },
    { id: "asset", label: "Set asset code and supply", done: codeReady && balanceReady },
    { id: "flags", label: "Set issuer authorization flags", done: flagsReady },
    { id: "trustline", label: "Create distributor trustline", done: trustlineReady },
    { id: "authorization", label: "Authorize distributor trustline", done: authorizationReady },
    { id: "mint", label: "Mint target supply to distributor", done: balanceReady },
    { id: "home-domain", label: "Set and verify home domain", done: domainReady },
    {
      id: "lock",
      label: "Optionally lock issuer",
      done: issuerMasterWeight != null && Number(issuerMasterWeight) === 0,
      blockedReason: lockBlockedReason,
    },
  ];
}

function tomlString(value) {
  return JSON.stringify(String(value ?? "").trim());
}

export function buildStellarTomlFragment({
  code,
  issuer,
  displayDecimals = 7,
  name = "",
  description = "",
  supplyMode = "fixed",
  supply = "",
} = {}) {
  const normalizedCode = String(code ?? "").trim().toUpperCase();
  if (!validAssetCode(normalizedCode)) {
    throw new Error("Asset code must contain 1–12 letters or digits.");
  }
  if (!validPublicKey(issuer)) {
    throw new Error("Issuer must be a valid Stellar public key.");
  }
  const decimals = Number(displayDecimals);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 7) {
    throw new Error("Display decimals must be an integer from 0 to 7.");
  }
  if (supplyMode !== "fixed" && supplyMode !== "max") {
    throw new Error("Choose fixed or maximum supply.");
  }
  const normalizedSupply = String(supply ?? "").trim();
  if (
    amountToStroops(normalizedSupply) === null ||
    amountToStroops(normalizedSupply) <= 0n
  ) {
    throw new Error("Supply must be a positive amount with up to 7 decimals.");
  }

  return [
    "[[CURRENCIES]]",
    `code = ${tomlString(normalizedCode)}`,
    `issuer = ${tomlString(issuer)}`,
    `display_decimals = ${decimals}`,
    ...(String(name).trim() ? [`name = ${tomlString(name)}`] : []),
    ...(String(description).trim() ? [`desc = ${tomlString(description)}`] : []),
    `${supplyMode === "fixed" ? "fixed_number" : "max_number"} = ${tomlString(normalizedSupply)}`,
  ].join("\n");
}

export function verifyStellarTomlAsset(result, code, issuer) {
  const normalizedCode = String(code ?? "").trim().toUpperCase();
  const matchingRows = (result?.rows || []).filter(
    (row) => String(row.code ?? "").toUpperCase() === normalizedCode
  );
  if (matchingRows.length === 0) {
    return {
      ok: false,
      mismatches: [`${normalizedCode} is not listed in the published CURRENCIES.`],
    };
  }
  const mismatches = matchingRows
    .filter((row) => row.issuer !== issuer)
    .map(
      (row) =>
        `${normalizedCode} lists issuer ${row.issuer ?? "none"}, expected ${issuer}.`
    );
  return { ok: mismatches.length === 0, mismatches };
}
