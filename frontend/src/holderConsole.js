const SCALE = 10_000_000n;

function toScaledAmount(value) {
  const text = String(value ?? "0").trim();
  if (!/^\d+(?:\.\d{1,7})?$/.test(text)) return null;
  const [whole, fraction = ""] = text.split(".");
  return BigInt(whole) * SCALE + BigInt(fraction.padEnd(7, "0"));
}

function formatScaledAmount(value) {
  return `${value / SCALE}.${String(value % SCALE).padStart(7, "0")}`;
}

export function validateHolderClawbackAmount(holder, amount) {
  const amountStroops = toScaledAmount(amount);
  const balanceStroops = toScaledAmount(holder?.balance);
  const sellingLiabilitiesStroops = toScaledAmount(
    holder?.sellingLiabilities ?? "0"
  );
  if (
    amountStroops === null ||
    balanceStroops === null ||
    sellingLiabilitiesStroops === null ||
    amountStroops <= 0n
  ) {
    throw new Error("Clawback amount and holder balance must be valid positive amounts.");
  }
  if (amountStroops > balanceStroops) {
    throw new Error(`Clawback amount exceeds ${holder.holder}'s balance.`);
  }
  if (amountStroops + sellingLiabilitiesStroops > balanceStroops) {
    throw new Error(
      `Clawback amount would leave ${holder.holder}'s selling liabilities uncovered.`
    );
  }
  return formatScaledAmount(amountStroops);
}

export function holderAuthorizationState(holder) {
  if (holder?.isAuthorized === true) return "authorized";
  if (holder?.isAuthorizedToMaintainLiabilities === true) {
    return "maintain-liabilities";
  }
  if (holder?.isAuthorized === false) return "frozen";
  return "unknown";
}

export function filterAndSortHolders(
  holders,
  { state = "all", balanceOrder = "desc", search = "" } = {}
) {
  const normalizedSearch = String(search).trim().toLowerCase();
  const filtered = (Array.isArray(holders) ? holders : []).filter((holder) => {
    const authState = holderAuthorizationState(holder);
    if (
      state === "awaiting" &&
      !(authState === "frozen" && toScaledAmount(holder.balance) === 0n)
    ) {
      return false;
    }
    if (state === "authorized" && authState !== "authorized") return false;
    if (state === "maintain-liabilities" && authState !== "maintain-liabilities") {
      return false;
    }
    if (state === "frozen" && authState !== "frozen") return false;
    if (state === "non-zero" && toScaledAmount(holder.balance) === 0n) {
      return false;
    }
    return (
      !normalizedSearch ||
      `${holder.assetCode} ${holder.holder}`.toLowerCase().includes(normalizedSearch)
    );
  });

  const direction = balanceOrder === "asc" ? 1n : -1n;
  return filtered.sort((left, right) => {
    const leftBalance = toScaledAmount(left.balance);
    const rightBalance = toScaledAmount(right.balance);
    if (leftBalance === null || rightBalance === null) {
      return String(left.holder).localeCompare(String(right.holder));
    }
    if (leftBalance === rightBalance) {
      return String(left.holder).localeCompare(String(right.holder));
    }
    if (leftBalance < rightBalance) return Number(-direction);
    return Number(direction);
  });
}

export function holderTotals(holders) {
  const totals = {
    authorized: 0n,
    "maintain-liabilities": 0n,
    frozen: 0n,
    unknown: 0n,
  };
  for (const holder of Array.isArray(holders) ? holders : []) {
    const balance = toScaledAmount(holder.balance);
    if (balance === null) continue;
    totals[holderAuthorizationState(holder)] += balance;
  }
  return Object.fromEntries(
    Object.entries(totals).map(([state, balance]) => [
      state,
      formatScaledAmount(balance),
    ])
  );
}

export function circulatingHolderSupply(holders) {
  const totals = holderTotals(holders);
  return formatScaledAmount(
    toScaledAmount(totals.authorized) +
      toScaledAmount(totals["maintain-liabilities"])
  );
}

export function buildHolderCsv(holders) {
  const columns = [
    ["assetCode", "Asset"],
    ["holder", "Holder"],
    ["balance", "Balance"],
    ["limit", "Limit"],
    ["authState", "Authorization state"],
    ["isClawbackEnabled", "Clawback enabled"],
    ["sellingLiabilities", "Selling liabilities"],
    ["buyingLiabilities", "Buying liabilities"],
    ["sponsor", "Sponsor"],
  ];
  const escape = (value) => `"${String(value ?? "").replaceAll('"', '""')}"`;
  const lines = [
    columns.map(([, label]) => escape(label)).join(","),
    ...(Array.isArray(holders) ? holders : []).map((holder) =>
      columns
        .map(([key]) =>
          escape(key === "authState" ? holderAuthorizationState(holder) : holder[key])
        )
        .join(",")
    ),
  ];
  return `${lines.join("\r\n")}\r\n`;
}
