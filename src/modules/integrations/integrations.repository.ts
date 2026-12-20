import { getCollection } from '../../infrastructure/mongodb/collections';

export async function findActiveOrganizationById(
  organizationId: string,
): Promise<{ id: string; slug: string } | null> {
  const row = await getCollection<{ _id: string; slug: string }>('dialog_organizations').findOne(
    { _id: organizationId, isActive: true },
    { projection: { _id: 1, slug: 1 } },
  );
  return row ? { id: row._id, slug: row.slug } : null;
}
