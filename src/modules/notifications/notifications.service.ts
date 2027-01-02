import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { Expo, type ExpoPushMessage, type ExpoPushTicket } from 'expo-server-sdk';
import { PrismaService } from '../../prisma/prisma.service';
import type { NotificationMessage } from './notification-templates';

export const EXPO_CLIENT_TOKEN = 'EXPO_PUSH_CLIENT';
const RECEIPT_CHECK_DELAY_MS = 15 * 60 * 1000;
const STUCK_PENDING_RECOVERY_MS = 2 * 60 * 1000;
const STALE_SENDING_UNKNOWN_MS = 10 * 60 * 1000;

export interface PushSendResult {
  sent: boolean;
  reason?: 'DISABLED' | 'DUPLICATE_EVENT' | 'NO_TOKENS' | 'ERROR';
  notificationId?: string;
  ticketCount?: number;
  failedCount?: number;
  removedTokens?: number;
}

export interface SendNotificationInput extends NotificationMessage {
  userId: string;
  eventKey: string;
  extraData?: Record<string, unknown>;
}

export interface ExpoLikeClient {
  chunkPushNotifications(messages: ExpoPushMessage[]): ExpoPushMessage[][];
  sendPushNotificationsAsync(chunk: ExpoPushMessage[]): Promise<ExpoPushTicket[]>;
  chunkPushNotificationReceiptIds(receiptIds: string[]): string[][];
  getPushNotificationReceiptsAsync(
    receiptIds: string[],
  ): Promise<
    Record<
      string,
      { status: 'ok' } | { status: 'error'; message?: string; details?: { error?: string } }
    >
  >;
}

@Injectable()
export class NotificationsService {
  private readonly logger = new Logger(NotificationsService.name);
  private readonly expo: ExpoLikeClient;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(EXPO_CLIENT_TOKEN) injectedExpo?: ExpoLikeClient,
  ) {
    this.expo =
      injectedExpo ??
      new Expo({
        accessToken: process.env.EXPO_ACCESS_TOKEN?.trim() || undefined,
      });
  }

  // ── Token Management ──────────────────────────────────────────────

  async registerDeviceToken(
    userId: string,
    rawToken: string,
    platform: 'android' | 'ios' | 'web' = 'android',
  ) {
    const token = rawToken?.trim();
    if (!token || !Expo.isExpoPushToken(token)) {
      throw new BadRequestException({
        error: 'INVALID_EXPO_PUSH_TOKEN',
        message: 'Invalid Expo push token format',
      });
    }

    const now = new Date();
    const record = await this.prisma.deviceToken.upsert({
      where: { token },
      update: {
        userId,
        platform,
        isActive: true,
        lastSeenAt: now,
      },
      create: {
        userId,
        token,
        platform,
        isActive: true,
        lastSeenAt: now,
      },
      select: {
        id: true,
        platform: true,
        isActive: true,
        lastSeenAt: true,
      },
    });

    this.logger.log(
      `Device token registered userId=${userId} platform=${platform} tokenId=${record.id}`,
    );
    return { success: true, device: record };
  }

  async unregisterDeviceToken(userId: string, rawToken: string) {
    const token = rawToken?.trim();
    if (!token) {
      return { success: true, removed: 0 };
    }
    const deleted = await this.prisma.deviceToken.deleteMany({
      where: { userId, token },
    });
    this.logger.log(
      `Device token removed userId=${userId} removed=${deleted.count}`,
    );
    return { success: true, removed: deleted.count };
  }

  // ── Customer In-App Notification Feed ─────────────────────────────

  async listCustomerNotifications(userId: string, page = 1, limit = 20) {
    const safePage = Math.max(1, page);
    const safeLimit = Math.min(100, Math.max(1, limit));
    const skip = (safePage - 1) * safeLimit;

    const [rows, total, unreadCount] = await Promise.all([
      this.prisma.notification.findMany({
        where: { userId },
        orderBy: { createdAt: 'desc' },
        skip,
        take: safeLimit,
        select: {
          id: true,
          eventNumber: true,
          type: true,
          title: true,
          body: true,
          data: true,
          isRead: true,
          createdAt: true,
        },
      }),
      this.prisma.notification.count({ where: { userId } }),
      this.prisma.notification.count({ where: { userId, isRead: false } }),
    ]);

    return {
      data: rows.map((r) => ({
        id: r.id,
        eventNumber: r.eventNumber,
        type: r.type,
        title: r.title,
        body: r.body,
        data: r.data ?? {},
        isRead: r.isRead,
        createdAt: r.createdAt.toISOString(),
      })),
      unreadCount,
      pagination: {
        page: safePage,
        limit: safeLimit,
        total,
        totalPages: Math.max(1, Math.ceil(total / safeLimit)),
      },
    };
  }

  async markRead(userId: string, notificationId: string) {
    await this.prisma.notification.updateMany({
      where: { id: notificationId, userId, isRead: false },
      data: { isRead: true },
    });
    return { success: true };
  }

  async markAllRead(userId: string) {
    const res = await this.prisma.notification.updateMany({
      where: { userId, isRead: false },
      data: { isRead: true },
    });
    return { success: true, updated: res.count };
  }

  // ── Shared Push Sender (Never Throws, Crash-Safe Claim) ───────────

  async sendNotification(input: SendNotificationInput): Promise<PushSendResult> {
    if (!input.userId || !input.eventKey) {
      return { sent: false, reason: 'ERROR' };
    }

    if ((process.env.PUSH_ENABLED || '').trim().toLowerCase() === 'false') {
      this.logger.warn(
        `Push disabled (PUSH_ENABLED=false) event=#${input.eventNumber} key=${input.eventKey}`,
      );
      return { sent: false, reason: 'DISABLED' };
    }

    const payloadData: Record<string, unknown> = {
      ...(input.extraData ?? {}),
      screen: input.screen,
      type: input.type,
      eventNumber: input.eventNumber,
    };

    let notificationId: string;
    try {
      const created = await this.prisma.notification.create({
        data: {
          userId: input.userId,
          eventKey: input.eventKey,
          eventNumber: input.eventNumber,
          type: input.type,
          channelId: input.channelId,
          title: input.title,
          body: input.body,
          data: payloadData as Prisma.InputJsonValue,
          sendStatus: 'PENDING',
        },
        select: { id: true },
      });
      notificationId = created.id;
    } catch (err) {
      if (this.isUniqueViolation(err)) {
        this.logger.debug(
          `Duplicate push skipped event=#${input.eventNumber} key=${input.eventKey}`,
        );
        return { sent: false, reason: 'DUPLICATE_EVENT' };
      }
      this.logger.error(
        `Push notification insert failed event=#${input.eventNumber} key=${input.eventKey} err=${err instanceof Error ? err.message : 'unknown'}`,
      );
      return { sent: false, reason: 'ERROR' };
    }

    return this.deliverPersistedNotification({
      id: notificationId,
      userId: input.userId,
      eventKey: input.eventKey,
      eventNumber: input.eventNumber,
      channelId: input.channelId,
      title: input.title,
      body: input.body,
      payloadData,
    });
  }

  /**
   * Atomically claims a PENDING row (PENDING -> SENDING) before calling Expo,
   * guaranteeing a notification is never sent twice even if a retry or the
   * scheduled recovery job races with the original caller.
   */
  private async deliverPersistedNotification(row: {
    id: string;
    userId: string;
    eventKey: string;
    eventNumber: number;
    channelId: string;
    title: string;
    body: string;
    payloadData: Record<string, unknown>;
  }): Promise<PushSendResult> {
    try {
      const claimed = await this.prisma.notification.updateMany({
        where: { id: row.id, sendStatus: 'PENDING' },
        data: { sendStatus: 'SENDING' },
      });
      if (claimed.count === 0) {
        return { sent: false, reason: 'DUPLICATE_EVENT', notificationId: row.id };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message.slice(0, 500) : 'ClaimError';
      this.logger.error(
        `Push claim failed event=#${row.eventNumber} key=${row.eventKey} err=${msg}`,
      );
      return { sent: false, reason: 'ERROR', notificationId: row.id };
    }

    try {
      const devices = await this.prisma.deviceToken.findMany({
        where: { userId: row.userId, isActive: true },
        select: { id: true, token: true },
      });

      const validTokens: string[] = [];
      const invalidTokens: string[] = [];
      for (const d of devices) {
        if (Expo.isExpoPushToken(d.token)) {
          validTokens.push(d.token);
        } else {
          invalidTokens.push(d.token);
        }
      }

      if (invalidTokens.length > 0) {
        await this.prisma.deviceToken.deleteMany({
          where: { token: { in: invalidTokens } },
        });
      }

      if (validTokens.length === 0) {
        await this.prisma.notification.update({
          where: { id: row.id },
          data: {
            sendStatus: 'NO_TOKENS',
            receiptStatus: 'NONE',
            errorMessage:
              invalidTokens.length > 0
                ? 'Removed invalid Expo token(s); no valid devices remaining'
                : null,
          },
        });
        this.logger.log(
          `Push saved (no active device tokens) event=#${row.eventNumber} key=${row.eventKey} status=NO_TOKENS`,
        );
        return {
          sent: false,
          reason: 'NO_TOKENS',
          notificationId: row.id,
          removedTokens: invalidTokens.length,
        };
      }

      const messages: ExpoPushMessage[] = validTokens.map((to) => ({
        to,
        title: row.title,
        body: row.body,
        data: row.payloadData,
        channelId: row.channelId,
        sound: row.channelId === 'quiet' ? null : 'default',
        priority: row.channelId === 'quiet' ? 'default' : 'high',
      }));

      const chunks = this.expo.chunkPushNotifications(messages);
      const ticketIds: string[] = [];
      const receiptMap: Record<string, string> = {};
      const tokensToRemove = new Set<string>(invalidTokens);
      const errors: string[] = [];
      let failedCount = 0;
      let cursor = 0;

      for (const chunk of chunks) {
        try {
          const tickets = await this.expo.sendPushNotificationsAsync(chunk);
          for (let i = 0; i < tickets.length; i++) {
            const ticket = tickets[i];
            const token = validTokens[cursor + i];
            if (ticket.status === 'ok') {
              ticketIds.push(ticket.id);
              if (token) receiptMap[ticket.id] = token;
            } else {
              failedCount++;
              const code = ticket.details?.error || 'UNKNOWN_ERROR';
              errors.push(`${code}:${ticket.message || ''}`.slice(0, 180));
              if (code === 'DeviceNotRegistered' && token) {
                tokensToRemove.add(token);
              }
            }
          }
        } catch (chunkErr) {
          failedCount += chunk.length;
          errors.push(
            chunkErr instanceof Error ? chunkErr.message.slice(0, 180) : 'CHUNK_SEND_ERROR',
          );
        }
        cursor += chunk.length;
      }

      if (tokensToRemove.size > 0) {
        await this.prisma.deviceToken.deleteMany({
          where: { token: { in: Array.from(tokensToRemove) } },
        });
      }

      const sendStatus =
        ticketIds.length > 0 && failedCount === 0
          ? 'SENT'
          : ticketIds.length > 0
            ? 'PARTIAL_ERROR'
            : 'FAILED';

      await this.prisma.notification.update({
        where: { id: row.id },
        data: {
          sendStatus,
          ticketIds,
          ticketCount: ticketIds.length,
          errorMessage: errors.length > 0 ? errors.join(' | ').slice(0, 500) : null,
          sentAt: ticketIds.length > 0 ? new Date() : null,
          receiptStatus: ticketIds.length > 0 ? 'PENDING' : 'NONE',
          receiptMap:
            Object.keys(receiptMap).length > 0
              ? (receiptMap as Prisma.InputJsonValue)
              : Prisma.JsonNull,
        },
      });

      this.logger.log(
        `Push send result event=#${row.eventNumber} key=${row.eventKey} channel=${row.channelId} status=${sendStatus} tickets=${ticketIds.length} failed=${failedCount} removedTokens=${tokensToRemove.size}`,
      );

      return {
        sent: ticketIds.length > 0,
        reason: ticketIds.length > 0 ? undefined : 'ERROR',
        notificationId: row.id,
        ticketCount: ticketIds.length,
        failedCount,
        removedTokens: tokensToRemove.size,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message.slice(0, 500) : 'UnknownError';
      this.logger.error(
        `Push send failed event=#${row.eventNumber} key=${row.eventKey} err=${msg}`,
      );
      try {
        await this.prisma.notification.update({
          where: { id: row.id },
          data: {
            sendStatus: 'FAILED',
            receiptStatus: 'NONE',
            errorMessage: msg,
          },
        });
      } catch {}
      return { sent: false, reason: 'ERROR', notificationId: row.id };
    }
  }

  // ── Restart-Safe Recovery (Scheduled Job) ─────────────────────────

  /**
   * Called periodically by NotificationsJob (survives restarts):
   * 1. PENDING rows older than 2 minutes never reached Expo (claim happens
   *    before send), so they can be safely claimed and sent once.
   * 2. SENDING rows older than 10 minutes may have crashed mid-call to Expo,
   *    so we never auto-resend (avoiding duplicates) — we mark them
   *    SEND_UNKNOWN so they are visible instead of silently stuck forever.
   */
  async recoverStuckNotifications(
    now: Date = new Date(),
    batchLimit = 50,
  ): Promise<{ recoveredSent: number; recoveredFailed: number; markedUnknown: number }> {
    if ((process.env.PUSH_ENABLED || '').trim().toLowerCase() === 'false') {
      return { recoveredSent: 0, recoveredFailed: 0, markedUnknown: 0 };
    }

    const pendingCutoff = new Date(now.getTime() - STUCK_PENDING_RECOVERY_MS);
    const sendingCutoff = new Date(now.getTime() - STALE_SENDING_UNKNOWN_MS);

    const unknownResult = await this.prisma.notification.updateMany({
      where: {
        sendStatus: 'SENDING',
        updatedAt: { lte: sendingCutoff },
      },
      data: {
        sendStatus: 'SEND_UNKNOWN',
        receiptStatus: 'NONE',
        errorMessage:
          'Server stopped while sending; not auto-retried to avoid duplicate push',
      },
    });

    const stuckPending = await this.prisma.notification.findMany({
      where: {
        sendStatus: 'PENDING',
        updatedAt: { lte: pendingCutoff },
      },
      orderBy: { createdAt: 'asc' },
      take: batchLimit,
      select: {
        id: true,
        userId: true,
        eventKey: true,
        eventNumber: true,
        channelId: true,
        title: true,
        body: true,
        data: true,
      },
    });

    let recoveredSent = 0;
    let recoveredFailed = 0;
    for (const row of stuckPending) {
      const payloadData =
        row.data && typeof row.data === 'object' && !Array.isArray(row.data)
          ? (row.data as Record<string, unknown>)
          : {};
      const res = await this.deliverPersistedNotification({
        id: row.id,
        userId: row.userId,
        eventKey: row.eventKey,
        eventNumber: row.eventNumber,
        channelId: row.channelId,
        title: row.title,
        body: row.body,
        payloadData,
      });
      if (res.sent) recoveredSent++;
      else if (res.reason !== 'DUPLICATE_EVENT') recoveredFailed++;
    }

    if (recoveredSent + recoveredFailed + unknownResult.count > 0) {
      this.logger.warn(
        `Notification recovery recoveredSent=${recoveredSent} recoveredFailed=${recoveredFailed} markedUnknown=${unknownResult.count}`,
      );
    }

    return {
      recoveredSent,
      recoveredFailed,
      markedUnknown: unknownResult.count,
    };
  }

  // ── Scheduled Receipt Checking & Token Cleanup ────────────────────

  async checkPendingReceipts(
    batchLimit = 100,
    now: Date = new Date(),
  ): Promise<{
    checkedNotifications: number;
    okReceipts: number;
    errorReceipts: number;
    removedTokens: number;
  }> {
    const readyBefore = new Date(now.getTime() - RECEIPT_CHECK_DELAY_MS);
    const pending = await this.prisma.notification.findMany({
      where: {
        receiptStatus: 'PENDING',
        ticketCount: { gt: 0 },
        sentAt: { lte: readyBefore },
      },
      orderBy: { sentAt: 'asc' },
      take: batchLimit,
      select: {
        id: true,
        eventKey: true,
        ticketIds: true,
        receiptMap: true,
      },
    });

    let okReceipts = 0;
    let errorReceipts = 0;
    const tokensToRemove = new Set<string>();

    for (const row of pending) {
      const receiptMap =
        row.receiptMap && typeof row.receiptMap === 'object' && !Array.isArray(row.receiptMap)
          ? (row.receiptMap as Record<string, string>)
          : {};
      const ids = row.ticketIds.filter(Boolean);
      if (ids.length === 0) {
        await this.prisma.notification.update({
          where: { id: row.id },
          data: { receiptStatus: 'NONE', receiptCheckedAt: now },
        });
        continue;
      }

      const chunks = this.expo.chunkPushNotificationReceiptIds(ids);
      let rowOk = 0;
      let rowErr = 0;
      const errors: string[] = [];

      for (const chunk of chunks) {
        try {
          const receipts = await this.expo.getPushNotificationReceiptsAsync(chunk);
          for (const id of chunk) {
            const receipt = receipts[id];
            if (!receipt) continue;
            if (receipt.status === 'ok') {
              rowOk++;
              okReceipts++;
            } else {
              rowErr++;
              errorReceipts++;
              const code = receipt.details?.error || 'UNKNOWN_RECEIPT_ERROR';
              errors.push(`${code}:${receipt.message || ''}`.slice(0, 180));
              if (code === 'DeviceNotRegistered') {
                const token = receiptMap[id];
                if (token) tokensToRemove.add(token);
              }
            }
          }
        } catch (err) {
          this.logger.warn(
            `Receipt fetch failed for key=${row.eventKey}: ${err instanceof Error ? err.message : 'unknown'}`,
          );
          return {
            checkedNotifications: 0,
            okReceipts,
            errorReceipts,
            removedTokens: tokensToRemove.size,
          };
        }
      }

      const receiptStatus = rowErr > 0 ? 'ERROR' : rowOk > 0 ? 'OK' : 'PENDING';
      if (receiptStatus !== 'PENDING') {
        await this.prisma.notification.update({
          where: { id: row.id },
          data: {
            receiptStatus,
            receiptCheckedAt: now,
            ...(errors.length > 0 ? { errorMessage: errors.join(' | ').slice(0, 500) } : {}),
          },
        });
      }
    }

    if (tokensToRemove.size > 0) {
      await this.prisma.deviceToken.deleteMany({
        where: { token: { in: Array.from(tokensToRemove) } },
      });
      this.logger.log(
        `Removed ${tokensToRemove.size} DeviceNotRegistered token(s) after receipt check`,
      );
    }

    return {
      checkedNotifications: pending.length,
      okReceipts,
      errorReceipts,
      removedTokens: tokensToRemove.size,
    };
  }

  private isUniqueViolation(err: unknown): boolean {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return true;
    }
    return Boolean(
      err && typeof err === 'object' && 'code' in err && (err as { code?: string }).code === 'P2002',
    );
  }
}
