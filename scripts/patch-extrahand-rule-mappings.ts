/**
 * Patch variableMapping on ExtraHand notification rules to match Meta templates.
 * Usage: npx tsx scripts/patch-extrahand-rule-mappings.ts
 */
import 'dotenv/config';
import { connectMongo, disconnectMongo } from '../src/infrastructure/mongodb/client';
import { getCollection } from '../src/infrastructure/mongodb/collections';
import { validateEnv } from '../src/config/env';

const ORG_ID =
  validateEnv().DIALOG_ORGANIZATION_ID || 'be71c430-c43e-45cc-a03d-9159f37c771e';

const MAPS: Record<string, Record<string, string>> = {
  APPLICATION_ACCEPTED: { '1': 'taskTitle' },
  APPLICATION_SUBMITTED: { '1': 'applicantName', '2': 'taskTitle' },
  TASK_COMPLETED: { '1': 'taskTitle' },
  TASK_COMPLETED_TASKER: { '1': 'taskTitle' },
  TASK_REMINDER_24H: { '1': 'taskTitle', '2': 'scheduledLabel' },
  TASK_NEARBY: { '1': 'taskTitle', '2': 'categoryLabel', '3': 'locationLabel' },
  TASK_CREATED_RECOMMENDED: {
    '1': 'taskTitle',
    '2': 'categoryLabel',
    '3': 'locationLabel',
  },
  TASK_CREATED_KEYWORD: {
    '1': 'taskTitle',
    '2': 'categoryLabel',
    '3': 'locationLabel',
  },
};

async function main() {
  if (!(await connectMongo())) throw new Error('MongoDB is not available');

  for (const [eventKey, variableMapping] of Object.entries(MAPS)) {
    const result = await getCollection('dialog_notification_rules').updateMany(
      { organizationId: ORG_ID, eventKey, deletedAt: null },
      { $set: { variableMapping, updatedAt: new Date() } },
    );
    console.log(`[${result.modifiedCount ? 'OK' : 'MISS'}] ${eventKey} → ${JSON.stringify(variableMapping)}`);
  }

  const rules = await getCollection('dialog_notification_rules')
    .find({ organizationId: ORG_ID, deletedAt: null, enabled: true })
    .sort({ eventKey: 1 })
    .toArray();
  console.log('\nEnabled rules:');
  for (const r of rules) {
    const template = await getCollection('dialog_templates').findOne(
      { _id: r.templateId, organizationId: ORG_ID },
      { projection: { metaTemplateName: 1 } },
    );
    console.log(
      `  ${r.eventKey} → ${template?.metaTemplateName ?? '(missing template)'} mapping=${JSON.stringify(r.variableMapping)}`,
    );
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(disconnectMongo);
