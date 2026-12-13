jest.mock('@nestjs/config', () => ({
  ConfigService: class ConfigService {},
}));

jest.mock('mercadopago', () => ({
  MercadoPagoConfig: function MercadoPagoConfig(config: unknown) {
    mockMercadoPagoConfig(config);
  },
  Order: function Order() {
    return { create: (args: CreateOrderArgs) => mockOrderCreate(args) };
  },
}));

import { BadGatewayException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { Order } from 'mercadopago';
import { Prisma } from '../generated/prisma/client';
import {
  type MercadoPagoOrderInput,
  MercadoPagoService,
} from './mercado-pago.service';

type CreateOrderArgs = Parameters<Order['create']>[0];

const mockMercadoPagoConfig = jest.fn<void, [unknown]>();
const mockOrderCreate = jest.fn<Promise<unknown>, [CreateOrderArgs]>();

function silenceLoggerError() {
  return jest
    .spyOn(Logger.prototype, 'error')
    .mockImplementation(() => undefined);
}

describe('MercadoPagoService', () => {
  const TEST_TOKEN = 'fake-access-token-for-unit-tests';
  const FRONTEND_URL = 'https://tienda.example.com';
  const CHECKOUT_URL =
    'https://www.mercadopago.com.ar/checkout/v1/redirect?order_id=ORDTST01KS5AJ6HTK2HRQ3XJ3C2JCKP9';

  const order: MercadoPagoOrderInput = {
    id: '9b2f1c7e-3a64-4d58-9e0b-5c1d2e3f4a5b',
    orderNumber: 'ORD-1760000000000-A1B2C3D4',
    customerEmail: 'comprador@testuser.com',
    total: new Prisma.Decimal('5500.48'),
    shippingCost: new Prisma.Decimal('1000'),
    items: [
      {
        productName: 'Chapita redonda',
        unitPrice: new Prisma.Decimal('1999.99'),
        quantity: 2,
      },
      {
        productName: 'Chapita lisa',
        unitPrice: new Prisma.Decimal('500.5'),
        quantity: 1,
      },
    ],
  };

  const validResponse = {
    id: 'ORDTST01KS5AJ6HTK2HRQ3XJ3C2JCKP9',
    status: 'created',
    status_detail: 'created',
    checkout_url: CHECKOUT_URL,
    external_reference: order.orderNumber,
    currency: 'ARS',
    total_amount: '5500.48',
    created_date: '2026-12-11T15:00:00.000Z',
  };

  let errorLogSpy: ReturnType<typeof silenceLoggerError>;

  async function createService(values: Record<string, string | undefined>) {
    const configMock = { getOrThrow: jest.fn((key: string) => values[key]) };

    const moduleRef = await Test.createTestingModule({
      providers: [
        MercadoPagoService,
        { provide: ConfigService, useValue: configMock },
      ],
    }).compile();

    return moduleRef.get(MercadoPagoService);
  }

  function createServiceWithDefaults() {
    return createService({
      MERCADO_PAGO_ACCESS_TOKEN: TEST_TOKEN,
      FRONTEND_URL,
    });
  }

  function getCreateArgs(): CreateOrderArgs {
    const [args] = mockOrderCreate.mock.calls[0];

    return args;
  }

  beforeEach(() => {
    jest.resetAllMocks();
    mockOrderCreate.mockResolvedValue(validResponse);
    errorLogSpy = silenceLoggerError();
  });

  afterEach(() => {
    errorLogSpy.mockRestore();
  });

  describe('configuración', () => {
    it('usa el access token de ConfigService y un timeout explícito', async () => {
      await createServiceWithDefaults();

      expect(mockMercadoPagoConfig).toHaveBeenCalledWith({
        accessToken: TEST_TOKEN,
        options: { timeout: 5000 },
      });
    });

    it('falla al iniciar si el access token está en blanco, sin exponer valores', async () => {
      await expect(
        createService({ MERCADO_PAGO_ACCESS_TOKEN: '   ', FRONTEND_URL }),
      ).rejects.toThrow('MERCADO_PAGO_ACCESS_TOKEN');
    });

    it('falla al iniciar si FRONTEND_URL no está configurada', async () => {
      await expect(
        createService({ MERCADO_PAGO_ACCESS_TOKEN: TEST_TOKEN }),
      ).rejects.toThrow('FRONTEND_URL');
    });
  });

  describe('createCheckoutOrder', () => {
    it('crea una order online, manual y automatic_async con la referencia y el payer correctos', async () => {
      const service = await createServiceWithDefaults();

      await service.createCheckoutOrder(order);

      const { body } = getCreateArgs();

      expect(body.type).toBe('online');
      expect(body.processing_mode).toBe('manual');
      expect(body.capture_mode).toBe('automatic_async');
      expect(body.external_reference).toBe('ORD-1760000000000-A1B2C3D4');
      expect(body.payer).toEqual({ email: 'comprador@testuser.com' });
    });

    it('envía total_amount como string con dos decimales tomado de la orden', async () => {
      const service = await createServiceWithDefaults();

      await service.createCheckoutOrder(order);

      expect(getCreateArgs().body.total_amount).toBe('5500.48');
    });

    it('arma los items desde los snapshots y agrega el envío como una línea adicional', async () => {
      const service = await createServiceWithDefaults();

      await service.createCheckoutOrder(order);

      expect(getCreateArgs().body.items).toEqual([
        { title: 'Chapita redonda', quantity: 2, unit_price: '1999.99' },
        { title: 'Chapita lisa', quantity: 1, unit_price: '500.50' },
        { title: 'Envío', quantity: 1, unit_price: '1000.00' },
      ]);
    });

    it('no agrega la línea de envío cuando shippingCost es 0', async () => {
      const service = await createServiceWithDefaults();

      await service.createCheckoutOrder({
        ...order,
        shippingCost: new Prisma.Decimal(0),
        total: new Prisma.Decimal('4500.48'),
      });

      const { body } = getCreateArgs();

      expect(body.items).toHaveLength(2);
      expect(body.total_amount).toBe('4500.48');
    });

    it('recorta títulos que superan el máximo permitido por la API', async () => {
      const service = await createServiceWithDefaults();

      await service.createCheckoutOrder({
        ...order,
        items: [
          {
            productName: 'x'.repeat(300),
            unitPrice: new Prisma.Decimal('1'),
            quantity: 1,
          },
        ],
      });

      expect(getCreateArgs().body.items?.[0]?.title).toHaveLength(256);
    });

    it('configura las return URLs desde FRONTEND_URL y auto_return=all', async () => {
      const service = await createServiceWithDefaults();

      await service.createCheckoutOrder(order);

      expect(getCreateArgs().body.config?.online).toEqual({
        success_url: 'https://tienda.example.com/checkout/success',
        failure_url: 'https://tienda.example.com/checkout/failure',
        pending_url: 'https://tienda.example.com/checkout/pending',
        auto_return: 'all',
      });
    });

    it('usa el Order.id local como idempotencyKey', async () => {
      const service = await createServiceWithDefaults();

      await service.createCheckoutOrder(order);

      expect(getCreateArgs().requestOptions).toEqual({
        idempotencyKey: '9b2f1c7e-3a64-4d58-9e0b-5c1d2e3f4a5b',
      });
    });

    it('devuelve id, checkoutUrl y un snapshot plano y controlado', async () => {
      const service = await createServiceWithDefaults();

      const result = await service.createCheckoutOrder(order);

      expect(result).toEqual({
        id: 'ORDTST01KS5AJ6HTK2HRQ3XJ3C2JCKP9',
        checkoutUrl: CHECKOUT_URL,
        snapshot: {
          id: 'ORDTST01KS5AJ6HTK2HRQ3XJ3C2JCKP9',
          status: 'created',
          statusDetail: 'created',
          checkoutUrl: CHECKOUT_URL,
          externalReference: 'ORD-1760000000000-A1B2C3D4',
          currency: 'ARS',
          totalAmount: '5500.48',
          createdDate: '2026-12-11T15:00:00.000Z',
        },
      });
    });
  });

  describe('respuestas inválidas y errores', () => {
    it('lanza BadGatewayException si la respuesta no trae id', async () => {
      const service = await createServiceWithDefaults();
      mockOrderCreate.mockResolvedValue({ ...validResponse, id: undefined });

      await expect(service.createCheckoutOrder(order)).rejects.toBeInstanceOf(
        BadGatewayException,
      );
    });

    it('lanza BadGatewayException si la respuesta no trae checkout_url', async () => {
      const service = await createServiceWithDefaults();
      mockOrderCreate.mockResolvedValue({
        ...validResponse,
        checkout_url: undefined,
      });

      await expect(service.createCheckoutOrder(order)).rejects.toBeInstanceOf(
        BadGatewayException,
      );
    });

    it('lanza BadGatewayException si checkout_url no es https', async () => {
      const service = await createServiceWithDefaults();
      mockOrderCreate.mockResolvedValue({
        ...validResponse,
        checkout_url: 'http://www.mercadopago.com.ar/checkout',
      });

      await expect(service.createCheckoutOrder(order)).rejects.toBeInstanceOf(
        BadGatewayException,
      );
    });

    it('traduce cualquier error del SDK a BadGatewayException genérico sin exponer el token', async () => {
      const service = await createServiceWithDefaults();
      mockOrderCreate.mockRejectedValue(new Error('invalid_credentials'));

      const error = await service
        .createCheckoutOrder(order)
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(BadGatewayException);

      if (!(error instanceof BadGatewayException)) {
        throw new Error('Se esperaba BadGatewayException');
      }

      expect(JSON.stringify(error.getResponse())).not.toContain(TEST_TOKEN);
      expect(errorLogSpy).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(errorLogSpy.mock.calls)).not.toContain(TEST_TOKEN);
    });
  });
});
