import { toCents } from './money.mjs';
import { newestDate, addDays } from './period.mjs';
import { occurrences } from './outlook.mjs';

// Per-bill coverage counts for the feed. Same inputs and conventions as
// `outlook` (now = newest transaction date, a bill maps to its paying account
// by `paidFrom` === account name, only open accounts are projected) but the
// result is counts only: nothing here returns a name or an amount.
//
// Each paying account is evaluated on its own, never pooled. Walking that
// account's bills due in the window in date order (same-day bills smallest
// first, then config order), a bill is AT RISK when the projected balance on
// its due date, after earlier bills, is below the bill amount, i.e. paying it
// takes the account below zero. A bill with several occurrences in the window
// is at risk if any occurrence is. Otherwise it is covered.
//
// A bill due in the window that cannot be checked (no amount, no paidFrom,
// paidFrom not an open cached account, or no usable balance) is `unchecked`:
// it is neither covered nor at risk. Bills not due in the window are ignored.
export function billRisk(transactions, accounts = [], bills = [], { days = 14 } = {}) {
  const ref = newestDate(transactions);
  const end = addDays(ref, days);
  const open = new Map(
    accounts.filter((a) => a && !a.closed && a.name).map((a) => [a.name, a])
  );

  const events = new Map(); // account name -> [{ bill, date, cents }]
  const dueBills = new Set();
  const unchecked = new Set();
  const list = Array.isArray(bills) ? bills : [];
  list.forEach((bill, index) => {
    if (!bill || bill.active === false) return;
    const dates = occurrences(bill, ref, end);
    if (!dates.length) return;
    dueBills.add(index);
    const account = bill.paidFrom ? open.get(bill.paidFrom) : null;
    const amount = usableAmount(bill.amount);
    const balance = account ? usableAmount(account.balance) : null;
    // A null, blank, or non-finite balance is not a number (Number(null) is 0).
    if (!account || amount == null || balance == null) {
      unchecked.add(index);
      return;
    }
    const rows = events.get(bill.paidFrom) ?? [];
    for (const date of dates) rows.push({ index, date, cents: toCents(amount) });
    events.set(bill.paidFrom, rows);
  });

  const atRisk = new Set();
  for (const [name, rows] of events) {
    rows.sort((a, b) => a.date.localeCompare(b.date) || a.cents - b.cents || a.index - b.index);
    let running = toCents(usableAmount(open.get(name).balance));
    for (const row of rows) {
      running -= row.cents;
      if (running < 0) atRisk.add(row.index);
    }
  }

  let covered = 0;
  for (const index of dueBills) {
    if (!unchecked.has(index) && !atRisk.has(index)) covered += 1;
  }
  return { covered, atRisk: atRisk.size, unchecked: unchecked.size };
}

// A usable amount is a finite number, or a non-blank numeric string.
// "" / "  " / null / NaN / non-numeric values are not amounts (Number("") is 0).
function usableAmount(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}
