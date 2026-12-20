export const MessageType = {
  TEMPLATE: 'TEMPLATE',
  TEXT: 'TEXT',
  IMAGE: 'IMAGE',
  DOCUMENT: 'DOCUMENT',
  AUDIO: 'AUDIO',
  INTERACTIVE: 'INTERACTIVE',
  UNKNOWN: 'UNKNOWN',
  VIDEO: 'VIDEO',
} as const;
export type MessageType = (typeof MessageType)[keyof typeof MessageType];

export type MessageDirection = 'INBOUND' | 'OUTBOUND';
export type MessageStatus = 'QUEUED' | 'SENT' | 'DELIVERED' | 'READ' | 'FAILED';
export type NotificationSource = 'EVENT' | 'MANUAL' | 'INTERNAL' | 'CAMPAIGN' | 'WEBHOOK';
export type CampaignStatus = 'SENDING' | 'COMPLETED' | 'STOPPED';
export type CampaignRecipientStatus =
  | 'PENDING'
  | 'SENDING'
  | 'QUEUED'
  | 'SENT'
  | 'DELIVERED'
  | 'READ'
  | 'FAILED'
  | 'DUPLICATE'
  | 'CANCELLED';
export type CallRecordStatus =
  | 'QUEUED'
  | 'RINGING'
  | 'ACTIVE'
  | 'COMPLETED'
  | 'MISSED'
  | 'REJECTED'
  | 'FAILED'
  | 'NO_ANSWER'
  | 'BUSY'
  | 'CANCELLED';
