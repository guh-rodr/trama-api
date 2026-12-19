import { BadRequestException } from '@nestjs/common';
import { DateTime } from 'luxon';
import { Period } from './stats.type';

export const STATS_TIME_ZONE = 'America/Sao_Paulo';

export interface StatsRange {
  label: string;
  startDate: Date;
  endDate: Date;
}

export function getStatsDateRange(startDate: string, endDate: string) {
  const start = DateTime.fromISO(startDate ?? '', { zone: STATS_TIME_ZONE }).startOf('day');
  const end = DateTime.fromISO(endDate ?? '', { zone: STATS_TIME_ZONE }).endOf('day');
  if (!start.isValid || !end.isValid || start > end) {
    throw new BadRequestException('Informe um intervalo de datas válido');
  }
  return { start: start.toJSDate(), end: end.toJSDate() };
}

export function getChartRanges(period: Period, now = DateTime.now().setZone(STATS_TIME_ZONE)): StatsRange[] {
  const range = (label: string, start: DateTime, end: DateTime): StatsRange => ({
    label, startDate: start.toJSDate(), endDate: end.toJSDate(),
  });
  if (period === 'today') return [];
  if (period === 'year') {
    return ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro']
      .map((label, i) => {
        const start = now.startOf('year').plus({ months: i });
        return range(label, start, start.endOf('month'));
      });
  }
  if (period === 'week') {
    return ['Segunda', 'Terça', 'Quarta', 'Quinta', 'Sexta', 'Sábado', 'Domingo'].map((label, i) => {
      const start = now.startOf('week').plus({ days: i });
      return range(label, start, start.endOf('day'));
    });
  }
  if (period === 'month') {
    const first = now.startOf('month');
    const last = now.endOf('month');
    const ranges: StatsRange[] = [];
    for (let week = first.startOf('week'); week <= last; week = week.plus({ weeks: 1 })) {
      const start = DateTime.max(week, first);
      const end = DateTime.min(week.endOf('week'), last);
      ranges.push(range(`Semana ${ranges.length + 1} (${start.day} à ${end.day})`, start, end));
    }
    return ranges;
  }
  throw new BadRequestException('Período inválido');
}
