import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  Index,
} from 'typeorm';

@Entity('fraud_model_versions')
@Index(['version'], { unique: true })
@Index(['is_active'])
export class FraudModelVersion {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 50, unique: true })
  version: string;

  @Column({ type: 'varchar', length: 50, default: 'ensemble_v1' })
  algorithm: string;

  @Column({ type: 'jsonb' })
  artifact: Record<string, any>;

  @Column({ type: 'jsonb', nullable: true })
  metrics: Record<string, any>;

  @Column({ type: 'boolean', default: false })
  is_active: boolean;

  @Column({ type: 'text', nullable: true })
  description: string;

  @CreateDateColumn({ type: 'timestamp' })
  created_at: Date;
}
