import { useState } from "react";
import { shortenAddress } from "./addressFormat.js";

/**
 * One address renderer for the Lab. It shows the shortened form by default
 * and can switch to the full address in place.
 */
export function AddressDisplay({
  address,
  leading = 6,
  trailing = 6,
  full,
  defaultFull = false,
  onFullChange,
  toggleable = true,
  className = "",
  valueClassName = "",
  title,
  ariaLabel,
}) {
  const [internalFull, setInternalFull] = useState(Boolean(defaultFull));
  if (typeof address !== "string" || !address.trim()) return null;
  const value = address.trim();
  const isFull = full === undefined ? internalFull : Boolean(full);
  const canToggle = toggleable && value.length > leading + trailing;

  const toggle = (event) => {
    event?.stopPropagation?.();
    const next = !isFull;
    if (full === undefined) setInternalFull(next);
    onFullChange?.(next);
  };

  return (
    <span className={`address-display${className ? ` ${className}` : ""}`}>
      <code
        className={valueClassName || undefined}
        title={title ?? (isFull ? undefined : value)}
        aria-label={ariaLabel}
      >
        {isFull ? value : shortenAddress(value, leading, trailing)}
      </code>
      {canToggle && (
        <button
          type="button"
          className="address-display__toggle"
          aria-label={
            isFull
              ? `Show short address for ${value}`
              : `Show full address for ${value}`
          }
          aria-pressed={isFull}
          onClick={toggle}
        >
          {isFull ? "Short" : "Full"}
        </button>
      )}
    </span>
  );
}

export default AddressDisplay;
