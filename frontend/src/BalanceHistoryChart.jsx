import { useState } from "react";
import { buildBalanceHistoryChart } from "./accountEffects";

function formatPointBalance(point) {
  if (point?.balance === null || point?.balance === undefined) {
    if (point?.reason === "history_gap") return "No Horizon history";
    if (point?.reason === "trustline_removed" || point?.reason === "trustline_not_open") {
      return "No trustline";
    }
    if (point?.reason === "account_not_created" || point?.reason === "account_not_open") {
      return "No account";
    }
    return "No data";
  }
  return point.balance;
}

/**
 * Plain SVG account balance chart (issue #854) with an accessible table view.
 * The component receives already-fetched data; it does not call the network.
 */
export function BalanceHistoryChart({ data, reserve = null, assetLabel = "" }) {
  const [view, setView] = useState("chart");
  const points = Array.isArray(data?.points)
    ? data.points
    : Array.isArray(data?.series)
      ? data.series
      : [];
  const label = assetLabel || data?.asset || "asset";
  const chart = buildBalanceHistoryChart({
    points,
    reserve,
    gap: data?.gap ?? null,
    from: data?.from ?? null,
    to: data?.to ?? null,
  });
  const hasGap = chart.gapRects.length > 0;

  return (
    <div className="balance-history">
      <div className="balance-history__toolbar">
        <div>
          <span className="eyebrow">Balance history</span>
          <p className="muted">
            {data?.asset ? `${label} · ${data.interval ?? "day"} interval` : "Reconstructed from account effects and fees."}
          </p>
        </div>
        <div className="balance-history__views" role="group" aria-label="Balance history view">
          <button
            type="button"
            className={`btn btn--sm ${view === "chart" ? "btn--primary" : "btn--secondary"}`}
            aria-pressed={view === "chart"}
            onClick={() => setView("chart")}
          >
            Chart view
          </button>
          <button
            type="button"
            className={`btn btn--sm ${view === "table" ? "btn--primary" : "btn--secondary"}`}
            aria-pressed={view === "table"}
            onClick={() => setView("table")}
          >
            Table view
          </button>
        </div>
      </div>

      {data?.warning && (
        <p className="muted balance-history__warning" role="status">
          {data.warning}
        </p>
      )}
      {data?.gap && (
        <p className="muted balance-history__gap-note" role="status">
          Horizon history starts at {data.gap.to}. The shaded area shows the gap before the
          earliest trustworthy point.
        </p>
      )}

      {view === "chart" ? (
        <svg
          className="balance-chart"
          role="img"
          aria-label={`Balance history chart for ${label}`}
          viewBox={`0 0 ${chart.width} ${chart.height}`}
          preserveAspectRatio="none"
        >
          <title>{`Balance history chart for ${label}`}</title>
          <desc>
            {points.length
              ? `${points.length} points from ${data?.from ?? points[0]?.closedAt ?? "start"} to ${data?.to ?? points.at(-1)?.closedAt ?? "end"}.`
              : "No balance history points."}
            {hasGap ? " Shaded areas mark gaps with no trustworthy history." : ""}
          </desc>
          <line
            className="balance-chart__axis"
            x1={chart.padding.left}
            y1={chart.padding.top}
            x2={chart.padding.left}
            y2={chart.padding.top + chart.plotHeight}
          />
          <line
            className="balance-chart__axis"
            x1={chart.padding.left}
            y1={chart.padding.top + chart.plotHeight}
            x2={chart.padding.left + chart.plotWidth}
            y2={chart.padding.top + chart.plotHeight}
          />
          {chart.gapRects.map((rect, index) => (
            <rect
              key={`gap-${index}-${rect.reason}`}
              className="balance-chart__gap"
              x={rect.x}
              y={rect.y}
              width={rect.width}
              height={rect.height}
            >
              <title>{`Gap: ${rect.reason === "page_cap" ? "effect history was capped" : "no trustworthy Horizon history"}`}</title>
            </rect>
          ))}
          {chart.reserveY !== null && (
            <>
              <line
                className="balance-chart__reserve"
                x1={chart.padding.left}
                y1={chart.reserveY}
                x2={chart.padding.left + chart.plotWidth}
                y2={chart.reserveY}
              />
              <text
                className="balance-chart__label"
                x={chart.padding.left + 4}
                y={Math.max(10, chart.reserveY - 4)}
              >
                Reserve
              </text>
            </>
          )}
          {chart.segments.map((segment, index) => (
            <path
              key={`segment-${index}`}
              className="balance-chart__line"
              d={segment.path}
              fill="none"
            />
          ))}
          {chart.latest && (
            <circle
              className="balance-chart__latest"
              cx={chart.latest.x}
              cy={chart.latest.y}
              r="3"
            />
          )}
          {chart.max !== undefined && (
            <text
              className="balance-chart__label"
              x={4}
              y={chart.padding.top + 8}
            >
              {data?.points?.some((point) => point.balance != null)
                ? data.points.find((point) => point.balance != null)?.balance
                : ""}
            </text>
          )}
        </svg>
      ) : (
        <div className="balance-history__table-wrap">
          <table className="balance-history__table">
            <caption>Balance history table for {label}</caption>
            <thead>
              <tr>
                <th scope="col">Closed at</th>
                <th scope="col">Ledger</th>
                <th scope="col">Balance</th>
              </tr>
            </thead>
            <tbody>
              {points.length === 0 ? (
                <tr>
                  <td colSpan={3}>No balance history points.</td>
                </tr>
              ) : (
                points.map((point, index) => (
                  <tr
                    key={`${point.closedAt ?? "point"}-${index}`}
                    className={point.balance == null ? "balance-history__break-row" : undefined}
                  >
                    <td>{point.closedAt ?? "—"}</td>
                    <td>{point.ledger ?? "—"}</td>
                    <td>{formatPointBalance(point)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

export default BalanceHistoryChart;
