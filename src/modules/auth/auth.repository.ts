import { getCollection } from '../../infrastructure/mongodb/collections';
import type { Document } from 'mongodb';
import { ConflictError } from '../../shared/errors/AppError';
import type { UpdateProfileInput } from './auth.schemas';

type UserDocument = Document & {
  _id: string;
  email: string;
  firstName: string;
  lastName: string;
  passwordHash: string | null;
  isActive: boolean;
};

type MembershipDocument = Document & {
  _id: string;
  organizationId: string;
  userId: string;
  role: 'ADMIN' | 'MANAGER' | 'AGENT' | 'VIEWER';
  createdAt: Date;
};

type OrganizationDocument = Document & {
  _id: string;
  slug: string;
  isActive: boolean;
};

export type UserWithMembershipDto = {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  passwordHash: string | null;
  isActive: boolean;
  organizationId: string;
  organizationSlug: string;
  role: 'ADMIN' | 'MANAGER' | 'AGENT' | 'VIEWER';
};

async function findUserWithMembership(user: UserDocument | null): Promise<UserWithMembershipDto | null> {
  if (!user) {
    return null;
  }

  const membership = await getCollection<MembershipDocument>('dialog_organization_members')
    .find({ userId: user._id })
    .sort({ createdAt: 1 })
    .limit(1)
    .next();
  if (!membership) {
    return null;
  }

  const organization = await getCollection<OrganizationDocument>('dialog_organizations').findOne({
    _id: membership.organizationId,
    isActive: true,
  });
  if (!organization) {
    return null;
  }

  return {
    id: user._id,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    passwordHash: user.passwordHash,
    isActive: user.isActive,
    organizationId: organization._id,
    organizationSlug: organization.slug,
    role: membership.role,
  };
}

export async function findUserByEmailWithMembership(email: string): Promise<UserWithMembershipDto | null> {
  const user = await getCollection<UserDocument>('dialog_users').findOne({
    email: email.toLowerCase(),
  });
  return findUserWithMembership(user);
}

export async function findUserByIdWithMembership(userId: string): Promise<UserWithMembershipDto | null> {
  const user = await getCollection<UserDocument>('dialog_users').findOne({ _id: userId });
  return findUserWithMembership(user);
}

export async function updateUserLastLogin(userId: string): Promise<void> {
  await getCollection<UserDocument>('dialog_users').updateOne(
    { _id: userId },
    { $set: { lastLoginAt: new Date(), updatedAt: new Date() } },
  );
}

export async function updateUserProfile(userId: string, input: UpdateProfileInput): Promise<void> {
  const users = getCollection<UserDocument>('dialog_users');
  try {
    await users.updateOne(
      { _id: userId },
      {
        $set: {
          email: input.email,
          firstName: input.firstName,
          lastName: input.lastName,
          updatedAt: new Date(),
        },
      },
    );
  } catch (error) {
    if (isDuplicateKeyError(error)) {
      throw new ConflictError('An account with this email already exists', 'EMAIL_ALREADY_IN_USE');
    }
    throw error;
  }
}

function isDuplicateKeyError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 11000;
}
