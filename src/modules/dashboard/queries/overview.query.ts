import { getCollection } from '../../../infrastructure/mongodb/collections';
import type { DashboardOverviewDto, DashboardPeriod, StatusCountMap } from '../dashboard.schemas';

function periodStartDate(period: DashboardPeriod): Date {
  const now = new Date();
  const days = period === '7d' ? 7 : period === '90d' ? 90 : 30;
  return new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
}

async function fetchCountsByStatus(
  collectionName: string,
  organizationId: string,
  periodStart: Date,
): Promise<StatusCountMap> {
  const rows = await getCollection(collectionName)
    .aggregate<{ _id: string; count: number }>([
      { $match: { organizationId, createdAt: { $gte: periodStart } } },
      { $group: { _id: '$status', count: { $sum: 1 } } },
    ])
    .toArray();
  const map: StatusCountMap = {};
  for (const row of rows) {
    map[row._id] = row.count;
  }
  return map;
}

function sumCounts(map: StatusCountMap): number {
  return Object.values(map).reduce((total, count) => total + count, 0);
}

function computeRate(numerator: number, denominator: number): number | null {
  if (denominator <= 0) return null;
  return Math.round((numerator / denominator) * 1000) / 10;
}

export async function fetchDashboardOverview(input: {
  organizationId: string;
  period: DashboardPeriod;
}): Promise<DashboardOverviewDto> {
  const periodStart = periodStartDate(input.period);
  const [messagesByStatus, eventsByStatus, executionsByStatus] = await Promise.all([
    fetchCountsByStatus('dialog_messages', input.organizationId, periodStart),
    fetchCountsByStatus('dialog_event_ingests', input.organizationId, periodStart),
    fetchCountsByStatus('dialog_notification_executions', input.organizationId, periodStart),
  ]);
  const sent = messagesByStatus.SENT ?? 0;
  const delivered = messagesByStatus.DELIVERED ?? 0;
  const read = messagesByStatus.READ ?? 0;
  return {
    period: input.period,
    periodStart: periodStart.toISOString(),
    messages: {
      total: sumCounts(messagesByStatus),
      byStatus: messagesByStatus,
      deliveryRate: computeRate(delivered + read, sent + delivered + read),
      readRate: computeRate(read, delivered + read),
    },
    events: { total: sumCounts(eventsByStatus), byStatus: eventsByStatus },
    executions: { total: sumCounts(executionsByStatus), byStatus: executionsByStatus },
  };
}
