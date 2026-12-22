import { ForbiddenException } from '@nestjs/common';
import { CashfreeWebhookService } from './cashfree-webhook.service';
import { PaymentTransactionStatus } from '../payments.constants';

jest.mock('@nestjs/config', () => ({
  ConfigService: jest.fn().mockImplementation(() => ({
    get: jest.fn(),
  })),
}));

describe('CashfreeWebhookService', () => {
  const mockProvider = {
    verifyWebhookSignature: jest.fn(),
    interpretWebhookEvent: jest.fn(),
    verifyOrderFromApi: jest.fn(),
  };

  const mockPaymentsService = {
    applyVerifiedOutcome: jest.fn(),
  };

  let service: CashfreeWebhookService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new CashfreeWebhookService(
      mockProvider as any,
      mockPaymentsService as any,
    );
  });

  it('rejects webhooks with an invalid signature', async () => {
    mockProvider.verifyWebhookSignature.mockReturnValue(false);

    await expect(
      service.handle('bad', '123', '{}', {}),
    ).rejects.toThrow(ForbiddenException);
    expect(mockPaymentsService.applyVerifiedOutcome).not.toHaveBeenCalled();
  });

  it('re-verifies order status from API and applies outcome on valid webhook', async () => {
    mockProvider.verifyWebhookSignature.mockReturnValue(true);
    mockProvider.interpretWebhookEvent.mockReturnValue({
      kind: 'ORDER',
      event: 'PAYMENT_SUCCESS_WEBHOOK',
      transactionId: 'PF_TXN_1',
    });
    mockProvider.verifyOrderFromApi.mockResolvedValue({
      signatureValid: true,
      transactionId: 'PF_TXN_1',
      status: PaymentTransactionStatus.SUCCESS,
      amountPaise: 50000,
    });
    mockPaymentsService.applyVerifiedOutcome.mockResolvedValue({
      outcome: 'APPLIED',
      status: PaymentTransactionStatus.SUCCESS,
    });

    const result = await service.handle('sig', '123', '{}', {
      type: 'PAYMENT_SUCCESS_WEBHOOK',
    });

    expect(result).toEqual({
      received: true,
      outcome: 'APPLIED',
      status: PaymentTransactionStatus.SUCCESS,
      transactionId: 'PF_TXN_1',
    });
    expect(mockProvider.verifyOrderFromApi).toHaveBeenCalledWith('PF_TXN_1');
    expect(mockPaymentsService.applyVerifiedOutcome).toHaveBeenCalled();
  });
});
