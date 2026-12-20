/**
 * Shared money formatting.
 *
 * Amounts must always be rendered in the currency of the thing they belong to
 * (the job / bid / contract), never a hardcoded "$" — Biddaro runs in INR, AED,
 * SGD, USD and more, so a hardcoded symbol misreports the price to the user.
 *
 * Deterministic (no ICU dependency) so it renders identically on every runtime.
 */

const SYMBOLS: Record<string, string> = {
  INR: '₹',
  USD: '$',
  AED: 'AED ',
  SGD: 'S$',
  GBP: '£',
  EUR: '€',
  CAD: 'CA$',
  AUD: 'A$',
};

/** Format an amount with the correct currency symbol, e.g. formatMoney(1900, 'INR') -> "₹1,900". */
export function formatMoney(amount: number, currency = 'USD'): string {
  const sym = SYMBOLS[currency] || `${currency} `;
  return `${sym}${Math.round(amount).toLocaleString('en-US')}`;
}
