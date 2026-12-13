import { BadGatewayException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { MercadoPagoConfig, Order } from 'mercadopago';
import { Prisma } from '../generated/prisma/client';

const REQUEST_TIMEOUT_MS = 5000;
const MAX_ITEM_TITLE_LENGTH = 256;
const SHIPPING_ITEM_TITLE = 'Envío';
const CHECKOUT_UNAVAILABLE_MESSAGE =
  'No se pudo iniciar el pago con Mercado Pago. Intentá nuevamente en unos minutos.';

export interface MercadoPagoOrderInput {
  id: string;
  orderNumber: string;
  customerEmail: string;
  total: Prisma.Decimal;
  shippingCost: Prisma.Decimal;
  items: ReadonlyArray<{
    productName: string;
    unitPrice: Prisma.Decimal;
    quantity: number;
  }>;
}

export interface MercadoPagoCheckoutOrder {
  id: string;
  checkoutUrl: string;
  snapshot: Prisma.InputJsonObject;
}

interface ReturnUrls {
  success: string;
  failure: string;
  pending: string;
}

function readRequiredConfig(configService: ConfigService, key: string): string {
  const value = configService.getOrThrow<string>(key);

  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`La variable de entorno ${key} no está configurada`);
  }

  return value;
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) {
    return 'error desconocido';
  }

  const status =
    'status' in error && typeof error.status === 'number'
      ? ` HTTP ${error.status}`
      : '';

  return `${error.name}${status}: ${error.message}`;
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

@Injectable()
export class MercadoPagoService {
  private readonly logger = new Logger(MercadoPagoService.name);
  private readonly orders: Order;
  private readonly returnUrls: ReturnUrls;

  constructor(configService: ConfigService) {
    const accessToken = readRequiredConfig(
      configService,
      'MERCADO_PAGO_ACCESS_TOKEN',
    );
    const frontendUrl = readRequiredConfig(configService, 'FRONTEND_URL');

    this.returnUrls = {
      success: new URL('/checkout/success', frontendUrl).toString(),
      failure: new URL('/checkout/failure', frontendUrl).toString(),
      pending: new URL('/checkout/pending', frontendUrl).toString(),
    };

    this.orders = new Order(
      new MercadoPagoConfig({
        accessToken,
        options: { timeout: REQUEST_TIMEOUT_MS },
      }),
    );
  }

  async createCheckoutOrder(
    order: MercadoPagoOrderInput,
  ): Promise<MercadoPagoCheckoutOrder> {
    let response: Awaited<ReturnType<Order['create']>>;

    try {
      response = await this.orders.create({
        body: {
          type: 'online',
          processing_mode: 'manual',
          capture_mode: 'automatic_async',
          external_reference: order.orderNumber,
          total_amount: order.total.toFixed(2),
          payer: { email: order.customerEmail },
          items: this.buildItems(order),
          config: {
            online: {
              success_url: this.returnUrls.success,
              failure_url: this.returnUrls.failure,
              pending_url: this.returnUrls.pending,
              auto_return: 'all',
            },
          },
        },
        requestOptions: { idempotencyKey: order.id },
      });
    } catch (error) {
      this.logger.error(
        `Mercado Pago no pudo crear la order para ${order.orderNumber} (${describeError(error)})`,
      );
      throw new BadGatewayException(CHECKOUT_UNAVAILABLE_MESSAGE);
    }

    const { id, checkout_url: checkoutUrl } = response;

    if (
      typeof id !== 'string' ||
      id.length === 0 ||
      typeof checkoutUrl !== 'string' ||
      !isHttpsUrl(checkoutUrl)
    ) {
      this.logger.error(
        `Mercado Pago devolvió una respuesta inválida para ${order.orderNumber}`,
      );
      throw new BadGatewayException(CHECKOUT_UNAVAILABLE_MESSAGE);
    }

    return {
      id,
      checkoutUrl,
      snapshot: {
        id,
        status: response.status ?? null,
        statusDetail: response.status_detail ?? null,
        checkoutUrl,
        externalReference: response.external_reference ?? null,
        currency: response.currency ?? null,
        totalAmount: response.total_amount ?? null,
        createdDate: response.created_date ?? null,
      },
    };
  }

  private buildItems(order: MercadoPagoOrderInput) {
    const items = order.items.map((item) => ({
      title: item.productName.slice(0, MAX_ITEM_TITLE_LENGTH),
      quantity: item.quantity,
      unit_price: item.unitPrice.toFixed(2),
    }));

    if (order.shippingCost.greaterThan(0)) {
      items.push({
        title: SHIPPING_ITEM_TITLE,
        quantity: 1,
        unit_price: order.shippingCost.toFixed(2),
      });
    }

    return items;
  }
}
