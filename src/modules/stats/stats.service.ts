import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma.service';
import { calculateAccrualStats, calculateCashTotals } from './stats-calculations';
import { getChartRanges, getStatsDateRange } from './stats-period';
import { Method, Period } from './stats.type';

type DateRange = { start: Date; end: Date };

@Injectable()
export class StatsService {
  constructor(private readonly prisma: PrismaService) {}

  private async getAccrualTotals({ start, end }: DateRange) {
    const dates = { gte: start, lte: end };
    const [sales, items, transactions] = await Promise.all([
      this.prisma.sale.aggregate({
        where: { purchasedAt: dates },
        _sum: { total: true },
        _count: { id: true },
      }),
      this.prisma.saleItem.aggregate({
        where: { sale: { purchasedAt: dates } },
        _sum: { costPrice: true },
      }),
      this.prisma.cashFlowTransaction.groupBy({
        by: ['flow', 'origin'],
        where: { ocurredAt: dates },
        _sum: { value: true },
      }),
    ]);
    const manualRevenue = transactions
      .filter((t) => t.flow === 'INFLOW' && t.origin === 'MANUAL')
      .reduce((sum, t) => sum + (t._sum.value ?? 0), 0);
    const outflows = transactions
      .filter((t) => t.flow === 'OUTFLOW')
      .reduce((sum, t) => sum + (t._sum.value ?? 0), 0);
    return calculateAccrualStats(
      sales._sum.total ?? 0, sales._count.id, items._sum.costPrice ?? 0, manualRevenue, outflows,
    );
  }

  private async getCashTotals({ start, end }: DateRange) {
    const rows = await this.prisma.cashFlowTransaction.groupBy({
      by: ['flow', 'category'],
      where: { ocurredAt: { gte: start, lte: end } },
      _sum: { value: true },
    });
    const sum = (predicate: (row: (typeof rows)[number]) => boolean) =>
      rows.filter(predicate).reduce((total, row) => total + (row._sum.value ?? 0), 0);
    return {
      ...calculateCashTotals(sum((r) => r.flow === 'INFLOW'), sum((r) => r.flow === 'OUTFLOW')),
      receipt: sum((r) => r.category === 'SALES_REVENUE'),
    };
  }

  async getCardStatsInAccrualBasis(startDate: string, endDate: string) {
    return this.getAccrualTotals(getStatsDateRange(startDate, endDate));
  }

  async getCardStatsInCashBasis(startDate: string, endDate: string) {
    const range = getStatsDateRange(startDate, endDate);
    const [totals, historical] = await Promise.all([
      this.getCashTotals(range),
      this.prisma.cashFlowTransaction.groupBy({
        by: ['flow'],
        where: { ocurredAt: { lte: range.end } },
        _sum: { value: true },
      }),
    ]);
    const inflow = historical.find((r) => r.flow === 'INFLOW')?._sum.value ?? 0;
    const outflow = historical.find((r) => r.flow === 'OUTFLOW')?._sum.value ?? 0;
    return { ...totals, balance: calculateCashTotals(inflow, outflow).periodResult };
  }

  async getChartData(period: Period, method: Method) {
    if (method !== 'cash_basis' && method !== 'accrual_basis') {
      throw new BadRequestException('Regime de apuração inválido');
    }
    return Promise.all(getChartRanges(period).map(async (range) => {
      const dates = { start: range.startDate, end: range.endDate };
      if (method === 'cash_basis') {
        const totals = await this.getCashTotals(dates);
        return { label: range.label, col_1: totals.inflow, col_2: totals.outflow };
      }
      const totals = await this.getAccrualTotals(dates);
      return { label: range.label, col_1: totals.invoicing, col_2: totals.invoicing - totals.netProfit };
    }));
  }

  async getTopCategories(startDate: string, endDate: string) {
    const { start, end } = getStatsDateRange(startDate, endDate);
    return this.prisma.$queryRaw`
      SELECT si."categoryName" AS category, CAST(COUNT(si.id) AS FLOAT) AS count
      FROM "SaleItem" si
      JOIN "Sale" s ON si."saleId" = s.id
      WHERE s."purchasedAt" BETWEEN ${start} AND ${end}
      GROUP BY si."categoryName"
      ORDER BY count DESC
      LIMIT 5
    `;
  }

  async getStats(period: Period, method: Method, startDate: string, endDate: string) {
    if (method !== 'cash_basis' && method !== 'accrual_basis') {
      throw new BadRequestException('Regime de apuração inválido');
    }
    const [cards, topCategories, metricsChart] = await Promise.all([
      method === 'cash_basis'
        ? this.getCardStatsInCashBasis(startDate, endDate)
        : this.getCardStatsInAccrualBasis(startDate, endDate),
      this.getTopCategories(startDate, endDate),
      this.getChartData(period, method),
    ]);
    return { cards, topCategories, metricsChart };
  }
}
