import { openNetworkHealth } from "./networkHealthPanelStore";

function diagnosticText(value) {
  if (value == null) return "—";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function isStaleSequenceFailure(failure) {
  if (/bad[_-]?seq/i.test(String(failure?.transactionCode ?? ""))) return true;
  return (failure?.operations ?? []).some((operation) => /bad[_-]?seq/i.test(String(operation?.code ?? "")));
}

function NetworkHealthLink({ onOpen }) {
  return (
    <p className="transaction-failure__network-health">
      <button
        type="button"
        className="btn btn--secondary btn--sm"
        onClick={() => {
          if (typeof onOpen === "function") onOpen();
          else openNetworkHealth();
        }}
      >
        Check network health
      </button>
    </p>
  );
}

export default function TransactionFailureNotice({ failure, onOpenNetworkHealth }) {
  if (!failure) return null;

  if (failure.soroban) {
    const decoded = failure.soroban;
    const diagnostics = decoded.diagnostics ?? [];
    return (
      <section className="info-box info-box--warning" role="alert">
        <span className="eyebrow">Transaction failed</span>
        <p>{decoded.message}</p>
        {decoded.contractId && (
          <p>
            Contract <code>{decoded.contractId}</code>
            {decoded.functionName ? ` · ${decoded.functionName}` : ""}
          </p>
        )}
        {diagnostics.length > 0 && (
          <details>
            <summary>details</summary>
            <ul className="transaction-failure__operations">
              {diagnostics.map((row, index) => (
                <li key={`${row.contractId || "event"}-${index}`}>
                  {row.contractId || "host"} · {diagnosticText(row.topics)} ·{" "}
                  {diagnosticText(row.data)}
                </li>
              ))}
            </ul>
          </details>
        )}
        <NetworkHealthLink onOpen={onOpenNetworkHealth} />
      </section>
    );
  }

  const operations = failure.operations ?? [];

  return (
    <section className="info-box info-box--warning" role="alert">
      <span className="eyebrow">Transaction failed</span>
      {operations.length > 0 ? (
        <ul className="transaction-failure__operations">
          {operations.map(({ index, code, explanation }) => (
            <li key={`${index}-${code}`}>
              Operation index {index} · <code>{code}</code>
              {explanation ? ` — ${explanation}` : ""}
            </li>
          ))}
        </ul>
      ) : (
        <p>Transaction-level failure; no operation index was returned.</p>
      )}
      {failure.transactionCode && (
        <p>
          Transaction result code: <code>{failure.transactionCode}</code>
          {failure.transactionExplanation
            ? ` — ${failure.transactionExplanation}`
            : ""}
        </p>
      )}
      {isStaleSequenceFailure(failure) && <NetworkHealthLink onOpen={onOpenNetworkHealth} />}
    </section>
  );
}
