jest.mock('../prisma/prisma.service', () => ({
  PrismaService: class PrismaService {},
}));

jest.mock('../payments/payments.service', () => ({
  PaymentsService: class PaymentsService {},
}));

import {
  BadGatewayException,
  BadRequestException,
  InternalServerErrorException,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PaymentsService } from '../payments/payments.service';
import type { CheckoutPaymentData } from '../payments/payments.service';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '../generated/prisma/client';
import {
  OrderStatus,
  PaymentProvider,
  PaymentStatus,
} from '../generated/prisma/enums';
import { ProductPersonalizationService } from '../products/product-personalization.service';
import {
  ProductsService,
  type ProductForCheckout,
} from '../products/products.service';
import type {
  ShippingOption,
  ShippingQuoteInput,
} from '../shipping/shipping-provider.interface';
import { ShippingService } from '../shipping/shipping.service';
import { CheckoutDto } from './dto/checkout.dto';
import { OrdersService } from './orders.service';

interface CreatedOrderItemData {
  productId: string;
  productName: string;
  productSku: string;
  unitPrice: Prisma.Decimal;
  quantity: number;
  lineTotal: Prisma.Decimal;
  personalization: unknown;
}

interface CreatedOrderData {
  orderNumber: string;
  status: string;
  paymentStatus: string;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  shippingStreet: string;
  shippingNumber: string;
  shippingFloor: string | null | undefined;
  shippingApartment: string | null | undefined;
  shippingCity: string;
  shippingProvince: string;
  shippingPostalCode: string;
  shippingCountry: string;
  shippingProvider: string;
  shippingService: string;
  subtotal: Prisma.Decimal;
  shippingCost: Prisma.Decimal;
  total: Prisma.Decimal;
  currency: string;
  items: { create: CreatedOrderItemData[] };
}

describe('OrdersService', () => {
  let service: OrdersService;

  const PRODUCT_A = '5e86620b-c445-461d-8c14-289e6f506bb2';
  const PRODUCT_B = '7c1f3a52-9d3e-4b6a-8e2f-0a1b2c3d4e5f';

  const storedConfig = {
    enabled: true,
    fields: [
      {
        key: 'petName',
        label: 'Nombre de la mascota',
        type: 'text',
        required: true,
      },
    ],
  };

  const createdOrder = { id: 'order-1', orderNumber: 'ORD-TEST' };

  const checkoutPayment: CheckoutPaymentData = {
    provider: PaymentProvider.MERCADO_PAGO,
    providerOrderId: 'ORDTST01KS5AJ6HTK2HRQ3XJ3C2JCKP9',
    checkoutUrl:
      'https://www.mercadopago.com.ar/checkout/v1/redirect?order_id=ORDTST01',
  };

  const txOrderCreate = jest.fn<
    Promise<unknown>,
    [{ data: CreatedOrderData }]
  >();

  const txMock = {
    order: { create: txOrderCreate, update: jest.fn(), delete: jest.fn() },
    product: { update: jest.fn(), updateMany: jest.fn() },
    payment: { create: jest.fn() },
  };

  type TransactionCallback = (tx: typeof txMock) => Promise<unknown>;

  const transactionMock = jest.fn<Promise<unknown>, [TransactionCallback]>();

  const prismaMock = {
    $transaction: transactionMock,
    order: { create: jest.fn(), update: jest.fn(), delete: jest.fn() },
    product: { update: jest.fn(), updateMany: jest.fn() },
    payment: { create: jest.fn() },
  };

  const findForCheckoutMock = jest.fn<
    Promise<ProductForCheckout[]>,
    [string[]]
  >();
  const validateStoredPayloadMock = jest.fn<
    Record<string, string> | undefined,
    [unknown, unknown]
  >();
  const quoteMock = jest.fn<Promise<ShippingOption[]>, [ShippingQuoteInput]>();
  const createCheckoutPaymentMock = jest.fn<
    Promise<CheckoutPaymentData>,
    [unknown]
  >();

  const productsServiceMock = { findForCheckout: findForCheckoutMock };
  const personalizationMock = {
    validateStoredPayload: validateStoredPayloadMock,
  };
  const shippingMock = { quote: quoteMock };
  const paymentsMock = { createCheckoutPayment: createCheckoutPaymentMock };

  let insideTransaction = false;
  let paymentCalledInsideTransaction: boolean | undefined;

  const shippingOptions: ShippingOption[] = [
    {
      provider: 'mock',
      service: 'standard',
      label: 'Envío estándar',
      cost: '1000.00',
      currency: 'ARS',
      estimatedDeliveryDays: 5,
    },
    {
      provider: 'mock',
      service: 'express',
      label: 'Envío express',
      cost: '2000.00',
      currency: 'ARS',
      estimatedDeliveryDays: 2,
    },
  ];

  const invalidShippingSelections: Array<[string, Partial<CheckoutDto>]> = [
    ['service inexistente', { shippingService: 'inexistente' }],
    ['provider inexistente', { shippingProvider: 'otro-proveedor' }],
  ];

  function buildProduct(
    overrides: Partial<ProductForCheckout> = {},
  ): ProductForCheckout {
    return {
      id: PRODUCT_A,
      name: 'Chapita redonda',
      sku: 'CHR-001',
      price: new Prisma.Decimal('1999.99'),
      stock: 10,
      active: true,
      personalizationConfig: null,
      ...overrides,
    };
  }

  function buildDto(overrides: Partial<CheckoutDto> = {}): CheckoutDto {
    return {
      customerName: 'Andres',
      customerEmail: 'andres@example.com',
      customerPhone: '2804123456',
      shippingStreet: 'Av. Ejemplo',
      shippingNumber: '123',
      shippingFloor: null,
      shippingApartment: null,
      shippingCity: 'Rawson',
      shippingProvince: 'Chubut',
      shippingPostalCode: '9103',
      shippingProvider: 'mock',
      shippingService: 'standard',
      items: [{ productId: PRODUCT_A, quantity: 1 }],
      ...overrides,
    };
  }

  function getCreatedOrderData(): CreatedOrderData {
    const [args] = txOrderCreate.mock.calls[0];

    return args.data;
  }

  beforeEach(async () => {
    jest.resetAllMocks();

    insideTransaction = false;
    paymentCalledInsideTransaction = undefined;

    findForCheckoutMock.mockResolvedValue([buildProduct()]);
    validateStoredPayloadMock.mockReturnValue(undefined);
    quoteMock.mockResolvedValue(shippingOptions);
    txOrderCreate.mockResolvedValue(createdOrder);
    transactionMock.mockImplementation(async (callback) => {
      insideTransaction = true;
      try {
        return await callback(txMock);
      } finally {
        insideTransaction = false;
      }
    });
    createCheckoutPaymentMock.mockImplementation(() => {
      paymentCalledInsideTransaction = insideTransaction;
      return Promise.resolve(checkoutPayment);
    });

    const moduleRef = await Test.createTestingModule({
      providers: [
        OrdersService,
        { provide: PrismaService, useValue: prismaMock },
        { provide: ProductsService, useValue: productsServiceMock },
        {
          provide: ProductPersonalizationService,
          useValue: personalizationMock,
        },
        { provide: ShippingService, useValue: shippingMock },
        { provide: PaymentsService, useValue: paymentsMock },
      ],
    }).compile();

    service = moduleRef.get(OrdersService);
  });

  describe('carga y disponibilidad de productos', () => {
    it('carga los productos usando ProductsService', async () => {
      await service.checkout(buildDto());

      expect(findForCheckoutMock).toHaveBeenCalledWith([PRODUCT_A]);
    });

    it('no crea la orden si falta algún producto', async () => {
      findForCheckoutMock.mockResolvedValue([buildProduct()]);

      await expect(
        service.checkout(
          buildDto({
            items: [
              { productId: PRODUCT_A, quantity: 1 },
              { productId: PRODUCT_B, quantity: 1 },
            ],
          }),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(transactionMock).not.toHaveBeenCalled();
      expect(quoteMock).not.toHaveBeenCalled();
    });

    it('no crea la orden si un producto está inactivo', async () => {
      findForCheckoutMock.mockResolvedValue([buildProduct({ active: false })]);

      await expect(service.checkout(buildDto())).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(transactionMock).not.toHaveBeenCalled();
    });
  });

  describe('stock', () => {
    it('no crea la orden si el stock es insuficiente', async () => {
      findForCheckoutMock.mockResolvedValue([buildProduct({ stock: 1 })]);

      await expect(
        service.checkout(
          buildDto({ items: [{ productId: PRODUCT_A, quantity: 2 }] }),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(transactionMock).not.toHaveBeenCalled();
    });

    it('suma las quantities del mismo productId antes de validar el stock (stock 5, 3 + 3)', async () => {
      findForCheckoutMock.mockResolvedValue([buildProduct({ stock: 5 })]);

      await expect(
        service.checkout(
          buildDto({
            items: [
              {
                productId: PRODUCT_A,
                quantity: 3,
                personalization: { petName: 'Milo' },
              },
              {
                productId: PRODUCT_A,
                quantity: 3,
                personalization: { petName: 'Luna' },
              },
            ],
          }),
        ),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(transactionMock).not.toHaveBeenCalled();
    });

    it('permite productId repetido cuando el stock total alcanza', async () => {
      findForCheckoutMock.mockResolvedValue([buildProduct({ stock: 6 })]);

      await expect(
        service.checkout(
          buildDto({
            items: [
              { productId: PRODUCT_A, quantity: 3 },
              { productId: PRODUCT_A, quantity: 3 },
            ],
          }),
        ),
      ).resolves.toBeDefined();

      expect(transactionMock).toHaveBeenCalledTimes(1);
    });

    it('conserva los items repetidos como OrderItems separados', async () => {
      findForCheckoutMock.mockResolvedValue([buildProduct({ stock: 6 })]);
      validateStoredPayloadMock
        .mockReturnValueOnce({ petName: 'Milo' })
        .mockReturnValueOnce({ petName: 'Luna' });

      await service.checkout(
        buildDto({
          items: [
            {
              productId: PRODUCT_A,
              quantity: 3,
              personalization: { petName: 'Milo' },
            },
            {
              productId: PRODUCT_A,
              quantity: 3,
              personalization: { petName: 'Luna' },
            },
          ],
        }),
      );

      const { items } = getCreatedOrderData();

      expect(items.create).toHaveLength(2);
      expect(items.create.map((item) => item.quantity)).toEqual([3, 3]);
      expect(items.create.map((item) => item.personalization)).toEqual([
        { petName: 'Milo' },
        { petName: 'Luna' },
      ]);
    });
  });

  describe('personalización', () => {
    it('valida la personalización de cada línea individualmente', async () => {
      const product = buildProduct({
        stock: 10,
        personalizationConfig: storedConfig,
      });
      findForCheckoutMock.mockResolvedValue([product]);

      await service.checkout(
        buildDto({
          items: [
            {
              productId: PRODUCT_A,
              quantity: 1,
              personalization: { petName: 'Milo' },
            },
            {
              productId: PRODUCT_A,
              quantity: 1,
              personalization: { petName: 'Luna' },
            },
          ],
        }),
      );

      expect(validateStoredPayloadMock).toHaveBeenCalledTimes(2);
      expect(validateStoredPayloadMock).toHaveBeenNthCalledWith(
        1,
        storedConfig,
        {
          petName: 'Milo',
        },
      );
      expect(validateStoredPayloadMock).toHaveBeenNthCalledWith(
        2,
        storedConfig,
        {
          petName: 'Luna',
        },
      );
    });

    it('persiste el resultado validado y no el objeto original enviado', async () => {
      const original = { petName: 'Milo', extra: 'no-validado' };
      const validated = { petName: 'Milo' };
      validateStoredPayloadMock.mockReturnValue(validated);

      await service.checkout(
        buildDto({
          items: [
            { productId: PRODUCT_A, quantity: 1, personalization: original },
          ],
        }),
      );

      const [item] = getCreatedOrderData().items.create;

      expect(item.personalization).toBe(validated);
      expect(item.personalization).not.toBe(original);
    });

    it('no crea la orden si la personalización es inválida', async () => {
      validateStoredPayloadMock.mockImplementation(() => {
        throw new BadRequestException('El campo "petName" es requerido');
      });

      await expect(service.checkout(buildDto())).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(transactionMock).not.toHaveBeenCalled();
      expect(quoteMock).not.toHaveBeenCalled();
    });

    it('usa Prisma.DbNull cuando no hay personalización', async () => {
      validateStoredPayloadMock.mockReturnValue(undefined);

      await service.checkout(buildDto());

      const [item] = getCreatedOrderData().items.create;

      expect(item.personalization).toBe(Prisma.DbNull);
    });

    it('usa Prisma.DbNull cuando el resultado validado no contiene ningún campo', async () => {
      validateStoredPayloadMock.mockReturnValue({});

      await service.checkout(buildDto());

      const [item] = getCreatedOrderData().items.create;

      expect(item.personalization).toBe(Prisma.DbNull);
    });
  });

  describe('precios y totales', () => {
    it('obtiene el precio unitario desde Product.price', async () => {
      await service.checkout(buildDto());

      const [item] = getCreatedOrderData().items.create;

      expect(item.unitPrice.equals(new Prisma.Decimal('1999.99'))).toBe(true);
    });

    it('calcula lineTotal con Decimal sin errores de punto flotante', async () => {
      findForCheckoutMock.mockResolvedValue([
        buildProduct({ price: new Prisma.Decimal('0.10') }),
      ]);

      await service.checkout(
        buildDto({ items: [{ productId: PRODUCT_A, quantity: 3 }] }),
      );

      const [item] = getCreatedOrderData().items.create;

      expect(item.lineTotal).toBeInstanceOf(Prisma.Decimal);
      expect(item.lineTotal.equals(new Prisma.Decimal('0.3'))).toBe(true);
    });

    it('calcula el subtotal como suma de todos los lineTotal', async () => {
      findForCheckoutMock.mockResolvedValue([
        buildProduct({ id: PRODUCT_A, price: new Prisma.Decimal('1999.99') }),
        buildProduct({
          id: PRODUCT_B,
          sku: 'CHR-002',
          price: new Prisma.Decimal('500.50'),
        }),
      ]);

      await service.checkout(
        buildDto({
          items: [
            { productId: PRODUCT_A, quantity: 2 },
            { productId: PRODUCT_B, quantity: 1 },
          ],
        }),
      );

      expect(
        getCreatedOrderData().subtotal.equals(new Prisma.Decimal('4500.48')),
      ).toBe(true);
    });

    it('calcula total = subtotal + shippingCost', async () => {
      await service.checkout(buildDto());

      const data = getCreatedOrderData();

      expect(data.subtotal.equals(new Prisma.Decimal('1999.99'))).toBe(true);
      expect(data.shippingCost.equals(new Prisma.Decimal('1000'))).toBe(true);
      expect(data.total.equals(new Prisma.Decimal('2999.99'))).toBe(true);
    });
  });

  describe('shipping', () => {
    it('llama a ShippingService.quote solo con postalCode e items (productId y quantity)', async () => {
      await service.checkout(
        buildDto({
          items: [
            {
              productId: PRODUCT_A,
              quantity: 2,
              personalization: { petName: 'Milo' },
            },
          ],
        }),
      );

      expect(quoteMock).toHaveBeenCalledWith({
        postalCode: '9103',
        items: [{ productId: PRODUCT_A, quantity: 2 }],
      });
    });

    it('vuelve a cotizar aunque el frontend haya elegido provider y service', async () => {
      await service.checkout(buildDto({ shippingService: 'express' }));

      expect(quoteMock).toHaveBeenCalledTimes(1);
      expect(getCreatedOrderData().shippingService).toBe('express');
    });

    it.each(invalidShippingSelections)(
      'falla si la opción elegida no aparece en la nueva cotización (%s)',
      async (_label, overrides) => {
        await expect(
          service.checkout(buildDto(overrides)),
        ).rejects.toBeInstanceOf(BadRequestException);

        expect(transactionMock).not.toHaveBeenCalled();
      },
    );

    it('usa el costo de la opción real retornada por ShippingService', async () => {
      quoteMock.mockResolvedValue([{ ...shippingOptions[0], cost: '1234.50' }]);

      await service.checkout(buildDto());

      const data = getCreatedOrderData();

      expect(data.shippingCost.equals(new Prisma.Decimal('1234.5'))).toBe(true);
      expect(data.shippingProvider).toBe('mock');
      expect(data.shippingService).toBe('standard');
    });
  });

  describe('persistencia', () => {
    it('ejecuta la creación dentro de prisma.$transaction usando el cliente transaccional', async () => {
      const result = await service.checkout(buildDto());

      expect(transactionMock).toHaveBeenCalledTimes(1);
      expect(txOrderCreate).toHaveBeenCalledTimes(1);
      expect(prismaMock.order.create).not.toHaveBeenCalled();
      expect(result.order).toEqual(createdOrder);
    });

    it('crea la Order con estados iniciales, moneda, país y datos del comprador', async () => {
      await service.checkout(buildDto());

      const data = getCreatedOrderData();

      expect(data.status).toBe(OrderStatus.PENDING_PAYMENT);
      expect(data.paymentStatus).toBe(PaymentStatus.PENDING);
      expect(data.currency).toBe('ARS');
      expect(data.shippingCountry).toBe('AR');
      expect(data.orderNumber).toMatch(/^ORD-\d+-[0-9A-F]{8}$/);
      expect(data.customerName).toBe('Andres');
      expect(data.customerEmail).toBe('andres@example.com');
      expect(data.shippingPostalCode).toBe('9103');
      expect(data.shippingFloor).toBeNull();
    });

    it('crea los snapshots correctos de producto en cada OrderItem', async () => {
      await service.checkout(buildDto());

      const [item] = getCreatedOrderData().items.create;

      expect(item.productId).toBe(PRODUCT_A);
      expect(item.productName).toBe('Chapita redonda');
      expect(item.productSku).toBe('CHR-001');
      expect(item.unitPrice.equals(new Prisma.Decimal('1999.99'))).toBe(true);
      expect(item.quantity).toBe(1);
    });

    it('no actualiza el stock de ningún producto', async () => {
      await service.checkout(buildDto());

      expect(prismaMock.product.update).not.toHaveBeenCalled();
      expect(prismaMock.product.updateMany).not.toHaveBeenCalled();
      expect(txMock.product.update).not.toHaveBeenCalled();
      expect(txMock.product.updateMany).not.toHaveBeenCalled();
    });

    it('no crea ningún Payment desde OrdersService (lo hace PaymentsService)', async () => {
      await service.checkout(buildDto());

      expect(prismaMock.payment.create).not.toHaveBeenCalled();
      expect(txMock.payment.create).not.toHaveBeenCalled();
    });
  });

  describe('pago con Mercado Pago', () => {
    it('llama a PaymentsService después de crear la Order local, recibiendo la Order persistida', async () => {
      await service.checkout(buildDto());

      expect(createCheckoutPaymentMock).toHaveBeenCalledTimes(1);
      expect(createCheckoutPaymentMock).toHaveBeenCalledWith(createdOrder);

      const orderCreatedAt = txOrderCreate.mock.invocationCallOrder[0];
      const paymentStartedAt =
        createCheckoutPaymentMock.mock.invocationCallOrder[0];

      expect(orderCreatedAt).toBeLessThan(paymentStartedAt);
    });

    it('no llama a PaymentsService desde dentro de la transacción de base de datos', async () => {
      await service.checkout(buildDto());

      expect(paymentCalledInsideTransaction).toBe(false);
    });

    it('devuelve la orden local junto con los datos de checkout del pago', async () => {
      const result = await service.checkout(buildDto());

      expect(result).toEqual({ order: createdOrder, payment: checkoutPayment });
    });

    it('no llama a PaymentsService si las validaciones previas fallan', async () => {
      findForCheckoutMock.mockResolvedValue([buildProduct({ stock: 0 })]);

      await expect(service.checkout(buildDto())).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(createCheckoutPaymentMock).not.toHaveBeenCalled();
    });

    it('si PaymentsService falla, propaga el error y la Order local no se modifica ni se toca el stock', async () => {
      createCheckoutPaymentMock.mockRejectedValue(
        new BadGatewayException('No se pudo iniciar el pago'),
      );

      await expect(service.checkout(buildDto())).rejects.toBeInstanceOf(
        BadGatewayException,
      );

      expect(txOrderCreate).toHaveBeenCalledTimes(1);
      expect(txMock.order.update).not.toHaveBeenCalled();
      expect(txMock.order.delete).not.toHaveBeenCalled();
      expect(prismaMock.order.update).not.toHaveBeenCalled();
      expect(prismaMock.order.delete).not.toHaveBeenCalled();
      expect(prismaMock.product.update).not.toHaveBeenCalled();
      expect(prismaMock.product.updateMany).not.toHaveBeenCalled();
    });
  });

  describe('propagación de errores inesperados', () => {
    it('propaga los errores de ProductsService', async () => {
      findForCheckoutMock.mockRejectedValue(new Error('db caída'));

      await expect(service.checkout(buildDto())).rejects.toThrow('db caída');
    });

    it('propaga los errores de ShippingService sin convertirlos en BadRequest', async () => {
      quoteMock.mockRejectedValue(new Error('shipping caído'));

      const promise = service.checkout(buildDto());

      await expect(promise).rejects.toThrow('shipping caído');
      await expect(promise).rejects.not.toBeInstanceOf(BadRequestException);
      expect(transactionMock).not.toHaveBeenCalled();
    });

    it('propaga los errores de la transacción de Prisma', async () => {
      transactionMock.mockRejectedValue(new Error('tx fallida'));

      await expect(service.checkout(buildDto())).rejects.toThrow('tx fallida');
      expect(createCheckoutPaymentMock).not.toHaveBeenCalled();
    });

    it('propaga InternalServerErrorException por configuración persistida corrupta', async () => {
      validateStoredPayloadMock.mockImplementation(() => {
        throw new InternalServerErrorException(
          'La configuración de personalización del producto es inválida',
        );
      });

      await expect(service.checkout(buildDto())).rejects.toBeInstanceOf(
        InternalServerErrorException,
      );

      expect(transactionMock).not.toHaveBeenCalled();
    });
  });
});
