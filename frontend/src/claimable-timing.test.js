import { describe, expect, it } from "vitest";
import { classifyClaimPredicate } from "./stellar";

const NOW = Date.parse("2026-11-24T12:00:00.000Z");

describe("classifyClaimPredicate", () => {
  it("marks an unconditional predicate as claimable now", () => {
    expect(classifyClaimPredicate({ unconditional: true }, NOW)).toMatchObject({
      status: "claimable",
      opensAt: null,
    });
  });

  it("marks a future-time predicate as not yet claimable with its opening time", () => {
    const opensAt = "2026-12-01T00:00:00.000Z";
    expect(
      classifyClaimPredicate({ not: { abs_before: opensAt } }, NOW)
    ).toMatchObject({
      status: "not-yet",
      opensAt,
    });
  });

  it("marks a passed not-before predicate as claimable", () => {
    expect(
      classifyClaimPredicate(
        { not: { abs_before: "2026-11-01T00:00:00.000Z" } },
        NOW
      )
    ).toMatchObject({ status: "claimable", opensAt: null });
  });

  it("marks an unreadable predicate as unknown", () => {
    expect(classifyClaimPredicate({ and: [{ foo: 1 }] }, NOW)).toMatchObject({
      status: "unknown",
      opensAt: null,
    });
    expect(classifyClaimPredicate(null, NOW)).toMatchObject({
      status: "unknown",
      opensAt: null,
    });
  });
});

import * as StellarSdk from "@stellar/stellar-sdk";
import {
  absBefore,
  and,
  claimantWarnings,
  claimableReserveStroops,
  describePredicate,
  evaluatePredicate,
  not,
  or,
  predicateFromHorizonJson,
  predicateFromXdr,
  predicatePresets,
  predicateToHorizonJson,
  predicateToXdr,
  predicateTreeLines,
  relBefore,
  unconditional,
  validatePredicate,
} from "./claimPredicate";

const NOW_SEC = Math.floor(NOW / 1000);
const CREATED_SEC = NOW_SEC - 3600;

describe("predicate evaluator truth table (#776)", () => {
  it("unconditional is claimable now with no bounds", () => {
    expect(evaluatePredicate(unconditional(), NOW_SEC)).toMatchObject({
      status: "claimable-now",
      claimableNow: true,
      from: null,
      until: null,
    });
  });

  it("absBefore is claimable-until, then never", () => {
    const node = absBefore(String(NOW_SEC + 60));
    expect(evaluatePredicate(node, NOW_SEC)).toMatchObject({
      status: "claimable-until",
      claimableNow: true,
    });
    expect(evaluatePredicate(node, NOW_SEC + 60).status).toBe("never");
  });

  it("relBefore uses creation time; unknown without it", () => {
    const node = relBefore("7200");
    expect(evaluatePredicate(node, NOW_SEC, CREATED_SEC).status).toBe(
      "claimable-until"
    );
    expect(evaluatePredicate(node, NOW_SEC + 7200, CREATED_SEC).status).toBe(
      "never"
    );
    expect(evaluatePredicate(node, NOW_SEC).status).toBe("unknown");
  });

  it("not(absBefore) opens at the time", () => {
    const node = not(absBefore(String(NOW_SEC + 60)));
    expect(evaluatePredicate(node, NOW_SEC)).toMatchObject({
      status: "claimable-from",
      claimableNow: false,
    });
    expect(evaluatePredicate(node, NOW_SEC + 60).claimableNow).toBe(true);
  });

  it("window preset: before, inside, after", () => {
    const node = predicatePresets.window(NOW_SEC + 60, NOW_SEC + 3600);
    expect(evaluatePredicate(node, NOW_SEC).status).toBe("claimable-from");
    expect(evaluatePredicate(node, NOW_SEC + 60).status).toBe(
      "claimable-until"
    );
    expect(evaluatePredicate(node, NOW_SEC + 3600).status).toBe("never");
  });

  it("window with end before start is never satisfiable", () => {
    const node = predicatePresets.window(NOW_SEC + 3600, NOW_SEC + 60);
    expect(evaluatePredicate(node, NOW_SEC).status).toBe("never");
    expect(
      claimantWarnings([{ destination: "G1", predicate: node }], NOW_SEC)
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining("can never be satisfied"),
      ])
    );
  });

  it("not around and/or", () => {
    const node = not(
      or(absBefore(String(NOW_SEC - 60)), not(absBefore(String(NOW_SEC + 60))))
    );
    // True only in [NOW-60, NOW+60).
    expect(evaluatePredicate(node, NOW_SEC).claimableNow).toBe(true);
    expect(evaluatePredicate(node, NOW_SEC + 60).status).toBe("never");
    const andNode = not(
      and(not(absBefore(String(NOW_SEC - 60))), absBefore(String(NOW_SEC + 60)))
    );
    expect(evaluatePredicate(andNode, NOW_SEC).claimableNow).toBe(false);
    expect(evaluatePredicate(andNode, NOW_SEC + 60).claimableNow).toBe(true);
  });

  it("afterDelay preset opens relative to creation", () => {
    const node = predicatePresets.afterDelay(7200);
    expect(evaluatePredicate(node, NOW_SEC, CREATED_SEC).status).toBe(
      "claimable-from"
    );
    expect(
      evaluatePredicate(node, CREATED_SEC + 7200, CREATED_SEC).claimableNow
    ).toBe(true);
  });

  it("enforces depth limit and int64 range", () => {
    let deep = unconditional();
    for (let i = 0; i < 4; i += 1) deep = not(deep);
    expect(() => validatePredicate(deep)).toThrow(/at most 4 levels/);
    expect(() => validatePredicate(absBefore("9223372036854775808"))).toThrow(
      /64-bit/
    );
    // Beyond JS date range still evaluates exactly.
    expect(
      evaluatePredicate(absBefore("9223372036854775807"), NOW_SEC)
    ).toMatchObject({ status: "claimable-until", until: null });
  });

  it("classify handles and/or/rel via evaluator, unknown only malformed", () => {
    const json = {
      and: [
        { not: { abs_before: "2026-11-01T00:00:00.000Z" } },
        { abs_before: "2026-12-01T00:00:00.000Z" },
      ],
    };
    expect(classifyClaimPredicate(json, NOW).status).toBe("claimable");
    expect(
      classifyClaimPredicate({ rel_before: "7200" }, NOW, CREATED_SEC).status
    ).toBe("claimable");
    expect(classifyClaimPredicate({ rel_before: "7200" }, NOW).status).toBe(
      "unknown"
    );
    expect(classifyClaimPredicate({ bogus: 1 }, NOW).status).toBe("unknown");
  });
});

describe("predicate round trips (#776)", () => {
  const samples = [
    unconditional(),
    absBefore("1900000000"),
    relBefore("3600"),
    not(absBefore("1900000000")),
    predicatePresets.window(1800000000, 1900000000),
    or(relBefore("60"), not(absBefore("1900000000"))),
    and(not(relBefore("60")), absBefore("1900000000")),
  ];

  it("XDR encode/decode evaluates identically", () => {
    for (const node of samples) {
      const decoded = predicateFromXdr(
        StellarSdk.xdr.ClaimPredicate.fromXDR(
          predicateToXdr(node).toXDR("base64"),
          "base64"
        )
      );
      expect(decoded).toEqual(node);
      expect(evaluatePredicate(decoded, NOW_SEC, CREATED_SEC)).toEqual(
        evaluatePredicate(node, NOW_SEC, CREATED_SEC)
      );
    }
  });

  it("Horizon JSON encode/decode evaluates identically", () => {
    for (const node of samples) {
      const decoded = predicateFromHorizonJson(predicateToHorizonJson(node));
      expect(decoded).toEqual(node);
      expect(evaluatePredicate(decoded, NOW_SEC, CREATED_SEC)).toEqual(
        evaluatePredicate(node, NOW_SEC, CREATED_SEC)
      );
    }
  });

  it("renders plain language and tree", () => {
    const node = predicatePresets.window(1800000000, 1900000000);
    expect(describePredicate(node)).toContain("claimable from");
    expect(predicateTreeLines(node)[0]).toBe("AND");
    expect(describePredicate(unconditional())).toBe("claimable at any time");
  });

  it("reserve is one base reserve per claimant", () => {
    expect(claimableReserveStroops(3, 5000000)).toBe(15000000n);
    expect(() => claimableReserveStroops(11, 5000000)).toThrow(/1–10/);
  });

  it("warns on duplicates and unclaimable-after", () => {
    const warnings = claimantWarnings(
      [
        { destination: "G1", predicate: absBefore(String(NOW_SEC + 60)) },
        { destination: "G1", predicate: unconditional() },
      ],
      NOW_SEC
    );
    expect(warnings.join(" ")).toContain("Duplicate claimant");
    const locked = claimantWarnings(
      [{ destination: "G1", predicate: absBefore(String(NOW_SEC + 60)) }],
      NOW_SEC
    );
    expect(locked.join(" ")).toContain("nobody will be able to claim");
  });
});
