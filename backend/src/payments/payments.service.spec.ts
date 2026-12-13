jest.mock('../prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));

jest.mock('./mercado-pago.service', () => ({
  MercadoPagoService: class MercadoPagoService {},
}));

import { BadGatewayException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '../generated/prisma/client';
import { PaymentProvider, PaymentStatus } from '../generated/prisma/enums';
import {
  MercadoPagoService,
  type MercadoPagoCheckoutOrder,
  type MercadoPagoOrderInput,
} from './mercado-pago.service';
import { type PayableOrder, PaymentsService } from './payments.service';

interface CreatedPaymentData {
  orderId: string;
  provider: string;
  providerOrderId: string;
  providerPaymentId: string | null;
  status: string;
  amount: Prisma.Decimal;
  currency: string;
  rawResponse: unknown;
  approvedAt: Date | null;
}

describe('PaymentsService', () => {
  let service: PaymentsService;

  const paymentCreate = jest.fn<
    Promise<unknown>,
    [{ data: CreatedPaymentData }]
  >();
  const createCheckoutOrder = jest.fn<
    Promise<MercadoPagoCheckoutOrder>,
    [MercadoPagoOrderInput]
  >();

  const prismaMock = {
    payment: { create: paymentCreate },
    order: { update: jest.fn() },
    product: { update: jest.fn(), updateMany: jest.fn() },
  };

  const mercadoPagoMock = { createCheckoutOrder };

  const order: PayableOrder = {
    id: '9b2f1c7e-3a64-4d58-9e0b-5c1d2e3f4a5b',
    orderNumber: 'ORD-1760000000000-A1B2C3D4',
    customerEmail: 'comprador@testuser.com',
    total: new Prisma.Decimal('5500.48'),
    shippingCost: new Prisma.Decimal('1000'),
    currency: 'ARS',
    items: [
      {
        productName: 'Chapita redonda',
        unitPrice: new Prisma.Decimal('1999.99'),
        quantity: 2,
      },
    ],
  };

  const checkout: MercadoPagoCheckoutOrder = {
    id: 'ORDTST01KS5AJ6HTK2HRQ3XJ3C2JCKP9',
    checkoutUrl:
      'https://www.mercadopago.com.ar/checkout/v1/redirect?order_id=ORDTST01',
    snapshot: {
      id: 'ORDTST01KS5AJ6HTK2HRQ3XJ3C2JCKP9',
      status: 'created',
      statusDetail: 'created',
      checkoutUrl:
        'https://www.mercadopago.com.ar/checkout/v1/redirect?order_id=ORDTST01',
      externalReference: 'ORD-1760000000000-A1B2C3D4',
      currency: 'ARS',
      totalAmount: '5500.48',
      createdDate: '2026-12-11T15:00:00.000Z',
    },
  };

  function getCreatedPaymentData(): CreatedPaymentData {
    const [args] = paymentCreate.mock.calls[0];

    return args.data;
  }

  beforeEach(async () => {
    jest.resetAllMocks();

    createCheckoutOrder.mockResolvedValue(checkout);
    paymentCreate.mockResolvedValue({ id: 'payment-1' });

    const moduleRef = await Test.createTestingModule({
      providers: [
        PaymentsService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: MercadoPagoService, useValue: mercadoPagoMock },
      ],
    }).compile();

    service = moduleRef.get(PaymentsService);
  });

  it('llama a MercadoPagoService con la orden recibida', async () => {
    await service.createCheckoutPayment(order);

    expect(createCheckoutOrder).toHaveBeenCalledTimes(1);
    expect(createCheckoutOrder).toHaveBeenCalledWith(order);
  });

  it('crea el Payment únicamente después de recibir una respuesta válida', async () => {
    await service.createCheckoutPayment(order);

    const mercadoPagoCalledAt = createCheckoutOrder.mock.invocationCallOrder[0];
    const paymentCreatedAt = paymentCreate.mock.invocationCallOrder[0];

    expect(mercadoPagoCalledAt).toBeLessThan(paymentCreatedAt);
  });

  it('persiste el Payment con proveedor, ids, estado, monto y moneda correctos', async () => {
    await service.createCheckoutPayment(order);

    expect(paymentCreate).toHaveBeenCalledTimes(1);

    const data = getCreatedPaymentData();

    expect(data.orderId).toBe(order.id);
    expect(data.provider).toBe(PaymentProvider.MERCADO_PAGO);
    expect(data.providerOrderId).toBe('ORDTST01KS5AJ6HTK2HRQ3XJ3C2JCKP9');
    expect(data.providerPaymentId).toBeNull();
    expect(data.status).toBe(PaymentStatus.PENDING);
    expect(data.amount).toBe(order.total);
    expect(data.currency).toBe('ARS');
    expect(data.approvedAt).toBeNull();
  });

  it('persiste como rawResponse el snapshot controlado y no el objeto del SDK', async () => {
    await service.createCheckoutPayment(order);

    expect(getCreatedPaymentData().rawResponse).toBe(checkout.snapshot);
  });

  it('devuelve solo provider, providerOrderId y checkoutUrl', async () => {
    const result = await service.createCheckoutPayment(order);

    expect(result).toEqual({
      provider: PaymentProvider.MERCADO_PAGO,
      providerOrderId: 'ORDTST01KS5AJ6HTK2HRQ3XJ3C2JCKP9',
      checkoutUrl:
        'https://www.mercadopago.com.ar/checkout/v1/redirect?order_id=ORDTST01',
    });
    expect(result).not.toHaveProperty('rawResponse');
  });

  it('si Mercado Pago falla, no crea el Payment y propaga el error', async () => {
    createCheckoutOrder.mockRejectedValue(
      new BadGatewayException('No se pudo iniciar el pago'),
    );

    await expect(service.createCheckoutPayment(order)).rejects.toBeInstanceOf(
      BadGatewayException,
    );

    expect(paymentCreate).not.toHaveBeenCalled();
  });

  it('si falla la persistencia local, propaga el error original', async () => {
    paymentCreate.mockRejectedValue(new Error('db caída'));

    await expect(service.createCheckoutPayment(order)).rejects.toThrow(
      'db caída',
    );
  });

  it('no modifica la Order ni el stock', async () => {
    await service.createCheckoutPayment(order);

    expect(prismaMock.order.update).not.toHaveBeenCalled();
    expect(prismaMock.product.update).not.toHaveBeenCalled();
    expect(prismaMock.product.updateMany).not.toHaveBeenCalled();
  });
});
