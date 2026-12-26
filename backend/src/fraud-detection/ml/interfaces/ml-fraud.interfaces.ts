import { FraudRiskLevel, FraudReviewStatus } from '../../entities/fraud-score.entity';

export const FRAUD_FEATURE_NAMES = [
  'amount_log_norm',
  'amount_zscore',
  'currency_risk',
  'velocity_1h_norm',
  'velocity_24h_norm',
  'geo_mismatch',
  'impossible_travel',
  'device_new',
  'device_fingerprint_drift',
  'ip_reputation_risk',
  'proxy_vpn_tor',
  'unusual_hour_score',
  'merchant_fraud_rate',
  'account_age_risk',
  'account_unverified',
  'automation_signal',
  'network_latency_anomaly',
  'chargeback_history_rate',
] as const;

export type FraudFeatureName = (typeof FRAUD_FEATURE_NAMES)[number];

export interface TransactionScoringInput {
  transactionId: string;
  amount: number;
  currency: string;
  merchantId?: string;
  userId?: string;
  sourceAddress?: string;
  destinationAddress?: string;
  timestamp?: string | Date;

  // Velocity / historical signals
  txCountLast1h?: number;
  txCountLast24h?: number;
  amountLast24h?: number;
  avgTransactionAmount?: number;
  stdTransactionAmount?: number;
  merchantHistoricalFraudRate?: number;
  userChargebackRate?: number;
  accountAgeDays?: number;
  isAccountVerified?: boolean;

  // Geolocation signals
  ipCountry?: string;
  billingCountry?: string;
  previousCountry?: string;
  distanceFromLastTxKm?: number;
  hoursSinceLastTx?: number;

  // Device & browser signals
  deviceFingerprint?: string;
  isNewDevice?: boolean;
  deviceFingerprintSimilarity?: number; // 0..1 where 1 is identical
  isHeadlessBrowser?: boolean;
  isEmulator?: boolean;
  userAgentAnomalyScore?: number; // 0..1

  // Network / IP signals
  ipAddress?: string;
  ipReputationScore?: number; // 0..1 where 1 is clean, 0 is malicious
  isProxy?: boolean;
  isVpn?: boolean;
  isTor?: boolean;
  networkLatencyMs?: number;
  expectedLatencyMs?: number;
  networkJitterMs?: number;

  // User behavior signals
  typicalActiveHourUtc?: number; // 0..23
  sessionDurationSeconds?: number;
}

export interface ExtractedFeatures {
  vector: number[];
  named: Record<FraudFeatureName, number>;
  rawSummary: {
    amount: number;
    currency: string;
    hourUtc: number;
    impliedSpeedKmh: number;
  };
}

export interface FeatureContribution {
  feature: FraudFeatureName;
  value: number;
  contribution: number;
  direction: 'increases_risk' | 'decreases_risk' | 'neutral';
  reason: string;
}

export interface FraudExplanation {
  method: 'additive_shap_ensemble';
  baseScore: number;
  predictedScore: number;
  modelBreakdown: {
    logisticRegression: number;
    gradientBoostedTrees: number;
    randomForest: number;
  };
  topContributors: FeatureContribution[];
  summary: string;
}

export interface DecisionStump {
  featureIndex: number;
  threshold: number;
  leftValue: number;
  rightValue: number;
  weight: number;
}

export interface DecisionTreeNode {
  isLeaf: boolean;
  value?: number;
  featureIndex?: number;
  threshold?: number;
  left?: DecisionTreeNode;
  right?: DecisionTreeNode;
}

export interface ModelEvaluationMetrics {
  accuracy: number;
  precision: number;
  recall: number;
  f1Score: number;
  falsePositiveRate: number;
  aucRoc: number;
  sampleCount: number;
  crossValidationFolds?: number;
}

export interface EnsembleModelArtifact {
  version: string;
  algorithm: string;
  createdAt: string;
  featureNames: readonly FraudFeatureName[];
  featureMeans: number[];
  logistic: {
    weights: number[];
    bias: number;
    onlineUpdateCount: number;
  };
  boostedStumps: {
    baseLogOdds: number;
    learningRate: number;
    stumps: DecisionStump[];
  };
  randomForest: {
    trees: DecisionTreeNode[];
  };
  ensembleWeights: {
    logistic: number;
    boosted: number;
    forest: number;
  };
  metrics: ModelEvaluationMetrics;
}

export interface LabeledSample {
  features: number[];
  label: 0 | 1;
}

export interface FraudScoringThresholds {
  medium: number;
  high: number;
  critical: number;
  manualReview: number;
  blockThreshold: number;
}

export interface FraudAlert {
  alertId: string;
  transactionId: string;
  merchantId?: string;
  fraudScore: number;
  riskLevel: FraudRiskLevel;
  modelVersion: string;
  topReasons: string[];
  createdAt: string;
}

export interface FraudScoringResult {
  scoreId: string;
  transactionId: string;
  fraudScore: number;
  riskLevel: FraudRiskLevel;
  recommendedAction: 'ALLOW' | 'REVIEW' | 'CHALLENGE' | 'BLOCK';
  requiresManualReview: boolean;
  reviewStatus: FraudReviewStatus;
  modelVersion: string;
  experimentVariant?: string;
  listOverride?: 'WHITELIST' | 'BLACKLIST';
  explanation: FraudExplanation;
  features: Record<FraudFeatureName, number>;
  latencyMs: number;
  cached: boolean;
}

export interface ExperimentConfig {
  experimentId: string;
  controlVersion: string;
  challengerVersion: string;
  challengerTrafficPercent: number; // 0..100
  active: boolean;
  createdAt: string;
}

export interface DriftReport {
  driftDetected: boolean;
  psiScore: number;
  rollingErrorRate: number;
  rollingFalsePositiveRate: number;
  samplesAnalyzed: number;
  recommendedAction: 'NONE' | 'MONITOR' | 'RETRAIN';
  checkedAt: string;
}

export interface FraudAnalyticsSummary {
  totalScored: number;
  riskDistribution: Record<FraudRiskLevel, number>;
  averageScore: number;
  averageLatencyMs: number;
  p95LatencyMs: number;
  flaggedForReview: number;
  pendingReviews: number;
  feedbackCount: number;
  observedPrecision: number;
  observedRecall: number;
  observedFalsePositiveRate: number;
  activeModelVersion: string;
  driftStatus: DriftReport;
  experiments: Array<{
    variant: string;
    modelVersion: string;
    scoredCount: number;
    averageScore: number;
    highRiskRate: number;
  }>;
  alertsTriggered: number;
  whitelistCount: number;
  blacklistCount: number;
}
