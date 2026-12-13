import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { PaymentProvider, PaymentStatus } from '../generated/prisma/enums';
import {
  MercadoPagoService,
  type MercadoPagoOrderInput,
} from './mercado-pago.service';

export interface PayableOrder extends MercadoPagoOrderInput {
  currency: string;
}

export interface CheckoutPaymentData {
  provider: PaymentProvider;
  providerOrderId: string;
  checkoutUrl: string;
}

@Injectable()
export class PaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mercadoPago: MercadoPagoService,
  ) {}

  async createCheckoutPayment(
    order: PayableOrder,
  ): Promise<CheckoutPaymentData> {
    const checkout = await this.mercadoPago.createCheckoutOrder(order);

    await this.prisma.payment.create({
      data: {
        orderId: order.id,
        provider: PaymentProvider.MERCADO_PAGO,
        providerOrderId: checkout.id,
        providerPaymentId: null,
        status: PaymentStatus.PENDING,
        amount: order.total,
        currency: order.currency,
        rawResponse: checkout.snapshot,
        approvedAt: null,
      },
    });

    return {
      provider: PaymentProvider.MERCADO_PAGO,
      providerOrderId: checkout.id,
      checkoutUrl: checkout.checkoutUrl,
    };
  }
}
