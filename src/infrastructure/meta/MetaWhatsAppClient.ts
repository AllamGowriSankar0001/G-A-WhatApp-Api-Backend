import { validateEnv } from '../../config/env';
import { MetaApiError } from '../../shared/errors/sendErrors';
import logger from '../logging/logger';
import { ExternalServiceError } from '../../shared/errors/AppError';
import type {
  MetaCreateMessageTemplateRequest,
  MetaCreateMessageTemplateResponse,
  MetaDeleteMessageTemplateResponse,
  MetaUpdateMessageTemplateRequest,
  MetaUpdateMessageTemplateResponse,
  MetaGraphErrorBody,
  MetaMessageTemplatesListResponse,
  MetaPhoneNumberResponse,
  MetaPhoneNumbersListResponse,
  MetaSendMessageResponse,
  MetaSendTemplateComponent,
  MetaSendTemplateRequest,
  MetaSendTextRequest,
  MetaSubscribeResponse,
  MetaUnsubscribeResponse,
  MetaWabaResponse,
} from './meta.types';

const PHONE_NUMBER_FIELDS =
  'id,display_phone_number,verified_name,quality_rating,messaging_limit_tier,status';

const MESSAGE_TEMPLATE_FIELDS =
  'id,name,status,category,language,components,rejected_reason';

export class MetaWhatsAppClient {
  constructor(private readonly apiVersion: string) {}

  private get baseUrl(): string {
    return `https://graph.facebook.com/${this.apiVersion}`;
  }

  private async request<T>(
    path: string,
    accessToken: string,
    init?: RequestInit,
  ): Promise<T> {
    const url = path.startsWith('http') ? path : `${this.baseUrl}${path}`;
    const method = init?.method ?? 'GET';
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);
    let response: Response;
    try {
      response = await fetch(url, {
      ...init,
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        ...(init?.headers ?? {}),
      },
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new ExternalServiceError(
          'Meta Graph API request timed out after 30 seconds',
          'META_GRAPH_API_TIMEOUT',
        );
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }

    const text = await response.text();
    const body = (text ? (JSON.parse(text) as T & MetaGraphErrorBody) : ({} as T & MetaGraphErrorBody));
    logger.info('Meta WhatsApp API response', {
      method,
      path,
      status: response.status,
      ok: response.ok,
    });

    if (!response.ok) {
      const graphError = body.error;
      const detailText = graphError?.error_data?.details ?? graphError?.error_user_msg;
      const message = detailText
        ? `${graphError?.message ?? 'Meta Graph API request failed'}: ${detailText}`
        : (graphError?.message ?? `Meta Graph API request failed (${response.status})`);
      const errorCode =
        response.status === 429 ? 'META_RATE_LIMITED' : 'META_GRAPH_API_ERROR';
      logger.error('Meta WhatsApp API request failed', {
        method,
        path,
        status: response.status,
        errorCode,
        metaCode: graphError?.code,
        metaSubcode: graphError?.error_subcode,
        fbtraceId: graphError?.fbtrace_id,
      });
      throw new MetaApiError(message, errorCode, response.status, {
        metaCode: graphError?.code,
        metaSubcode: graphError?.error_subcode,
        metaDetails: graphError?.error_data?.details,
        fbtraceId: graphError?.fbtrace_id,
      });
    }

    return body;
  }

  async getWaba(metaWabaId: string, accessToken: string): Promise<MetaWabaResponse> {
    return this.request<MetaWabaResponse>(`/${metaWabaId}`, accessToken);
  }

  async unsubscribeFromWaba(
    metaWabaId: string,
    accessToken: string,
  ): Promise<MetaUnsubscribeResponse> {
    return this.request<MetaUnsubscribeResponse>(`/${metaWabaId}/subscribed_apps`, accessToken, {
      method: 'DELETE',
    });
  }

  /** Required for Meta to deliver webhook events (message status, template status, etc.) for this WABA. */
  async subscribeToWaba(
    metaWabaId: string,
    accessToken: string,
    options?: { overrideCallbackUri?: string; verifyToken?: string },
  ): Promise<MetaSubscribeResponse> {
    const overrideCallbackUri = options?.overrideCallbackUri?.trim();
    const verifyToken = options?.verifyToken?.trim();
    const body =
      overrideCallbackUri && verifyToken
        ? {
            override_callback_uri: overrideCallbackUri,
            verify_token: verifyToken,
          }
        : undefined;

    return this.request<MetaSubscribeResponse>(`/${metaWabaId}/subscribed_apps`, accessToken, {
      method: 'POST',
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }

  async listPhoneNumbers(
    metaWabaId: string,
    accessToken: string,
  ): Promise<MetaPhoneNumbersListResponse> {
    return this.request<MetaPhoneNumbersListResponse>(
      `/${metaWabaId}/phone_numbers?fields=${PHONE_NUMBER_FIELDS}`,
      accessToken,
    );
  }

  async getPhoneNumber(
    metaPhoneNumberId: string,
    accessToken: string,
  ): Promise<MetaPhoneNumberResponse> {
    return this.request<MetaPhoneNumberResponse>(
      `/${metaPhoneNumberId}?fields=${PHONE_NUMBER_FIELDS}`,
      accessToken,
    );
  }

  async listMessageTemplates(
    metaWabaId: string,
    accessToken: string,
    after?: string,
  ): Promise<MetaMessageTemplatesListResponse> {
    const params = new URLSearchParams({
      fields: MESSAGE_TEMPLATE_FIELDS,
      limit: '100',
    });
    if (after) {
      params.set('after', after);
    }

    return this.request<MetaMessageTemplatesListResponse>(
      `/${metaWabaId}/message_templates?${params.toString()}`,
      accessToken,
    );
  }

  async createMessageTemplate(
    metaWabaId: string,
    accessToken: string,
    body: MetaCreateMessageTemplateRequest,
  ): Promise<MetaCreateMessageTemplateResponse> {
    return this.request<MetaCreateMessageTemplateResponse>(
      `/${metaWabaId}/message_templates`,
      accessToken,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );
  }

  async deleteMessageTemplate(
    metaWabaId: string,
    accessToken: string,
    input: { name: string; hsmId?: string | null },
  ): Promise<MetaDeleteMessageTemplateResponse> {
    const params = new URLSearchParams({ name: input.name });
    if (input.hsmId?.trim()) {
      params.set('hsm_id', input.hsmId.trim());
    }

    return this.request<MetaDeleteMessageTemplateResponse>(
      `/${metaWabaId}/message_templates?${params.toString()}`,
      accessToken,
      { method: 'DELETE' },
    );
  }

  async updateMessageTemplate(
    metaTemplateId: string,
    accessToken: string,
    body: MetaUpdateMessageTemplateRequest,
  ): Promise<MetaUpdateMessageTemplateResponse> {
    return this.request<MetaUpdateMessageTemplateResponse>(
      `/${metaTemplateId}`,
      accessToken,
      {
        method: 'POST',
        body: JSON.stringify(body),
      },
    );
  }

  async sendTemplateMessage(
    metaPhoneNumberId: string,
    accessToken: string,
    body: MetaSendTemplateRequest,
  ): Promise<MetaSendMessageResponse> {
    return this.request<MetaSendMessageResponse>(`/${metaPhoneNumberId}/messages`, accessToken, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  async sendTextMessage(
    metaPhoneNumberId: string,
    accessToken: string,
    body: MetaSendTextRequest,
  ): Promise<MetaSendMessageResponse> {
    return this.request<MetaSendMessageResponse>(`/${metaPhoneNumberId}/messages`, accessToken, {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  async startResumableUpload(
    metaAppId: string,
    accessToken: string,
    input: { fileName: string; fileLength: number; fileType: string },
  ): Promise<{ uploadSessionId: string }> {
    const params = new URLSearchParams({
      file_name: input.fileName,
      file_length: String(input.fileLength),
      file_type: input.fileType,
      access_token: accessToken,
    });

    const url = `${this.baseUrl}/${metaAppId}/uploads?${params.toString()}`;
    const response = await fetch(url, { method: 'POST' });
    const body = (await response.json()) as { id?: string } & MetaGraphErrorBody;

    if (!response.ok || !body.id) {
      const message =
        body.error?.message ?? `Meta upload session failed (${response.status})`;
      const errorCode =
        response.status === 429 ? 'META_RATE_LIMITED' : 'META_UPLOAD_SESSION_FAILED';
      throw new MetaApiError(message, errorCode, response.status);
    }

    return { uploadSessionId: body.id };
  }

  async completeResumableUpload(
    uploadSessionId: string,
    accessToken: string,
    fileBuffer: Buffer,
    fileOffset = 0,
  ): Promise<{ handle: string }> {
    const sessionPath = uploadSessionId.startsWith('upload:')
      ? `/${uploadSessionId}`
      : `/upload:${uploadSessionId}`;

    const url = `${this.baseUrl}${sessionPath}`;
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `OAuth ${accessToken}`,
        file_offset: String(fileOffset),
        'Content-Type': 'application/octet-stream',
      },
      body: fileBuffer,
    });

    const body = (await response.json()) as { h?: string } & MetaGraphErrorBody;

    if (!response.ok || !body.h) {
      const message =
        body.error?.message ?? `Meta upload binary failed (${response.status})`;
      const errorCode =
        response.status === 429 ? 'META_RATE_LIMITED' : 'META_UPLOAD_BINARY_FAILED';
      throw new MetaApiError(message, errorCode, response.status);
    }

    return { handle: body.h };
  }

  async uploadResumableMedia(
    metaAppId: string,
    accessToken: string,
    input: { fileName: string; fileBuffer: Buffer; mimeType: string },
  ): Promise<{ handle: string }> {
    const { uploadSessionId } = await this.startResumableUpload(metaAppId, accessToken, {
      fileName: input.fileName,
      fileLength: input.fileBuffer.byteLength,
      fileType: input.mimeType,
    });

    return this.completeResumableUpload(uploadSessionId, accessToken, input.fileBuffer);
  }
}

let clientInstance: MetaWhatsAppClient | null = null;

export function getMetaWhatsAppClient(): MetaWhatsAppClient {
  if (!clientInstance) {
    clientInstance = new MetaWhatsAppClient(validateEnv().META_API_VERSION);
  }
  return clientInstance;
}
