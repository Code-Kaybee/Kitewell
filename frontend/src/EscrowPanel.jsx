import { useCallback, useEffect, useState } from "react";
import {
  claimWithOptionalTrustlineWithFreighter,
  createEscrowsWithFreighter,
} from "./freighter";
import {
  getClaimableBalanceById,
  getClaimableBalanceHistory,
  getClaimableBalancesForClaimant,
  getSponsoredClaimableBalances,
} from "./stellar";
import {
  escrowReserveSummary,
  escrowSummaryQrDataUrl,
  escrowSummaryText,
  incomingEscrows,
  loadEscrowRecords,
  mergeEscrowRecords,
  reclaimGate,
  reconcileEscrows,
  saveEscrowRecords,
  verifyBalanceIdsOnHorizon,
} from "./escrowFlow";
import { formatStroops } from "./accountReserve";
import { shortenAddress } from "./addressFormat";

/**
 * Time-boxed escrow panel (#777): create one or several escrows in a
 * single transaction, track them from Horizon state, reclaim after the
 * deadline, claim incoming escrows (adding a missing trustline in the
 * same transaction), and export a shareable read-only summary.
 */
export function EscrowPanel({
  publicKey,
  networkId,
  balances,
  baseReserveStroops,
  showToast,
}) {
  const [rows, setRows] = useState([
    { recipient: "", amount: "", assetKey: "native", deadline: "" },
  ]);
  const [escrows, setEscrows] = useState([]);
  const [incoming, setIncoming] = useState([]);
  const [busy, setBusy] = useState("");
  const [summary, setSummary] = useState(null);
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000));

  useEffect(() => {
    const timer = setInterval(
      () => setNowSec(Math.floor(Date.now() / 1000)),
      1000
    );
    return () => clearInterval(timer);
  }, []);

  const refresh = useCallback(async () => {
    if (!publicKey) {
      setEscrows([]);
      setIncoming([]);
      return;
    }
    const stored = loadEscrowRecords(networkId, publicKey);
    const [sponsored, claimable] = await Promise.all([
      getSponsoredClaimableBalances(publicKey).catch(() => []),
      getClaimableBalancesForClaimant(publicKey).catch(() => []),
    ]);
    const active = [...sponsored, ...claimable];
    const historyByBalanceId = {};
    await Promise.all(
      stored
        .filter((record) => !active.some((b) => b.id === record.balanceId))
        .map(async (record) => {
          historyByBalanceId[record.balanceId] =
            await getClaimableBalanceHistory(record.balanceId);
        })
    );
    setEscrows(
      reconcileEscrows({
        records: stored,
        activeBalances: active,
        historyByBalanceId,
        account: publicKey,
        nowSec: Math.floor(Date.now() / 1000),
      })
    );
    setIncoming(
      incomingEscrows(claimable, publicKey, Math.floor(Date.now() / 1000))
    );
  }, [publicKey, networkId]);

  useEffect(() => {
    // Load escrow state from Horizon when the account/network changes.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    refresh().catch(() => {});
  }, [refresh]);

  const assetFor = (assetKey) => {
    const selected = (balances || []).find((b) => b.key === assetKey);
    if (!selected) return null;
    return selected.isNative
      ? { isNative: true }
      : { isNative: false, code: selected.code, issuer: selected.issuer };
  };

  const handleCreate = async (event) => {
    event.preventDefault();
    if (!publicKey) return showToast("Connect Freighter first.", "error");
    setBusy("create");
    try {
      const escrowInputs = rows.map((row) => {
        const asset = assetFor(row.assetKey);
        if (!asset) throw new Error("Choose an asset you hold.");
        const deadlineSec = Math.floor(Date.parse(row.deadline) / 1000);
        if (!Number.isFinite(deadlineSec)) {
          throw new Error("Choose an escrow deadline.");
        }
        return {
          recipient: row.recipient.trim(),
          amount: row.amount,
          asset,
          deadlineSec: String(deadlineSec),
        };
      });
      const { result, balanceIds } = await createEscrowsWithFreighter({
        publicKey,
        escrows: escrowInputs,
      });
      const verdicts = await verifyBalanceIdsOnHorizon(
        balanceIds,
        getClaimableBalanceById
      );
      const records = escrowInputs.map((input, index) => ({
        balanceId: balanceIds[index],
        sender: publicKey,
        recipient: input.recipient,
        deadlineSec: input.deadlineSec,
        amount: input.amount,
        asset: input.asset.isNative ? "XLM" : input.asset.code,
        txHash: result.hash,
        verified: verdicts[index]?.verified ?? false,
      }));
      saveEscrowRecords(
        networkId,
        publicKey,
        mergeEscrowRecords(loadEscrowRecords(networkId, publicKey), records)
      );
      showToast(
        `${records.length} escrow${records.length === 1 ? "" : "s"} created · ${result.hash.slice(0, 12)}…`,
        "success"
      );
      await refresh();
    } catch (err) {
      showToast(err.message || "Could not create escrow.", "error");
    } finally {
      setBusy("");
    }
  };

  const handleClaim = async (escrow, isReclaim) => {
    setBusy(escrow.balanceId);
    try {
      const needsTrustline =
        !isReclaim &&
        escrow.asset &&
        escrow.asset !== "XLM" &&
        !(balances || []).some((b) => b.code === escrow.asset);
      await claimWithOptionalTrustlineWithFreighter(
        publicKey,
        escrow.balanceId,
        needsTrustline
          ? { isNative: false, code: escrow.asset, issuer: escrow.issuer }
          : null
      );
      showToast(isReclaim ? "Escrow reclaimed." : "Escrow claimed.", "success");
      await refresh();
    } catch (err) {
      showToast(err.message || "Could not claim escrow.", "error");
    } finally {
      setBusy("");
    }
  };

  const showSummary = async (record) => {
    const text = escrowSummaryText(record, networkId);
    const qr = await escrowSummaryQrDataUrl(record, networkId).catch(() => null);
    setSummary({ text, qr });
  };

  const firstDeadline = Math.floor(Date.parse(rows[0]?.deadline) / 1000);
  const reserve =
    baseReserveStroops != null
      ? escrowReserveSummary(
          baseReserveStroops,
          Number.isFinite(firstDeadline) ? firstDeadline : nowSec
        )
      : null;

  return (
    <div className="section">
      <h3 className="subhead">Time-boxed escrow</h3>
      <p className="muted">
        The recipient can claim until the deadline; after it, you can reclaim.
        {reserve
          ? ` Reserve locked per escrow: ${formatStroops(reserve.reserveStroops)} XLM, returned ${reserve.returnsWhen}.`
          : " Two base reserves are locked per escrow, returned on claim or reclaim."}
      </p>
      <form className="form" onSubmit={handleCreate}>
        {rows.map((row, index) => (
          <fieldset key={index} className="section">
            <legend>Escrow {index + 1}</legend>
            <label className="label">
              Recipient (G…)
              <input
                className="input"
                value={row.recipient}
                onChange={(event) =>
                  setRows((all) =>
                    all.map((r, i) =>
                      i === index ? { ...r, recipient: event.target.value } : r
                    )
                  )
                }
                required
              />
            </label>
            <label className="label">
              Amount
              <input
                className="input"
                value={row.amount}
                onChange={(event) =>
                  setRows((all) =>
                    all.map((r, i) =>
                      i === index ? { ...r, amount: event.target.value } : r
                    )
                  )
                }
                required
              />
            </label>
            <label className="label">
              Asset
              <select
                className="input"
                value={row.assetKey}
                onChange={(event) =>
                  setRows((all) =>
                    all.map((r, i) =>
                      i === index ? { ...r, assetKey: event.target.value } : r
                    )
                  )
                }
              >
                {(balances || []).map((balance) => (
                  <option key={balance.key} value={balance.key}>
                    {balance.code} — {balance.balance}
                  </option>
                ))}
              </select>
            </label>
            <label className="label">
              Deadline
              <input
                className="input"
                type="datetime-local"
                value={row.deadline}
                onChange={(event) =>
                  setRows((all) =>
                    all.map((r, i) =>
                      i === index ? { ...r, deadline: event.target.value } : r
                    )
                  )
                }
                required
              />
            </label>
          </fieldset>
        ))}
        <div className="section__actions">
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            onClick={() =>
              setRows((all) => [
                ...all,
                { recipient: "", amount: "", assetKey: "native", deadline: "" },
              ])
            }
          >
            Add another escrow (same transaction)
          </button>{" "}
          <button
            type="submit"
            className="btn btn--primary"
            disabled={busy === "create"}
          >
            {busy === "create" ? "Creating…" : "Create escrow"}
          </button>
        </div>
      </form>

      <h4 className="subhead">Your escrows</h4>
      {escrows.length === 0 ? (
        <p className="muted">No escrows tracked for this account.</p>
      ) : (
        <ul className="balance-list">
          {escrows.map((escrow) => {
            const gate = reclaimGate(escrow, nowSec);
            return (
              <li key={escrow.balanceId} className="balance-row">
                <div>
                  <strong>
                    {escrow.amount} {escrow.asset}
                  </strong>{" "}
                  <span className="muted">
                    to {shortenAddress(escrow.recipient)} · {escrow.state}
                    {escrow.state === "awaiting-claim" &&
                      ` · reclaimable in ${gate.secondsUntilReclaim}s`}
                    {gate.nearDeadline &&
                      " · near deadline — ledger time decides"}
                    {escrow.claimingTx &&
                      ` · tx ${escrow.claimingTx.slice(0, 12)}…`}
                  </span>
                </div>
                <div className="section__actions">
                  {escrow.sender === publicKey && escrow.reclaimable && (
                    <button
                      type="button"
                      className="btn btn--primary btn--sm"
                      disabled={busy === escrow.balanceId}
                      onClick={() => handleClaim(escrow, true)}
                    >
                      Reclaim
                    </button>
                  )}{" "}
                  <button
                    type="button"
                    className="btn btn--secondary btn--sm"
                    onClick={() => showSummary(escrow)}
                  >
                    Share summary
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <h4 className="subhead">Incoming escrows</h4>
      {incoming.length === 0 ? (
        <p className="muted">No incoming escrows.</p>
      ) : (
        <ul className="balance-list">
          {incoming.map((escrow) => (
            <li key={escrow.balanceId} className="balance-row">
              <div>
                <strong>
                  {escrow.amount} {escrow.asset}
                </strong>{" "}
                <span className="muted">
                  from {shortenAddress(escrow.sender)} ·{" "}
                  {escrow.claimable
                    ? `${escrow.secondsLeft}s left to claim`
                    : "deadline passed"}
                </span>
              </div>
              {escrow.claimable && (
                <button
                  type="button"
                  className="btn btn--primary btn--sm"
                  disabled={busy === escrow.balanceId}
                  onClick={() => handleClaim(escrow, false)}
                >
                  Claim
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      {summary && (
        <div className="info-box">
          <pre>{summary.text}</pre>
          {summary.qr && <img src={summary.qr} alt="Escrow summary QR code" />}
        </div>
      )}
      <button
        type="button"
        className="btn btn--secondary btn--sm"
        onClick={() => refresh().catch(() => {})}
      >
        Refresh escrows from Horizon
      </button>
    </div>
  );
}
