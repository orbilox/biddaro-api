// Approximate USD exchange rates for tier bucketing (not for financial calculation)
const USD_RATES: Record<string, number> = { USD: 1, INR: 0.012, AED: 0.272, SGD: 0.74 };

/**
 * Returns the connect cost for a job based on its budget.
 * - Negotiable budget  → 2 connects (or 4 if priority)
 * - < $500 equivalent → 2 connects (small)
 * - $500–$5,000       → 4 connects (medium)
 * - > $5,000          → 6 connects (large)
 * Priority adds +2 to base cost.
 */
export function getConnectCost(budget: number, budgetType: string, currency: string, isPriority = false): number {
  if (budgetType === 'negotiable') return isPriority ? 4 : 2;
  const usd = budget * (USD_RATES[currency] ?? 1);
  let base = usd < 500 ? 2 : usd <= 5000 ? 4 : 6;
  return isPriority ? base + 2 : base;
}

/**
 * Global free-bidding switch.
 *
 * While the marketplace is building liquidity, charging connects per bid taxes
 * the exact behaviour we need most (88% of open jobs had zero bids, and the
 * revenue being protected was ~0). Set FREE_BIDDING=true to make every bid
 * free — no redeploy needed — and unset it to resume charging.
 */
export function isFreeBiddingEnabled(): boolean {
  return process.env.FREE_BIDDING === 'true';
}

/**
 * The cost a contractor actually pays to bid.
 *
 * Single source of truth for both the cost preview and the charge itself.
 * These previously disagreed: isSponsored (free-to-bid) was honoured in the
 * preview endpoint but still charged connects in createBid.
 */
export function resolveConnectCost(opts: {
  budget: number;
  budgetType?: string | null;
  currency?: string | null;
  isPriority?: boolean;
  isSponsored?: boolean | null;
}): number {
  if (isFreeBiddingEnabled()) return 0;
  if (opts.isSponsored) return 0;
  return getConnectCost(
    opts.budget,
    opts.budgetType ?? 'fixed',
    opts.currency ?? 'USD',
    opts.isPriority === true,
  );
}

// ─── Multi-currency connect packages ─────────────────────────────────────────
// Prices are stored in each currency's SMALLEST unit (INR paise, AED fils,
// SGD cents). These are hand-set clean local prices, NOT a live FX conversion,
// so the per-connect discount curve stays monotonic in every currency.

export type ConnectCurrency = 'INR' | 'AED' | 'SGD';

export const SUPPORTED_CURRENCIES: ConnectCurrency[] = ['INR', 'AED', 'SGD'];
export const DEFAULT_CURRENCY: ConnectCurrency = 'INR';

export const CURRENCY_META: Record<
  ConnectCurrency,
  { symbol: string; code: string; minorPerMajor: number; gateway: 'razorpay' | 'stripe' }
> = {
  INR: { symbol: '₹',   code: 'INR', minorPerMajor: 100, gateway: 'razorpay' },
  AED: { symbol: 'AED', code: 'AED', minorPerMajor: 100, gateway: 'stripe'   },
  SGD: { symbol: 'S$',  code: 'SGD', minorPerMajor: 100, gateway: 'stripe'   },
};

export const CONNECT_PACKAGES = {
  starter:  { connects: 10,  prices: { INR: 14900,  AED: 700,  SGD: 250  } },  // ₹149  / AED 7  / S$2.50
  pro:      { connects: 30,  prices: { INR: 37500,  AED: 1700, SGD: 600  } },  // ₹375  / AED 17 / S$6
  power:    { connects: 60,  prices: { INR: 67500,  AED: 3000, SGD: 1100 } },  // ₹675  / AED 30 / S$11
  elite:    { connects: 120, prices: { INR: 119900, AED: 5500, SGD: 2000 } },  // ₹1199 / AED 55 / S$20
  bulk:     { connects: 200, prices: { INR: 179900, AED: 8000, SGD: 3000 } },  // ₹1799 / AED 80 / S$30 — best rate
} as const;

export type PackageKey = keyof typeof CONNECT_PACKAGES;

/** Map a user's signup country (IN|AE|SG|US) to their connect currency. Unknown → INR. */
export function currencyForCountry(country?: string | null): ConnectCurrency {
  switch ((country ?? '').toUpperCase()) {
    case 'AE': return 'AED';
    case 'SG': return 'SGD';
    case 'IN': return 'INR';
    default:   return DEFAULT_CURRENCY;
  }
}

/** Coerce an arbitrary currency string to a supported one, else INR. */
export function normalizeCurrency(c?: string | null): ConnectCurrency {
  const up = (c ?? '').toUpperCase();
  return (SUPPORTED_CURRENCIES as string[]).includes(up) ? (up as ConnectCurrency) : DEFAULT_CURRENCY;
}

/** Price of a package in the given currency, in that currency's smallest unit. */
export function packagePriceMinor(key: PackageKey, currency: ConnectCurrency): number {
  return CONNECT_PACKAGES[key].prices[currency];
}
