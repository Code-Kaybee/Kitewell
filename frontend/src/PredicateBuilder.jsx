import {
  MAX_PREDICATE_DEPTH,
  absBefore,
  and,
  describePredicate,
  not,
  or,
  predicatePresets,
  predicateTreeLines,
  relBefore,
  unconditional,
} from "./claimPredicate";

const NODE_TYPES = [
  ["unconditional", "Unconditional"],
  ["absBefore", "Before absolute time"],
  ["relBefore", "Within seconds of creation"],
  ["not", "NOT"],
  ["and", "AND"],
  ["or", "OR"],
];

function defaultNode(type) {
  const nowSec = Math.floor(Date.now() / 1000);
  switch (type) {
    case "absBefore":
      return absBefore(String(nowSec + 86400));
    case "relBefore":
      return relBefore("86400");
    case "not":
      return not(absBefore(String(nowSec + 86400)));
    case "and":
      return and(
        not(absBefore(String(nowSec))),
        absBefore(String(nowSec + 86400))
      );
    case "or":
      return or(unconditional(), absBefore(String(nowSec + 86400)));
    default:
      return unconditional();
  }
}

function toLocalInput(unixSec) {
  const ms = Number(unixSec) * 1000;
  if (!Number.isFinite(ms)) return "";
  const date = new Date(ms);
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * Recursive predicate tree editor (#776). `value` is a claimPredicate
 * model node; `onChange` receives the next node. Nesting controls are
 * disabled at the protocol depth limit.
 */
export function PredicateBuilder({ value, onChange, depth = 1, label }) {
  const atMaxDepth = depth >= MAX_PREDICATE_DEPTH;
  const options = NODE_TYPES.filter(
    ([type]) => !atMaxDepth || ["unconditional", "absBefore", "relBefore"].includes(type)
  );

  return (
    <div className="predicate-builder" style={{ marginLeft: depth > 1 ? 16 : 0 }}>
      <label className="label">
        {label || "Predicate"}
        <select
          className="input input--compact"
          value={value.type}
          onChange={(event) => onChange(defaultNode(event.target.value))}
        >
          {options.map(([type, text]) => (
            <option key={type} value={type}>
              {text}
            </option>
          ))}
        </select>
      </label>

      {value.type === "absBefore" && (
        <label className="label">
          Before (local time)
          <input
            className="input input--compact"
            type="datetime-local"
            value={toLocalInput(value.time)}
            onChange={(event) => {
              const ms = Date.parse(event.target.value);
              if (!Number.isNaN(ms)) {
                onChange(absBefore(String(Math.floor(ms / 1000))));
              }
            }}
          />
        </label>
      )}
      {value.type === "relBefore" && (
        <label className="label">
          Seconds after creation
          <input
            className="input input--compact"
            type="number"
            min="0"
            value={value.seconds}
            onChange={(event) => onChange(relBefore(event.target.value || "0"))}
          />
        </label>
      )}
      {value.type === "not" && (
        <PredicateBuilder
          value={value.child}
          depth={depth + 1}
          label="Not this"
          onChange={(child) => onChange(not(child))}
        />
      )}
      {(value.type === "and" || value.type === "or") &&
        value.children.map((child, index) => (
          <PredicateBuilder
            key={index}
            value={child}
            depth={depth + 1}
            label={`${value.type.toUpperCase()} side ${index + 1}`}
            onChange={(next) => {
              const children = [...value.children];
              children[index] = next;
              onChange(value.type === "and" ? and(...children) : or(...children));
            }}
          />
        ))}
      {depth === 1 && (
        <div className="predicate-builder__presets">
          <span className="muted">Presets:</span>{" "}
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            onClick={() => {
              const nowSec = Math.floor(Date.now() / 1000);
              onChange(predicatePresets.window(nowSec, nowSec + 7 * 86400));
            }}
          >
            Window (7 days)
          </button>{" "}
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            onClick={() => onChange(predicatePresets.afterDelay(86400))}
          >
            After a delay (1 day)
          </button>{" "}
          <button
            type="button"
            className="btn btn--secondary btn--sm"
            onClick={() =>
              onChange(
                predicatePresets.untilDeadline(
                  Math.floor(Date.now() / 1000) + 7 * 86400
                )
              )
            }
          >
            Until deadline (7 days)
          </button>
          <p className="muted">{describePredicate(value)}</p>
          <pre className="muted">{predicateTreeLines(value).join("\n")}</pre>
        </div>
      )}
    </div>
  );
}
