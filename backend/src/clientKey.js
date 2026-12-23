import { isIP } from "node:net";

/**
 * Who a request is counted as: one key per client address, normalised so that
 * one client cannot appear as many.
 */

/** A home or office connection is usually given a whole /64 to pick from. */
export const DEFAULT_IPV6_PREFIX = 64;

/** The eight 16-bit groups of a valid IPv6 address. */
function ipv6Groups(address) {
  let text = address.split("%")[0]; // drop a zone id such as %en0
  const dotted = text.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (dotted) {
    const [a, b, c, d] = dotted.slice(2).map(Number);
    text = `${dotted[1]}${(a * 256 + b).toString(16)}:${(c * 256 + d).toString(16)}`;
  }
  const [head, tail] = text.split("::");
  const parse = (part) => (part ? part.split(":").map((group) => parseInt(group, 16)) : []);
  const left = parse(head);
  if (tail === undefined) return left;
  const right = parse(tail);
  return [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
}

/** Drop a port: `192.0.2.1:443`, `[2001:db8::1]` or `[2001:db8::1]:443`. */
function withoutPort(text) {
  const bracketed = text.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (bracketed) return bracketed[1];
  const v4 = text.match(/^(\d+\.\d+\.\d+\.\d+):\d+$/);
  return v4 ? v4[1] : text;
}

/**
 * Normalise an address to its rate-limit key, or `null` when it is not an
 * address at all.
 *
 * @param {unknown} value Address, optionally with a port.
 * @param {number} [ipv6Prefix] Leading bits that identify an IPv6 client.
 * @returns {string|null}
 */
export function addressKey(value, ipv6Prefix = DEFAULT_IPV6_PREFIX) {
  if (typeof value !== "string") return null;
  const address = withoutPort(value.trim());
  const version = isIP(address);
  if (version === 4) return address;
  if (version !== 6) return null;

  const groups = ipv6Groups(address);
  // ::ffff:a.b.c.d is an IPv4 client on a dual-stack socket.
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join(".");
  }
  const masked = groups.map((group, index) => {
    const bits = Math.min(16, Math.max(0, ipv6Prefix - index * 16));
    return group & (0xffff << (16 - bits)) & 0xffff;
  });
  return `${masked.map((group) => group.toString(16)).join(":")}/${ipv6Prefix}`;
}

/**
 * The client's key. `req.ip` already honours the app's `trust proxy` setting,
 * so forwarded headers only count when a trusted proxy sent them. If that
 * yields something that is not an address, the connecting peer is used, so
 * junk in the header cannot mint fresh keys.
 */
export function clientKey(req, ipv6Prefix = DEFAULT_IPV6_PREFIX) {
  return (
    addressKey(req.ip, ipv6Prefix) ??
    addressKey(req.socket?.remoteAddress, ipv6Prefix) ??
    "unknown"
  );
}

/**
 * Parse `TRUST_PROXY` into a value for Express's `trust proxy`: a hop count, or
 * a comma-separated list of addresses and CIDR ranges. Blank and `0` trust
 * nothing. `true` is refused: trusting every hop lets a client choose its key.
 *
 * @returns {number|string[]|false}
 */
export function parseTrustProxy(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (text === "" || text === "0") return false;
  if (/^\d+$/.test(text)) return Number(text);

  const ranges = text.split(",").map((range) => range.trim()).filter(Boolean);
  for (const range of ranges) {
    const [address, bits, extra] = range.split("/");
    const version = isIP(address);
    const max = version === 4 ? 32 : 128;
    const validBits = bits === undefined || (/^\d+$/.test(bits) && Number(bits) >= 1 && Number(bits) <= max);
    if (!version || extra !== undefined || !validBits) {
      throw new Error(
        `Invalid TRUST_PROXY "${range}": use a number of proxy hops, or a comma-separated list of addresses or CIDR ranges.`,
      );
    }
  }
  return ranges;
}
