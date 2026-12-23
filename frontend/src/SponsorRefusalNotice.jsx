export function SponsorRefusalNotice({ message, onSelfPay }) {
  if (!message) return null;
  return <p className="muted" role="alert">
    {message}{" "}
    <button className="btn btn--secondary" type="button" onClick={onSelfPay}>Use self-pay</button>
  </p>;
}
