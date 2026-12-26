import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  Index,
} from 'typeorm';

export enum FraudRiskLevel {
  LOW = 'LOW',
  MEDIUM = 'MEDIUM',
  HIGH = 'HIGH',
  CRITICAL = 'CRITICAL',
}

export enum FraudReviewStatus {
  NONE = 'NONE',
  PENDING = 'PENDING',
  APPROVED = 'APPROVED',
  REJECTED = 'REJECTED',
}

@Entity('fraud_scores')
@Index(['transaction_id'])
@Index(['risk_level', 'created_at'])
@Index(['model_version'])
export class FraudScore {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  transaction_id: string;

  @Column({ nullable: true })
  merchant_id: string;

  @Column({ type: 'decimal', precision: 5, scale: 4 })
  fraud_score: number;

  @Column({ type: 'varchar', length: 20 })
  risk_level: FraudRiskLevel;

  @Column({ type: 'varchar', length: 50 })
  model_version: string;

  @Column({ type: 'varchar', length: 50, nullable: true })
  experiment_variant: string;

  @Column({
    type: 'varchar',
    length: 20,
    default: FraudReviewStatus.NONE,
  })
  review_status: FraudReviewStatus;

  @Column({ type: 'jsonb' })
  features: Record<string, any>;

  @Column({ type: 'jsonb', nullable: true })
  explanation: Record<string, any>;

  @CreateDateColumn({ type: 'timestamp' })
  created_at: Date;
}
