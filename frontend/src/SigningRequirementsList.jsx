/**
 * Who must sign a transaction and at which threshold level.
 *
 * Takes either the static requirements from `deriveSigningRequirements`
 * (account, level, operations) or an evaluation from
 * `evaluateSigningRequirements`, which adds the weight needed and signed.
 */
function RequirementRows({ rows }) {
  return (
    <ul className="signature-list">
      {rows.map((row) => (
        <li key={row.account}>
          <code>{row.account}</code> · {row.level} threshold
          {row.needed !== undefined && (
            <>
              {" "}
              · weight {row.signedWeight} of {row.needed} {row.met ? "(met)" : "(not met)"}
            </>
          )}
          {row.operations.length > 0
            ? ` · operation${row.operations.length > 1 ? "s" : ""} ${row.operations
                .map((index) => index + 1)
                .join(", ")}`
            : " · fee and sequence"}
          {row.createdInTransaction && " · created earlier in this transaction"}
          {row.otherSigners?.length > 0 &&
            ` · ${row.otherSigners.length} non-key signer(s) not counted`}
        </li>
      ))}
    </ul>
  );
}

export default function SigningRequirementsList({ requirements }) {
  if (!requirements) return null;
  return (
    <div className="info-box">
      <span className="eyebrow">
        {requirements.isFeeBump ? "Signing requirements · fee source" : "Signing requirements"}
      </span>
      <RequirementRows rows={requirements.accounts} />
      {requirements.unknown?.length > 0 && (
        <p className="muted">Could not load: {requirements.unknown.join(", ")}</p>
      )}
      {requirements.inner && (
        <>
          <span className="eyebrow">Inner transaction</span>
          <RequirementRows rows={requirements.inner.accounts} />
        </>
      )}
    </div>
  );
}
