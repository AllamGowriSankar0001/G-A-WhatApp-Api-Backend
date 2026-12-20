import type { Collection, Document } from 'mongodb';
import { getDatabase } from './client';
import { InternalServerError } from '../../shared/errors/AppError';

export function getCollection<T extends Document = Document>(
  name: string,
): Collection<T & { _id: string }> {
  const database = getDatabase();
  if (!database) {
    throw new InternalServerError('Database not configured', 'DATABASE_NOT_CONFIGURED');
  }
  return database.collection<T & { _id: string }>(name);
}

export function withId<T extends Document>(document: T): Omit<T, '_id'> & { id: string } {
  const { _id, ...fields } = document;
  return { ...fields, id: String(_id) };
}

export function withoutId<T extends Document>(document: T): Omit<T, 'id'> & { _id: string } {
  const { id, ...fields } = document;
  return { ...fields, _id: id };
}
