import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  Index,
} from 'typeorm';

export enum FraudListType {
  WHITELIST = 'WHITELIST',
  BLACKLIST = 'BLACKLIST',
}

export enum FraudListEntityType {
  MERCHANT = 'MERCHANT',
  ADDRESS = 'ADDRESS',
  IP = 'IP',
  USER = 'USER',
  DEVICE = 'DEVICE',
}

@Entity('fraud_list_entries')
@Index(['list_type', 'entity_type', 'entity_value'])
@Index(['active'])
export class FraudListEntry {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 20 })
  list_type: FraudListType;

  @Column({ type: 'varchar', length: 30 })
  entity_type: FraudListEntityType;

  @Column({ type: 'varchar', length: 255 })
  entity_value: string;

  @Column({ type: 'text', nullable: true })
  reason: string;

  @Column({ type: 'varchar', length: 100, nullable: true })
  created_by: string;

  @Column({ type: 'boolean', default: true })
  active: boolean;

  @Column({ type: 'timestamp', nullable: true })
  expires_at: Date;

  @CreateDateColumn({ type: 'timestamp' })
  created_at: Date;
}
