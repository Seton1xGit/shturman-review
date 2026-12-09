const MAX_DATABASE_AMOUNT = 9_223_372_036_854_775_807n;

function nonNegative(value: bigint): void {
  if (value < 0n || value > MAX_DATABASE_AMOUNT) throw new RangeError("Сумма за пределами допустимого диапазона");
}

/** Accept decimal strings; never round input through a JavaScript number. */
export function parseRubles(value: string): bigint {
  const match = /^(0|[1-9]\d*)(?:[.,](\d{1,2}))?$/.exec(value);
  if (!match?.[1]) throw new Error("Укажите сумму с точностью до копейки");
  const result = BigInt(match[1]) * 100n + BigInt((match[2] ?? "").padEnd(2, "0"));
  nonNegative(result);
  return result;
}

/** taxBasisPoints is supplied from verified account rules, never an assumed tax rate. */
export function grossAmount(net: bigint, taxBasisPoints: number): bigint {
  nonNegative(net);
  if (!Number.isSafeInteger(taxBasisPoints) || taxBasisPoints < 0 || taxBasisPoints > 10000) {
    throw new RangeError("Недопустимый размер начислений");
  }
  const gross = (net * BigInt(10000 + taxBasisPoints) + 9999n) / 10000n;
  nonNegative(gross);
  return gross;
}

export function toDirectMicros(kopecks: bigint): bigint {
  nonNegative(kopecks);
  return kopecks * 10000n;
}

export type BudgetLedger = Readonly<{ limit: bigint; reserved: bigint; settled: bigint }>;

/** A stopped campaign's outstanding liability remains reserved until reconciled. */
export function planIncrease(ledger: BudgetLedger, extra: bigint): bigint {
  for (const value of [ledger.limit, ledger.reserved, ledger.settled, extra]) nonNegative(value);
  if (ledger.reserved + ledger.settled > ledger.limit) throw new Error("Денежный журнал требует сверки");
  if (extra > ledger.limit - ledger.reserved - ledger.settled) throw new Error("Недостаточно свободного бюджета");
  return ledger.reserved + extra;
}
