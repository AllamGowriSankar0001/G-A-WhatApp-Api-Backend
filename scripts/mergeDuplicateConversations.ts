import 'dotenv/config';
import { connectMongo, disconnectMongo, withMongoTransaction } from '../src/infrastructure/mongodb/client';
import { getCollection } from '../src/infrastructure/mongodb/collections';

type Conversation = {
  _id: string;
  contactPhone: string;
  lastMessageAt: Date;
  lastInboundAt: Date | null;
  unreadCount: number;
};

async function main(): Promise<void> {
  if (!(await connectMongo())) throw new Error('MongoDB is not available');
  const duplicateGroups = await getCollection('dialog_conversations')
    .aggregate<{
      _id: { last10: string };
      rows: Conversation[];
    }>([
      {
        $addFields: {
          digits: { $regexReplace: { input: '$contactPhone', regex: '\\D', replacement: '' } },
        },
      },
      { $match: { $expr: { $gte: [{ $strLenCP: '$digits' }, 10] } } },
      {
        $addFields: {
          last10: {
            $substrCP: [
              '$digits',
              { $subtract: [{ $strLenCP: '$digits' }, 10] },
              10,
            ],
          },
        },
      },
      {
        $group: {
          _id: {
            organizationId: '$organizationId',
            phoneNumberId: '$phoneNumberId',
            last10: '$last10',
          },
          rows: { $push: '$$ROOT' },
          count: { $sum: 1 },
        },
      },
      { $match: { count: { $gt: 1 } } },
      { $project: { rows: 1, _id: 1 } },
    ])
    .toArray();
  console.log(`Found ${duplicateGroups.length} contact(s) split across multiple conversations`);
  let merged = 0;
  for (const group of duplicateGroups) {
    const sorted = [...group.rows].sort((a, b) => b.lastMessageAt.getTime() - a.lastMessageAt.getTime());
    const canonical = sorted[0];
    const duplicates = sorted.slice(1);
    const totalUnread = group.rows.reduce((sum, row) => sum + row.unreadCount, 0);
    const latestInbound = group.rows
      .map((row) => row.lastInboundAt)
      .filter((date): date is Date => date !== null)
      .sort((a, b) => b.getTime() - a.getTime())[0];
    await withMongoTransaction(async (session) => {
      await getCollection('dialog_conversations').updateOne(
        { _id: canonical._id },
        {
          $set: {
            unreadCount: totalUnread,
            ...(latestInbound ? { lastInboundAt: latestInbound } : {}),
            updatedAt: new Date(),
          },
        },
        { session },
      );
      await getCollection('dialog_conversations').deleteMany(
        { _id: { $in: duplicates.map((row) => row._id) } },
        { session },
      );
    });
    console.log(`Merged ${duplicates.length} duplicate(s) for contact ...${group._id.last10} → kept ${canonical._id} (unread: ${totalUnread})`);
    merged += 1;
  }
  console.log(`Merge complete — consolidated ${merged} contact(s)`);
}

main()
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Unknown merge error';
    console.error('Merge failed:', message);
    process.exitCode = 1;
  })
  .finally(disconnectMongo);
