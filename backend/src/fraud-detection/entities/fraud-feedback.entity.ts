import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  Index,
} from 'typeorm';

@Entity('fraud_feedback')
@Index(['fraud_score_id'])
@Index(['reviewer_id'])
export class FraudFeedback {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid' })
  fraud_score_id: string;

  @Column({ type: 'uuid' })
  reviewer_id: string;

  @Column({ type: 'boolean' })
  is_fraud: boolean;

  @Column({ type: 'text', nullable: true })
  notes: string;

  @CreateDateColumn({ type: 'timestamp' })
  created_at: Date;
}
