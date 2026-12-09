export function formatRubles(kopecks: string): string {
  const amount = BigInt(kopecks);
  if (amount < 0n) throw new RangeError("Отрицательная сумма");
  const whole = new Intl.NumberFormat("ru-RU").format(amount / 100n);
  const fraction = amount % 100n;
  return `${whole}${fraction ? `,${fraction.toString().padStart(2, "0")}` : ""} ₽`;
}
