import type { Document } from 'mongodb';
import { getCollection } from '../../../infrastructure/mongodb/collections';
import type { RecentActivityItemDto } from '../dashboard.schemas';

export async function fetchRecentActivity(input: {
  organizationId: string;
  limit: number;
}): Promise<RecentActivityItemDto[]> {
  const fetchLimit = Math.min(input.limit, 50);
  const [messages, events] = await Promise.all([
    getCollection<Document & {
      _id: string;
      createdAt: Date;
      status: string;
      recipientPhone: string;
      metaTemplateName: string | null;
      correlationId: string | null;
    }>('dialog_messages')
      .find({ organizationId: input.organizationId })
      .sort({ createdAt: -1 })
      .limit(fetchLimit)
      .project({
        _id: 1,
        createdAt: 1,
        status: 1,
        recipientPhone: 1,
        metaTemplateName: 1,
        correlationId: 1,
      })
      .toArray(),
    getCollection<Document & {
      _id: string;
      createdAt: Date;
      status: string;
      eventKey: string;
      recipientPhone: string;
      correlationId: string;
    }>('dialog_event_ingests')
      .find({ organizationId: input.organizationId })
      .sort({ createdAt: -1 })
      .limit(fetchLimit)
      .project({
        _id: 1,
        createdAt: 1,
        status: 1,
        eventKey: 1,
        recipientPhone: 1,
        correlationId: 1,
      })
      .toArray(),
  ]);
  const items: RecentActivityItemDto[] = [
    ...messages.map((row): RecentActivityItemDto => ({
      type: 'message',
      id: row._id,
      occurredAt: row.createdAt.toISOString(),
      status: row.status,
      recipientPhone: row.recipientPhone,
      metaTemplateName: row.metaTemplateName,
      correlationId: row.correlationId,
    })),
    ...events.map((row): RecentActivityItemDto => ({
      type: 'event',
      id: row._id,
      occurredAt: row.createdAt.toISOString(),
      status: row.status,
      eventKey: row.eventKey,
      recipientPhone: row.recipientPhone,
      correlationId: row.correlationId,
    })),
  ];
  items.sort((left, right) => right.occurredAt.localeCompare(left.occurredAt));
  return items.slice(0, fetchLimit);
}
