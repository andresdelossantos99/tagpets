import { BadRequestException, Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { PaymentsService } from '../payments/payments.service';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '../generated/prisma/client';
import { OrderStatus, PaymentStatus } from '../generated/prisma/enums';
import { ProductPersonalizationService } from '../products/product-personalization.service';
import {
  ProductsService,
  type ProductForCheckout,
} from '../products/products.service';
import { ShippingService } from '../shipping/shipping.service';
import { CheckoutDto, CheckoutItemDto } from './dto/checkout.dto';

const PRODUCTS_UNAVAILABLE_MESSAGE = 'Uno o más productos no están disponibles';
const SHIPPING_OPTION_UNAVAILABLE_MESSAGE =
  'La opción de envío seleccionada no está disponible';

const ORDER_RESPONSE_SELECT = {
  id: true,
  orderNumber: true,
  status: true,
  paymentStatus: true,
  customerName: true,
  customerEmail: true,
  customerPhone: true,
  shippingStreet: true,
  shippingNumber: true,
  shippingFloor: true,
  shippingApartment: true,
  shippingCity: true,
  shippingProvince: true,
  shippingPostalCode: true,
  shippingCountry: true,
  shippingProvider: true,
  shippingService: true,
  subtotal: true,
  shippingCost: true,
  total: true,
  currency: true,
  createdAt: true,
  items: {
    select: {
      id: true,
      productId: true,
      productName: true,
      productSku: true,
      unitPrice: true,
      quantity: true,
      lineTotal: true,
      personalization: true,
      createdAt: true,
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  },
} satisfies Prisma.OrderSelect;

interface CheckoutLine {
  item: CheckoutItemDto;
  product: ProductForCheckout;
}

@Injectable()
export class OrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly productsService: ProductsService,
    private readonly personalization: ProductPersonalizationService,
    private readonly shippingService: ShippingService,
    private readonly paymentsService: PaymentsService,
  ) {}

  async checkout(dto: CheckoutDto) {
    const products = await this.productsService.findForCheckout(
      dto.items.map((item) => item.productId),
    );

    const lines = this.resolveLines(dto.items, products);
    this.assertSufficientStock(lines);

    const orderItems = lines.map(({ item, product }) =>
      this.buildOrderItem(item, product),
    );

    const subtotal = orderItems.reduce(
      (sum, orderItem) => sum.plus(orderItem.lineTotal),
      new Prisma.Decimal(0),
    );

    const shippingOption = await this.resolveShippingOption(dto);
    const shippingCost = new Prisma.Decimal(shippingOption.cost);
    const total = subtotal.plus(shippingCost);

    const order = await this.prisma.$transaction((tx) =>
      tx.order.create({
        data: {
          orderNumber: this.generateOrderNumber(),
          status: OrderStatus.PENDING_PAYMENT,
          paymentStatus: PaymentStatus.PENDING,
          customerName: dto.customerName,
          customerEmail: dto.customerEmail,
          customerPhone: dto.customerPhone,
          shippingStreet: dto.shippingStreet,
          shippingNumber: dto.shippingNumber,
          shippingFloor: dto.shippingFloor,
          shippingApartment: dto.shippingApartment,
          shippingCity: dto.shippingCity,
          shippingProvince: dto.shippingProvince,
          shippingPostalCode: dto.shippingPostalCode,
          shippingCountry: 'AR',
          shippingProvider: shippingOption.provider,
          shippingService: shippingOption.service,
          subtotal,
          shippingCost,
          total,
          currency: 'ARS',
          items: { create: orderItems },
        },
        select: ORDER_RESPONSE_SELECT,
      }),
    );

    const payment = await this.paymentsService.createCheckoutPayment(order);

    return { order, payment };
  }

  private resolveLines(
    items: CheckoutItemDto[],
    products: ProductForCheckout[],
  ): CheckoutLine[] {
    const productsById = new Map(
      products.map((product) => [product.id, product]),
    );

    return items.map((item) => {
      const product = productsById.get(item.productId);

      if (!product || !product.active) {
        throw new BadRequestException(PRODUCTS_UNAVAILABLE_MESSAGE);
      }

      return { item, product };
    });
  }

  private assertSufficientStock(lines: CheckoutLine[]): void {
    const requestedByProduct = new Map<
      string,
      { product: ProductForCheckout; quantity: number }
    >();

    for (const { item, product } of lines) {
      const entry = requestedByProduct.get(product.id);

      if (entry) {
        entry.quantity += item.quantity;
      } else {
        requestedByProduct.set(product.id, {
          product,
          quantity: item.quantity,
        });
      }
    }

    for (const { product, quantity } of requestedByProduct.values()) {
      if (product.stock < quantity) {
        throw new BadRequestException(
          `Stock insuficiente para el producto "${product.name}"`,
        );
      }
    }
  }

  private buildOrderItem(item: CheckoutItemDto, product: ProductForCheckout) {
    const personalization = this.personalization.validateStoredPayload(
      product.personalizationConfig,
      item.personalization,
    );

    return {
      productId: product.id,
      productName: product.name,
      productSku: product.sku,
      unitPrice: product.price,
      quantity: item.quantity,
      lineTotal: product.price.times(item.quantity),
      personalization:
        personalization !== undefined && Object.keys(personalization).length > 0
          ? personalization
          : Prisma.DbNull,
    };
  }

  private async resolveShippingOption(dto: CheckoutDto) {
    const options = await this.shippingService.quote({
      postalCode: dto.shippingPostalCode,
      items: dto.items.map(({ productId, quantity }) => ({
        productId,
        quantity,
      })),
    });

    const selected = options.find(
      (option) =>
        option.provider === dto.shippingProvider &&
        option.service === dto.shippingService,
    );

    if (!selected) {
      throw new BadRequestException(SHIPPING_OPTION_UNAVAILABLE_MESSAGE);
    }

    return selected;
  }

  private generateOrderNumber(): string {
    const suffix = randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase();

    return `ORD-${Date.now()}-${suffix}`;
  }
}
