class Expo {
  constructor(_options = {}) {}

  static isExpoPushToken(token) {
    if (typeof token !== 'string') return false;
    return (
      (token.startsWith('ExponentPushToken[') ||
        token.startsWith('ExpoPushToken[')) &&
      token.endsWith(']') &&
      token.length > 20
    );
  }

  chunkPushNotifications(messages) {
    const chunks = [];
    for (let i = 0; i < messages.length; i += 100) {
      chunks.push(messages.slice(i, i + 100));
    }
    return chunks;
  }

  async sendPushNotificationsAsync(chunk) {
    return chunk.map((_, idx) => ({ status: 'ok', id: `mock-ticket-${idx + 1}` }));
  }

  chunkPushNotificationReceiptIds(receiptIds) {
    const chunks = [];
    for (let i = 0; i < receiptIds.length; i += 1000) {
      chunks.push(receiptIds.slice(i, i + 1000));
    }
    return chunks;
  }

  async getPushNotificationReceiptsAsync(receiptIds) {
    const out = {};
    for (const id of receiptIds) {
      out[id] = { status: 'ok' };
    }
    return out;
  }
}

module.exports = { Expo, default: Expo };
