import {
  IsArray,
  IsBoolean,
  IsDateString,
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { FraudListEntityType } from '../../entities/fraud-list-entry.entity';

export class ScoreTransactionDto {
  @ApiProperty({ description: 'Unique transaction identifier (UUID)' })
  @IsString()
  @IsNotEmpty()
  transactionId: string;

  @ApiProperty({ description: 'Transaction amount', example: 250.5 })
  @IsNumber()
  @Min(0)
  amount: number;

  @ApiProperty({ description: 'Payment currency code', example: 'USDC' })
  @IsString()
  @IsNotEmpty()
  currency: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  merchantId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  userId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  sourceAddress?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  destinationAddress?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsDateString()
  timestamp?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  txCountLast1h?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  txCountLast24h?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  amountLast24h?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  avgTransactionAmount?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  stdTransactionAmount?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  merchantHistoricalFraudRate?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  userChargebackRate?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  accountAgeDays?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isAccountVerified?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  ipCountry?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  billingCountry?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  previousCountry?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  distanceFromLastTxKm?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  hoursSinceLastTx?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  deviceFingerprint?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isNewDevice?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  deviceFingerprintSimilarity?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isHeadlessBrowser?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isEmulator?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  userAgentAnomalyScore?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  ipAddress?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  ipReputationScore?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isProxy?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isVpn?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isTor?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  networkLatencyMs?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  expectedLatencyMs?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  networkJitterMs?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(23)
  typicalActiveHourUtc?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  sessionDurationSeconds?: number;
}

export class BatchScoreTransactionsDto {
  @ApiProperty({ type: [ScoreTransactionDto] })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => ScoreTransactionDto)
  transactions: ScoreTransactionDto[];
}

export class SubmitFraudFeedbackDto {
  @ApiProperty({ description: 'UUID of the fraud_scores record being reviewed' })
  @IsUUID()
  fraudScoreId: string;

  @ApiPropertyOptional({ description: 'Reviewer UUID (defaults to authenticated user)' })
  @IsOptional()
  @IsUUID()
  reviewerId?: string;

  @ApiProperty({ description: 'Whether manual review confirmed fraud' })
  @IsBoolean()
  isFraud: boolean;

  @ApiPropertyOptional({ description: 'Reviewer notes for audit trail' })
  @IsOptional()
  @IsString()
  notes?: string;
}

export class AddFraudListEntryDto {
  @ApiProperty({ enum: FraudListEntityType, example: FraudListEntityType.MERCHANT })
  @IsEnum(FraudListEntityType)
  entityType: FraudListEntityType;

  @ApiProperty({ description: 'Merchant ID, wallet address, IP, user ID, or device fingerprint' })
  @IsString()
  @IsNotEmpty()
  entityValue: string;

  @ApiPropertyOptional({ description: 'Reason for whitelisting or blacklisting' })
  @IsOptional()
  @IsString()
  reason?: string;

  @ApiPropertyOptional({ description: 'Optional ISO-8601 expiration timestamp' })
  @IsOptional()
  @IsDateString()
  expiresAt?: string;
}

export class TrainFraudModelDto {
  @ApiPropertyOptional({ description: 'Semantic model version tag' })
  @IsOptional()
  @IsString()
  version?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  description?: string;

  @ApiPropertyOptional({ description: 'Number of synthetic samples when cold-starting' })
  @IsOptional()
  @IsNumber()
  @Min(50)
  @Max(5000)
  syntheticSampleCount?: number;

  @ApiPropertyOptional({ description: 'Whether to activate the trained model immediately' })
  @IsOptional()
  @IsBoolean()
  activate?: boolean;
}

export class ConfigureExperimentDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  experimentId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  controlVersion?: string;

  @ApiProperty({ description: 'Challenger model version to evaluate' })
  @IsString()
  @IsNotEmpty()
  challengerVersion: string;

  @ApiProperty({ description: 'Percentage of traffic routed to challenger (0..100)' })
  @IsNumber()
  @Min(0)
  @Max(100)
  challengerTrafficPercent: number;
}

export class UpdateThresholdsDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  medium?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  high?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  critical?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  manualReview?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  blockThreshold?: number;
}
