import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from 'generated/prisma/browser';
import { PrismaClient } from 'generated/prisma/client';
import { DateTime } from 'luxon';
import { buildPrismaFilter } from 'src/common/utils/filter.util';
import { buildPrismaPagination } from 'src/common/utils/pagination.util';
import { buildPrismaSort } from 'src/common/utils/sort.util';
import { PrismaService } from 'src/prisma.service';
import { CreateSaleBodyDto } from './dto/create-sale.dto';
import { DeleteManySaleBodyDto } from './dto/delete-sale.dto';
import { ListSalesBodyDto, ListSalesQueryDto } from './dto/list-sales.dto';
import { SaleListResponseDto, SaleRowDto } from './dto/sale-response.dto';
import { SALE_FILTERS_MAP } from './sale.filters';
import { SALE_SORTABLE_FIELDS } from './sale.sort';

type SalePaymentInput = CreateSaleBodyDto['payments'][number];

@Injectable()
export class SaleService {
  constructor(private prisma: PrismaService) {}

  private getVariantsFrequency(ids: string[]) {
    const freq = new Map<string, number>();
    for (const id of ids) {
      freq.set(id, (freq.get(id) ?? 0) + 1);
    }
    return freq;
  }

  private async updateVariantStock(
    variantId: string,
    saleId: string,
    quantity: number,
    date: Date,
    prismaClient: Prisma.TransactionClient | PrismaClient = this.prisma,
  ) {
    const result = await prismaClient.productVariant.updateMany({
      where: { id: variantId, quantity: { gte: quantity } },
      data: { quantity: { decrement: quantity } },
    });

    if (result.count === 0) {
      throw new BadRequestException(`Estoque insuficiente para a variante '${variantId}'`);
    }

    await prismaClient.stockMovement.create({
      data: { type: 'EXIT', origin: 'SALE', quantity, saleId, variantId, date },
    });
  }

  private validatePaymentPlans(payments: SalePaymentInput[], customerId?: string) {
    if (payments.length === 0) throw new BadRequestException('Selecione ao menos uma forma de pagamento');

    for (const payment of payments) {
      if (!Number.isInteger(payment.value) || payment.value <= 0) {
        throw new BadRequestException('O valor de cada forma de pagamento deve ser maior que zero');
      }

      const hasInstallmentCount = payment.installmentCount != null;
      const hasDueInDays = payment.dueInDays != null;

      if (payment.method === 'CUSTOMER_ACCOUNT') {
        if (!customerId) throw new BadRequestException('Selecione um cliente para usar a conta cliente');

        if (hasInstallmentCount === hasDueInDays) {
          throw new BadRequestException('Conta cliente exige um prazo ou um número de parcelas');
        }

        if (
          hasInstallmentCount &&
          (!Number.isInteger(payment.installmentCount) ||
            payment.installmentCount! < 2 ||
            payment.installmentCount! > 6)
        ) {
          throw new BadRequestException('O parcelamento da conta cliente deve ser de 2x a 6x');
        }

        if (hasDueInDays && (!Number.isInteger(payment.dueInDays) || payment.dueInDays! <= 0)) {
          throw new BadRequestException('O prazo da conta cliente deve ser um número inteiro de dias maior que zero');
        }
      } else if (payment.method === 'CREDIT_CARD') {
        if (
          hasDueInDays ||
          !hasInstallmentCount ||
          !Number.isInteger(payment.installmentCount) ||
          payment.installmentCount! < 1 ||
          payment.installmentCount! > 12
        ) {
          throw new BadRequestException('Crédito exige um número válido de parcelas entre 1x e 12x');
        }
      } else if (hasInstallmentCount || hasDueInDays) {
        throw new BadRequestException('Dinheiro, PIX e débito são pagamentos à vista');
      }

      if (hasInstallmentCount && payment.value < payment.installmentCount!) {
        throw new BadRequestException('O valor informado não cobre o valor mínimo de cada parcela');
      }
    }
  }

  private splitInstallments(total: number, count: number) {
    const baseAmount = Math.floor(total / count);
    const remainder = total % count;

    return Array.from({ length: count }, (_, index) => baseAmount + (index < remainder ? 1 : 0));
  }

  private isPaidAtSale(payment: SalePaymentInput) {
    return (
      payment.method !== 'CUSTOMER_ACCOUNT' && (payment.method !== 'CREDIT_CARD' || payment.installmentCount === 1)
    );
  }

  private calcSaleSummary(items: CreateSaleBodyDto['items'], variantsMapping: Map<string, any>) {
    const { totalCostPrice, totalSalePrice } = items.reduce(
      (acc, cv) => {
        const { averageCost, costPrice } = variantsMapping.get(cv.variantId);

        acc.totalCostPrice += averageCost ?? costPrice ?? 0;
        acc.totalSalePrice += cv.salePrice;
        return acc;
      },
      { totalCostPrice: 0, totalSalePrice: 0 },
    );

    const summary = {
      total: totalSalePrice,
      profit: totalSalePrice - totalCostPrice,
    };

    return summary;
  }

  async create(data: CreateSaleBodyDto) {
    if (data.items.length === 0) throw new BadRequestException('Adicione ao menos um item à venda');
    this.validatePaymentPlans(data.payments, data.customerId);

    for (const item of data.items) {
      if (!item.productId || !item.variantId || !Number.isInteger(item.salePrice) || item.salePrice <= 0) {
        throw new BadRequestException('Todos os itens devem ter produto, variante e preço válido');
      }
    }

    const paymentTotal = data.payments.reduce((sum, payment) => sum + payment.value, 0);
    if (!Number.isSafeInteger(paymentTotal)) throw new BadRequestException('O total dos pagamentos é inválido');

    const purchasedAt = DateTime.fromISO(data.purchasedAt, { zone: 'America/Sao_Paulo' }).toJSDate();
    const variantFrequency = this.getVariantsFrequency(data.items.map((item) => item.variantId));

    return this.prisma.$transaction(async (tx) => {
      const variants = await tx.productVariant.findMany({
        where: { id: { in: [...variantFrequency.keys()] }, deletedAt: null },
        select: {
          id: true,
          productId: true,
          quantity: true,
          averageCost: true,
          costPrice: true,
          product: { select: { name: true, category: { select: { name: true } } } },
        },
      });
      const variantsById = new Map(variants.map((variant) => [variant.id, variant]));

      for (const item of data.items) {
        const variant = variantsById.get(item.variantId);
        if (!variant || variant.productId !== item.productId) {
          throw new BadRequestException(`A variante '${item.variantId}' não pertence ao produto informado`);
        }
      }

      const summary = this.calcSaleSummary(data.items, variantsById);
      if (!Number.isSafeInteger(summary.total) || summary.total <= 0) {
        throw new BadRequestException('O total da venda deve ser maior que zero');
      }
      if (paymentTotal !== summary.total) {
        throw new BadRequestException('A soma dos pagamentos deve corresponder ao total da venda');
      }

      for (const [variantId, quantity] of variantFrequency) {
        const variant = variantsById.get(variantId);
        if (!variant || variant.quantity < quantity) {
          throw new BadRequestException(`Estoque insuficiente para a variante '${variantId}'`);
        }
      }

      if (data.customerId) {
        const customer = await tx.contact.findFirst({
          where: { id: data.customerId, type: 'CUSTOMER', deletedAt: null },
          select: { id: true },
        });
        if (!customer) throw new BadRequestException('O cliente informado não foi encontrado');
      }

      const sale = await tx.sale.create({
        data: {
          ...summary,
          purchasedAt,
          customerId: data.customerId,
          items: {
            create: data.items.map((item) => {
              const variant = variantsById.get(item.variantId)!;
              return {
                variantId: variant.id,
                productName: variant.product.name,
                categoryName: variant.product.category?.name ?? 'Sem categoria',
                costPrice: variant.averageCost ?? variant.costPrice ?? 0,
                salePrice: item.salePrice,
              };
            }),
          },
        },
      });

      for (const payment of data.payments) {
        const paymentPlan = await tx.salePaymentPlan.create({
          data: {
            saleId: sale.id,
            method: payment.method,
            total: payment.value,
            installmentCount: payment.installmentCount,
            dueInDays: payment.dueInDays,
          },
        });

        const planReceivables = this.buildReceivablesForPlan(payment, purchasedAt);
        for (const receivable of planReceivables) {
          const isPaid = this.isPaidAtSale(payment);

          await tx.receivable.create({
            data: {
              ...receivable,
              sale: { connect: { id: sale.id } },
              paymentPlan: { connect: { id: paymentPlan.id } },
              customer: data.customerId ? { connect: { id: data.customerId } } : undefined,
              ...(isPaid
                ? {
                    allocations: {
                      create: {
                        amount: receivable.total,
                        payment: {
                          create: {
                            type: 'CHARGE',
                            method: payment.method === 'CUSTOMER_ACCOUNT' ? undefined : payment.method,
                            total: receivable.total,
                            paidAt: purchasedAt,
                            transaction: {
                              create: {
                                ocurredAt: purchasedAt,
                                origin: 'PAYMENT',
                                category: 'SALES_REVENUE',
                                flow: 'INFLOW',
                                description: 'Venda realizada',
                                value: receivable.total,
                              },
                            },
                          },
                        },
                      },
                    },
                  }
                : {}),
            },
          });
        }
      }

      await Promise.all(
        [...variantFrequency.entries()].map(([variantId, quantity]) =>
          this.updateVariantStock(variantId, sale.id, quantity, purchasedAt, tx),
        ),
      );

      return tx.sale.findUniqueOrThrow({
        where: { id: sale.id },
        include: {
          customer: { select: { id: true, name: true } },
          paymentPlans: {
            include: {
              receivables: { select: { id: true, total: true, status: true, dueAt: true } },
            },
          },
        },
      });
    });
  }

  private buildReceivablesForPlan(payment: SalePaymentInput, purchasedAt: Date) {
    const occurredAt = purchasedAt;

    if (this.isPaidAtSale(payment)) {
      return [
        {
          type: 'IMMEDIATE' as const,
          status: 'PAID' as const,
          total: payment.value,
          paid: payment.value,
          description: 'Venda paga à vista',
          occurredAt,
          dueAt: purchasedAt,
          paidAt: purchasedAt,
        },
      ];
    }

    if (payment.dueInDays != null) {
      const dueAt = DateTime.fromJSDate(purchasedAt, { zone: 'America/Sao_Paulo' })
        .plus({ days: payment.dueInDays })
        .toJSDate();

      return [
        {
          type: 'TAB' as const,
          status: 'PENDING' as const,
          total: payment.value,
          description: `Conta cliente - vencimento em ${payment.dueInDays} dias`,
          occurredAt,
          dueAt,
        },
      ];
    }

    const installmentCount = payment.installmentCount!;
    const installmentAmounts = this.splitInstallments(payment.value, installmentCount);

    return installmentAmounts.map((amount, index) => ({
      type: 'INSTALLMENT' as const,
      status: 'PENDING' as const,
      total: amount,
      installmentIdx: index + 1,
      installmentCount,
      description: `Venda parcelada - ${installmentCount}x`,
      occurredAt,
      dueAt: DateTime.fromJSDate(purchasedAt, { zone: 'America/Sao_Paulo' })
        .plus({ months: index + 1 })
        .toJSDate(),
    }));
  }

  async getOverview(saleId: string) {
    const sale = await this.prisma.sale.findFirstOrThrow({
      where: { id: saleId },
      select: {
        total: true,
        profit: true,
        purchasedAt: true,
        receivables: {
          where: { status: { not: 'PENDING' } },
          select: { paid: true },
        },
        customer: {
          select: { id: true, name: true },
        },
      },
    });

    const totalReceived = sale.receivables.reduce((acc, curr) => acc + curr.paid, 0);

    const status = totalReceived === sale.total ? 'PAID' : 'PENDING';

    const profitMargin = sale.total === 0 ? 0 : sale.profit / sale.total;
    const profitReceived = totalReceived * profitMargin;

    return {
      status,
      customer: sale.customer,
      purchasedAt: sale.purchasedAt,
      total: sale.total,
      totalReceived: totalReceived,
      profit: sale.profit,
      profitReceived: profitReceived,
    };
  }

  async getItems(saleId: string) {
    const sale = await this.prisma.sale.findFirstOrThrow({
      where: {
        id: saleId,
      },
      select: {
        items: {
          select: {
            id: true,
            variantId: true,
            categoryName: true,
            productName: true,
            costPrice: true,
            salePrice: true,
            variant: {
              select: {
                color: true,
                size: true,
              },
            },
          },
        },
      },
    });

    const groupedItems = Object.values(
      sale.items.reduce(
        (acc, item) => {
          const key = item.variantId;
          if (!acc[key]) {
            acc[key] = { ...item, quantity: 0 };
          }
          acc[key].quantity += 1;
          return acc;
        },
        {} as Record<string, (typeof sale.items)[0] & { quantity: number }>,
      ),
    );

    return groupedItems;
  }

  async delete(id: string) {
    await this.prisma.sale.delete({ where: { id } });
  }

  async deleteMany(data: DeleteManySaleBodyDto) {
    await this.prisma.sale.deleteMany({ where: { id: { in: data.ids } } });
  }

  async listTable(options: ListSalesQueryDto, filter: ListSalesBodyDto): Promise<SaleListResponseDto> {
    const sort = buildPrismaSort(options, SALE_SORTABLE_FIELDS);
    const pagination = buildPrismaPagination(options);

    const queries = buildPrismaFilter(filter, SALE_FILTERS_MAP);

    const count = await this.prisma.saleStats.count({
      where: queries,
    });

    const rows = await this.prisma.saleStats.findMany({
      where: queries,
      orderBy: sort || { id: 'desc' },
      ...pagination,
    });

    const rowsWithCustomer = rows.map(({ customerId, customerName, ...row }) => ({
      ...row,
      customer: customerId ? { id: customerId, name: customerName } : null,
      itemCount: Number(row.itemCount),
    })) as SaleRowDto[];

    const result = {
      rowCount: count,
      pageCount: Math.ceil(count / 10),
      rows: rowsWithCustomer,
    };

    return result;
  }
}
