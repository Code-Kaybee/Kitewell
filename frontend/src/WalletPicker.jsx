import { useEffect, useState } from "react";
import QRCode from "qrcode";

const LIMITS = [
  ["signAuthEntry", "cannot sign Soroban authorization entries"],
  ["signMessage", "cannot sign messages"],
  ["reportNetwork", "does not report its network, so you confirm it"],
  ["reportAccountChanges", "does not report account switches, so reconnect after one"],
];

function walletLimits(capabilities) {
  return LIMITS.filter(([name]) => !capabilities?.[name]).map(([, text]) => text);
}

function PairingCode({ uri, onCopy }) {
  const [image, setImage] = useState(null);
  useEffect(() => {
    let current = true;
    QRCode.toDataURL(uri, { margin: 1, width: 240 })
      .then((url) => { if (current) setImage(url); })
      .catch(() => { if (current) setImage(null); });
    return () => { current = false; };
  }, [uri]);
  return (
    <div className="info-box" role="status">
      <span className="eyebrow">Scan with your wallet</span>
      {image && <img src={image} width={240} height={240} alt="WalletConnect pairing code" />}
      <code style={{ wordBreak: "break-all" }}>{uri}</code>
      <button className="btn btn--secondary btn--sm" type="button" onClick={() => onCopy(uri)}>
        Copy pairing code
      </button>
    </div>
  );
}

/** Choose a wallet. Each row says what that wallet cannot do. */
export default function WalletPicker({ options, onConnect, connecting = null, lastUsed = null, pairingUri = null, onCopy }) {
  return (
    <>
      <ul style={{ listStyle: "none", padding: 0, margin: 0 }} aria-label="Wallets">
        {options.map(({ id, name, kind, popup, capabilities, disabledReason, unavailableReason }) => {
          if (unavailableReason) {
            return <li key={id} className="info-box"><p className="muted">{unavailableReason}</p></li>;
          }
          const limits = walletLimits(capabilities);
          return (
            <li key={id} className="info-box">
              <div className="section__row">
                <button
                  className={id === (lastUsed ?? "freighter") ? "btn btn--primary" : "btn btn--secondary"}
                  type="button"
                  onClick={() => onConnect(id)}
                  disabled={Boolean(connecting) || Boolean(disabledReason)}
                >
                  {connecting === id ? "Connecting…" : `Connect ${name}`}
                </button>
                <span className="muted">{kind}{id === lastUsed ? " · last used" : ""}</span>
              </div>
              {disabledReason && <p className="muted">{disabledReason}</p>}
              {!disabledReason && limits.length > 0 && <p className="muted">{name} {limits.join("; ")}.</p>}
              {popup && !disabledReason && <p className="muted">Allow pop-ups for this site.</p>}
            </li>
          );
        })}
      </ul>
      {pairingUri && <PairingCode uri={pairingUri} onCopy={onCopy} />}
    </>
  );
}
