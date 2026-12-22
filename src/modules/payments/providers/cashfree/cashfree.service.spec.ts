import { createHmac } from 'crypto';
import { CashfreeService } from './cashfree.service';
import { PaymentTransactionStatus } from '../../payments.constants';

jest.mock('@nestjs/config', () => ({
  ConfigService: jest.fn().mockImplementation(() => ({
    get: jest.fn(),
  })),
}));

describe('CashfreeService', () => {
  const secretKey = 'test_cf_secret_key';
  const mockConfig = {
    get: jest.fn((key: string) => {
      if (key === 'CASHFREE_SECRET_KEY') return secretKey;
      if (key === 'PAYMENT_RETURN_BASE_URL') return 'https://puretyfarm.in';
      if (key === 'API_PUBLIC_URL') return 'https://api.puretyfarm.in';
      return undefined;
    }),
  };

  const mockClient = {
    createOrder: jest.fn(),
    getOrder: jest.fn(),
    getOrderPayments: jest.fn(),
    createRefund: jest.fn(),
  };

  let service: CashfreeService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new CashfreeService(mockConfig as any, mockClient as any);
  });

  it('creates a Cashfree order and returns checkout session instruction', async () => {
    mockClient.createOrder.mockResolvedValue({
      cf_order_id: '123456',
      order_id: 'PF_TXN_1',
      order_status: 'ACTIVE',
      payment_session_id: 'session_abc123',
    });

    const result = await service.createPayment({
      transactionId: 'PF_TXN_1',
      amountPaise: 50000,
      productInfo: 'Wallet Top-up',
      customerFirstName: 'Sahil',
      customerPhone: '+919876543210',
      channel: 'WEB',
    });

    expect(mockClient.createOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        order_id: 'PF_TXN_1',
        order_amount: 500,
        order_currency: 'INR',
      }),
    );
    expect(result.method).toBe('REDIRECT');
    expect(result.token).toBe('session_abc123');
    expect(result.redirectUrl).toContain('session_abc123');
  });

  it('omits return_url for mobile SDK payments while keeping webhook notify_url', async () => {
    mockClient.createOrder.mockResolvedValue({
      cf_order_id: '123457',
      order_id: 'PF_TXN_SDK_1',
      order_status: 'ACTIVE',
      payment_session_id: 'session_sdk_123',
    });

    const result = await service.createPayment({
      transactionId: 'PF_TXN_SDK_1',
      amountPaise: 50000,
      productInfo: 'Wallet Top-up',
      customerFirstName: 'Sahil',
      customerPhone: '+919876543210',
      channel: 'SDK',
    });

    const calledArg = mockClient.createOrder.mock.calls[0][0];
    expect(calledArg.order_meta.return_url).toBeUndefined();
    expect(calledArg.order_meta.notify_url).toBe(
      'https://api.puretyfarm.in/api/v1/webhooks/cashfree',
    );
    expect(result.method).toBe('SDK');
    expect(result.token).toBe('session_sdk_123');
  });

  it('verifies a paid order from Cashfree API', async () => {
    mockClient.getOrder.mockResolvedValue({
      cf_order_id: '123456',
      order_id: 'PF_TXN_1',
      order_amount: 500,
      order_status: 'PAID',
    });
    mockClient.getOrderPayments.mockResolvedValue([
      {
        cf_payment_id: '98765',
        payment_amount: 500,
        payment_status: 'SUCCESS',
      },
    ]);

    const result = await service.verifyOrderFromApi('PF_TXN_1');

    expect(result.signatureValid).toBe(true);
    expect(result.status).toBe(PaymentTransactionStatus.SUCCESS);
    expect(result.amountPaise).toBe(50000);
    expect(result.providerPaymentId).toBe('98765');
  });

  it('verifies valid HMAC webhook signature and rejects tampered payloads', () => {
    const timestamp = '1700000000';
    const rawBody = JSON.stringify({ type: 'PAYMENT_SUCCESS_WEBHOOK' });
    const signature = createHmac('sha256', secretKey)
      .update(`${timestamp}${rawBody}`)
      .digest('base64');

    expect(service.verifyWebhookSignature(signature, timestamp, rawBody)).toBe(
      true,
    );
    expect(
      service.verifyWebhookSignature('bad-sig', timestamp, rawBody),
    ).toBe(false);
    expect(
      service.verifyWebhookSignature(signature, timestamp, `${rawBody} `),
    ).toBe(false);
  });
});
