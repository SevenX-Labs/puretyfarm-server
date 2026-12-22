export interface CashfreeCreateOrderRequest {
  order_id: string;
  order_amount: number;
  order_currency: string;
  customer_details: {
    customer_id: string;
    customer_name: string;
    customer_email?: string;
    customer_phone: string;
  };
  order_meta?: {
    return_url?: string;
    notify_url?: string;
  };
  order_note?: string;
}

export interface CashfreeOrderResponse {
  cf_order_id?: string | number;
  order_id: string;
  order_amount?: number;
  order_currency?: string;
  order_status: string;
  payment_session_id?: string;
  order_expiry_time?: string;
}

export interface CashfreePaymentEntity {
  cf_payment_id?: string | number;
  order_id?: string;
  payment_amount?: number;
  payment_currency?: string;
  payment_status?: string;
  payment_message?: string;
  bank_reference?: string;
  payment_time?: string;
  error_details?: {
    error_code?: string;
    error_description?: string;
  };
}

export interface CashfreeCreateRefundRequest {
  refund_amount: number;
  refund_id: string;
  refund_note?: string;
}

export interface CashfreeRefundResponse {
  cf_refund_id?: string | number;
  refund_id?: string;
  order_id?: string;
  refund_amount?: number;
  refund_status?: string;
  status_description?: string;
}

export interface CashfreeWebhookPayload {
  type?: string;
  event_time?: string;
  data?: {
    order?: {
      order_id?: string;
      order_amount?: number;
      order_currency?: string;
    };
    payment?: CashfreePaymentEntity;
    refund?: CashfreeRefundResponse;
  };
}
