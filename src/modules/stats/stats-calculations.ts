export function safeRatio(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : numerator / denominator;
}

export function calculateAccrualStats(
  saleRevenue: number, saleCount: number, costOfGoods: number, manualRevenue: number, outflows: number,
) {
  const invoicing = saleRevenue + manualRevenue;
  const grossProfit = invoicing - costOfGoods;
  return {
    saleCount,
    invoicing,
    avgTicket: safeRatio(saleRevenue, saleCount),
    grossProfit,
    netProfit: grossProfit - outflows,
  };
}

export function calculateCashTotals(inflow: number, outflow: number) {
  return { inflow, outflow, periodResult: inflow - outflow };
}
