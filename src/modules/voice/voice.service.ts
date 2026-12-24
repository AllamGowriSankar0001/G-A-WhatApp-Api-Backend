import { randomUUID } from 'node:crypto';
import type { Document } from 'mongodb';
import { getCollection } from '../../infrastructure/mongodb/collections';
import { withMongoTransaction } from '../../infrastructure/mongodb/client';
import { NotFoundError, ValidationError } from '../../shared/errors/AppError';
import { formatVirtualNumber, monthlyPrice, VOICE_CATALOG } from './voice.catalog';
import { getTelephonyProvider } from '../../infrastructure/telephony';
import type { ActivateNumberInput, ListInventoryQuery, UpdateVirtualNumberInput } from './voice.schemas';

type InventoryRow = Document & {
  _id: string;
  countryCode: string;
  countryName: string;
  e164: string;
  locality: string;
  monthlyFeeUsd: number;
  allocated: boolean;
};

type VirtualNumberRow = Document & {
  _id: string;
  organizationId: string;
  inventoryId: string;
  e164: string;
  countryCode: string;
  countryName: string;
  locality: string;
  status: 'ACTIVE' | 'INACTIVE';
  incomingEnabled: boolean;
  outgoingEnabled: boolean;
  destinationE164: string | null;
  assignedApplication: string | null;
  webhookUrl: string | null;
  maskingEnabled: boolean;
  inboundCount: number;
  outboundCount: number;
  minutesUsed: number;
  createdAt: Date;
};

export type VirtualNumberDto = {
  id: string;
  e164: string;
  displayNumber: string;
  countryCode: string;
  countryName: string;
  locality: string;
  status: 'active' | 'inactive';
  incomingEnabled: boolean;
  outgoingEnabled: boolean;
  destinationE164: string | null;
  assignedApplication: string | null;
  webhookUrl: string | null;
  maskingEnabled: boolean;
  inboundCount: number;
  outboundCount: number;
  minutesUsed: number;
  createdAt: string;
};

export type InventoryNumberDto = {
  id: string;
  e164: string;
  displayNumber: string;
  countryCode: string;
  countryName: string;
  locality: string;
  monthlyFeeUsd: number;
  price: { currency: 'INR' | 'USD'; amount: number; display: string };
  capabilities: { voice: true; incoming: true; outgoing: true; masking: true };
};

function toNumberDto(row: VirtualNumberRow): VirtualNumberDto {
  return {
    id: row._id,
    e164: row.e164,
    displayNumber: formatVirtualNumber(row.e164),
    countryCode: row.countryCode,
    countryName: row.countryName,
    locality: row.locality,
    status: row.status === 'ACTIVE' ? 'active' : 'inactive',
    incomingEnabled: row.incomingEnabled,
    outgoingEnabled: row.outgoingEnabled,
    destinationE164: row.destinationE164,
    assignedApplication: row.assignedApplication,
    webhookUrl: row.webhookUrl,
    maskingEnabled: row.maskingEnabled,
    inboundCount: row.inboundCount,
    outboundCount: row.outboundCount,
    minutesUsed: row.minutesUsed,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function ensureVoiceInventory(): Promise<void> {
  const now = new Date();
  await getCollection<InventoryRow>('dialog_virtual_number_inventory').bulkWrite(
    VOICE_CATALOG.map((item) => ({
      updateOne: {
        filter: { e164: item.e164 },
        update: {
          $set: {
            countryName: item.countryName,
            locality: item.locality,
            monthlyFeeUsd: item.monthlyFeeUsd,
          },
          $setOnInsert: {
            _id: randomUUID(),
            countryCode: item.countryCode,
            e164: item.e164,
            allocated: false,
            createdAt: now,
          },
        },
        upsert: true,
      },
    })),
    { ordered: false },
  );
}

export async function listInventory(query: ListInventoryQuery): Promise<{
  countries: { code: string; name: string }[];
  numbers: InventoryNumberDto[];
}> {
  await ensureVoiceInventory();
  const adapterNumbers = await getTelephonyProvider().getAvailableNumbers({ country: query.country });
  const search = query.search?.replace(/\D/g, '');
  const candidates = adapterNumbers.filter((item) => !search || item.e164.includes(search));
  if (candidates.length) {
    const now = new Date();
    await getCollection<InventoryRow>('dialog_virtual_number_inventory').bulkWrite(
      candidates.map((item) => ({
        updateOne: {
          filter: { e164: item.e164 },
          update: {
            $set: {
              countryName: item.countryName,
              locality: item.locality,
              monthlyFeeUsd: item.monthlyFeeUsd,
            },
            $setOnInsert: {
              _id: randomUUID(),
              countryCode: item.countryCode,
              e164: item.e164,
              allocated: false,
              createdAt: now,
            },
          },
          upsert: true,
        },
      })),
      { ordered: false },
    );
  }
  const inventory = candidates.length
    ? await getCollection<InventoryRow>('dialog_virtual_number_inventory')
        .find({ e164: { $in: candidates.map((item) => item.e164) }, allocated: false })
        .toArray()
    : [];
  const byE164 = new Map(inventory.map((row) => [row.e164, row]));
  const numbers = candidates.flatMap((item) => {
    const row = byE164.get(item.e164);
    if (!row) return [];
    return [{
      id: row._id,
      e164: item.e164,
      displayNumber: formatVirtualNumber(item.e164),
      countryCode: item.countryCode,
      countryName: item.countryName,
      locality: item.locality,
      monthlyFeeUsd: item.monthlyFeeUsd,
      price: monthlyPrice(item.countryCode, item.monthlyFeeUsd),
      capabilities: { voice: true as const, incoming: true as const, outgoing: true as const, masking: true as const },
    }];
  });
  const countriesMap = new Map<string, string>();
  for (const item of VOICE_CATALOG) countriesMap.set(item.countryCode, item.countryName);
  return {
    countries: [...countriesMap.entries()].map(([code, name]) => ({ code, name })),
    numbers,
  };
}

export async function listOrgNumbers(organizationId: string): Promise<VirtualNumberDto[]> {
  const rows = await getCollection<VirtualNumberRow>('dialog_virtual_numbers')
    .find({ organizationId })
    .sort({ createdAt: -1 })
    .toArray();
  return rows.map(toNumberDto);
}

export async function getOrgNumber(organizationId: string, numberId: string): Promise<VirtualNumberDto> {
  const row = await getCollection<VirtualNumberRow>('dialog_virtual_numbers').findOne({
    _id: numberId,
    organizationId,
  });
  if (!row) throw new NotFoundError('Virtual number not found', 'VIRTUAL_NUMBER_NOT_FOUND');
  return toNumberDto(row);
}

export async function getActiveOutgoingNumber(organizationId: string, numberId?: string) {
  const row = await getCollection<VirtualNumberRow>('dialog_virtual_numbers').findOne(
    numberId
      ? { _id: numberId, organizationId, status: 'ACTIVE', outgoingEnabled: true }
      : { organizationId, status: 'ACTIVE', outgoingEnabled: true },
    numberId ? {} : { sort: { createdAt: 1 } },
  );
  if (!row) throw new ValidationError('Get a Dialog virtual number before placing calls');
  return { ...row, id: row._id };
}

export async function activateNumber(
  organizationId: string,
  input: ActivateNumberInput,
): Promise<VirtualNumberDto> {
  await ensureVoiceInventory();
  const inventory = await getCollection<InventoryRow>('dialog_virtual_number_inventory').findOne({
    _id: input.inventoryId,
    allocated: false,
  });
  if (!inventory) throw new ValidationError('That number is no longer available');
  const provisioned = await getTelephonyProvider().provisionNumber(`mock:${inventory.e164}`);
  const virtualNumberId = randomUUID();
  const now = new Date();
  const assignedApplication = input.assignedApplication?.trim() || 'Website';
  const created = await withMongoTransaction(async (session) => {
    const allocated = await getCollection<InventoryRow>('dialog_virtual_number_inventory').updateOne(
      { _id: inventory._id, allocated: false },
      { $set: { allocated: true, allocatedAt: now } },
      { session },
    );
    if (!allocated.matchedCount) throw new ValidationError('That number is no longer available');
    const row: VirtualNumberRow = {
      _id: virtualNumberId,
      organizationId,
      inventoryId: inventory._id,
      e164: provisioned.e164,
      countryCode: inventory.countryCode,
      countryName: inventory.countryName,
      locality: inventory.locality,
      assignedApplication,
      status: 'ACTIVE',
      incomingEnabled: true,
      outgoingEnabled: true,
      destinationE164: null,
      webhookUrl: null,
      maskingEnabled: true,
      inboundCount: 0,
      outboundCount: 0,
      minutesUsed: 0,
      createdAt: now,
      updatedAt: now,
      providerNumberId: provisioned.providerNumberId,
    };
    await getCollection<VirtualNumberRow>('dialog_virtual_numbers').insertOne(row, { session });
    return row;
  });
  return toNumberDto(created);
}

export async function updateOrgNumber(
  organizationId: string,
  numberId: string,
  input: UpdateVirtualNumberInput,
): Promise<VirtualNumberDto> {
  await getOrgNumber(organizationId, numberId);
  const set: Document = { updatedAt: new Date() };
  for (const field of [
    'status',
    'incomingEnabled',
    'outgoingEnabled',
    'destinationE164',
    'assignedApplication',
    'webhookUrl',
    'maskingEnabled',
  ] as const) {
    if (input[field] !== undefined) set[field] = input[field];
  }
  const updated = await getCollection<VirtualNumberRow>('dialog_virtual_numbers').findOneAndUpdate(
    { _id: numberId, organizationId },
    { $set: set },
    { returnDocument: 'after' },
  );
  if (!updated) throw new NotFoundError('Virtual number not found', 'VIRTUAL_NUMBER_NOT_FOUND');
  if (updated.providerNumberId) {
    await getTelephonyProvider().configureNumber(updated.providerNumberId, {
      incomingEnabled: updated.incomingEnabled,
      outgoingEnabled: updated.outgoingEnabled,
      destinationE164: updated.destinationE164,
      webhookUrl: updated.webhookUrl,
      maskingEnabled: updated.maskingEnabled,
    });
  }
  return toNumberDto(updated);
}

export async function incrementNumberUsage(input: {
  virtualNumberId: string;
  direction: 'INCOMING' | 'OUTGOING';
  minutes?: number;
  count?: boolean;
}): Promise<void> {
  const increments: Document = {};
  const count = input.count !== false;
  if (count && input.direction === 'OUTGOING') increments.outboundCount = 1;
  if (count && input.direction === 'INCOMING') increments.inboundCount = 1;
  if (input.minutes) increments.minutesUsed = input.minutes;
  if (!Object.keys(increments).length) return;
  await getCollection<VirtualNumberRow>('dialog_virtual_numbers').updateOne(
    { _id: input.virtualNumberId },
    { $inc: increments, $set: { updatedAt: new Date() } },
  );
}
