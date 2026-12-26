import {
  addressBlocks,
  baseAccountOf,
  differingPositions,
} from "./lookalike.js";

function AddressBlocks({ address, compareTo, label }) {
  const blocks = addressBlocks(address, 4);
  const differing = new Set(
    compareTo ? differingPositions(address, compareTo) : []
  );
  return (
    <div className="address-blocks" aria-label={`${label}: ${address}`}>
      {blocks.map((block, blockIndex) => {
        const start = blockIndex * 4;
        return (
          <span
            className="address-block"
            key={`${blockIndex}-${block}`}
            aria-hidden="true"
          >
            {[...block].map((character, characterIndex) => {
              const position = start + characterIndex;
              const isDifferent = differing.has(position);
              return (
                <span
                  key={position}
                  className={
                    isDifferent
                      ? "address-block__char address-block__char--diff"
                      : "address-block__char"
                  }
                  data-diff={isDifferent ? "true" : undefined}
                >
                  {character}
                </span>
              );
            })}
          </span>
        );
      })}
    </div>
  );
}

/**
 * Blocking confirmation screen for a destination that looks like a known
 * counterparty. Both full base accounts appear in four-character blocks and
 * every differing character is highlighted.
 */
export function LookalikeConfirmation({
  candidate,
  matches = [],
  onConfirm,
  onCancel,
  title = "Destination resembles a known counterparty",
}) {
  const candidateBase = baseAccountOf(candidate);
  const first = matches[0];
  const warning = first?.label
    ? `This destination is not ${first.label}. Its full address differs from the saved address.`
    : "This destination is not the known counterparty. Its full address differs from the known address.";

  return (
    <div
      className="info-box info-box--warning lookalike-confirm"
      role="alertdialog"
      aria-modal="false"
      aria-labelledby="lookalike-confirm-title"
      aria-describedby="lookalike-confirm-description"
    >
      <span className="eyebrow">Look-alike destination</span>
      <h3 id="lookalike-confirm-title">{title}</h3>
      <p id="lookalike-confirm-description" role="alert">
        {warning} Check both full addresses and the highlighted differences
        before you continue.
      </p>
      {matches.map((match, index) => {
        const knownBase =
          match.baseAccount || baseAccountOf(match.address) || match.address;
        return (
          <div
            className="lookalike-compare"
            key={`${knownBase}-${index}`}
          >
            <div className="lookalike-compare__row">
              <span className="metadata-label">Destination</span>
              <AddressBlocks
                address={candidateBase || candidate}
                compareTo={knownBase}
                label="Destination"
              />
            </div>
            <div className="lookalike-compare__row">
              <span className="metadata-label">
                Known counterparty
                {match.label ? `: ${match.label}` : ""}
              </span>
              <AddressBlocks
                address={knownBase}
                compareTo={candidateBase || candidate}
                label={match.label || "Known counterparty"}
              />
              {match.kind === "federation" && match.address.includes("*") && (
                <span className="muted">
                  Federation name {match.address} resolves to this account.
                </span>
              )}
            </div>
          </div>
        );
      })}
      <div className="section__row">
        <button
          className="btn btn--primary btn--sm"
          type="button"
          onClick={onConfirm}
        >
          Confirm and continue
        </button>
        <button
          className="btn btn--secondary btn--sm"
          type="button"
          onClick={onCancel}
        >
          Cancel
        </button>
      </div>
    </div>
  );
}

export default LookalikeConfirmation;
