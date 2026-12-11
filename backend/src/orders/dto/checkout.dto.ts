import { applyDecorators } from '@nestjs/common';
import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsEmail,
  IsInt,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Min,
  ValidateNested,
} from 'class-validator';

function IsNotBlank() {
  return applyDecorators(
    IsString(),
    IsNotEmpty(),
    Matches(/\S/, {
      message: ({ property }) =>
        `${property} no puede estar compuesto solo por espacios`,
    }),
  );
}

export class CheckoutItemDto {
  @IsUUID()
  productId: string;

  @IsInt()
  @Min(1)
  quantity: number;

  @IsOptional()
  @IsObject()
  personalization?: Record<string, unknown> | null;
}

export class CheckoutDto {
  @IsNotBlank()
  customerName: string;

  @IsEmail()
  customerEmail: string;

  @IsNotBlank()
  customerPhone: string;

  @IsNotBlank()
  shippingStreet: string;

  @IsNotBlank()
  shippingNumber: string;

  @IsOptional()
  @IsNotBlank()
  shippingFloor?: string | null;

  @IsOptional()
  @IsNotBlank()
  shippingApartment?: string | null;

  @IsNotBlank()
  shippingCity: string;

  @IsNotBlank()
  shippingProvince: string;

  @IsNotBlank()
  shippingPostalCode: string;

  @IsNotBlank()
  shippingProvider: string;

  @IsNotBlank()
  shippingService: string;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => CheckoutItemDto)
  items: CheckoutItemDto[];
}
