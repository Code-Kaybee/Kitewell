import { afterEach, describe, expect, it, vi } from "vitest";
import { requestSponsoredFeeBump } from "./api";

const response = (body, ok = true) => ({ ok, json: async () => body });

afterEach(() => vi.unstubAllGlobals());

describe("wallet sponsored fee bump", () => {
  it("signs a challenge, binds the session and submits the already signed inner XDR", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({ id: "challenge", xdr: "challenge-xdr" }))
      .mockResolvedValueOnce(response({ token: "session-token" }))
      .mockResolvedValueOnce(response({ hash: "outer-hash", submitted: true }));
    vi.stubGlobal("fetch", fetchMock);
    const sign = vi.fn().mockResolvedValue("signed-challenge");
    const result = await requestSponsoredFeeBump("GACCOUNT", "signed-inner", "TESTNET", sign);
    expect(result).toEqual({ hash: "outer-hash", submitted: true });
    expect(sign).toHaveBeenCalledWith("challenge-xdr");
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ id: "challenge", xdr: "signed-challenge" });
    expect(fetchMock.mock.calls[2][1].headers.Authorization).toBe("Bearer session-token");
    expect(JSON.parse(fetchMock.mock.calls[2][1].body)).toEqual({ innerXdr: "signed-inner", network: "TESTNET", submit: true });
  });

  it("surfaces the policy refusal for display", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(response({ id: "challenge", xdr: "challenge-xdr" }))
      .mockResolvedValueOnce(response({ token: "session-token" }))
      .mockResolvedValueOnce(response({ error: "Sponsor quota reached.", rule: "subject_quota" }, false));
    vi.stubGlobal("fetch", fetchMock);
    await expect(requestSponsoredFeeBump("GACCOUNT", "signed-inner", "TESTNET", async () => "signed-challenge"))
      .rejects.toMatchObject({ message: "Sponsor quota reached.", rule: "subject_quota" });
  });
});
