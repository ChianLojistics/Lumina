import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { LRUCache } from 'lru-cache';
import * as crypto from 'crypto';
import {
  FraudRiskLevel,
  FraudReviewStatus,
  FraudScore,
} from '../../entities/fraud-score.entity';
import { FraudFeedback } from '../../entities/fraud-feedback.entity';
import {
  FraudListEntityType,
  FraudListEntry,
  FraudListType,
} from '../../entities/fraud-list-entry.entity';
import {
  FRAUD_FEATURE_NAMES,
  FraudAlert,
  FraudAnalyticsSummary,
  FraudExplanation,
  FraudScoringResult,
  FraudScoringThresholds,
  TransactionScoringInput,
} from '../interfaces/ml-fraud.interfaces';
import { FeatureExtractionService } from './feature-extraction.service';
import { MlModelService } from './ml-model.service';
import { AdaptiveLearningService } from './adaptive-learning.service';

@Injectable()
export class MlFraudScoringService {
  private readonly logger = new Logger(MlFraudScoringService.name);

  private thresholds: FraudScoringThresholds = {
    medium: 0.35,
    high: 0.65,
    critical: 0.85,
    manualReview: 0.6,
    blockThreshold: 0.85,
  };

  private readonly scoreCache = new LRUCache<string, FraudScoringResult>({
    max: 5000,
    ttl: 60_000, // 60s cache for repeated scoring queries
  });

  // In-memory fallbacks and fast runtime telemetry for <50ms SLA
  private readonly inMemoryScores = new Map<string, FraudScore>();
  private readonly inMemoryListEntries = new Map<string, FraudListEntry>();
  private readonly latenciesMs: number[] = [];
  private readonly alerts: FraudAlert[] = [];
  private totalScored = 0;
  private scoreSum = 0;
  private riskCounts: Record<FraudRiskLevel, number> = {
    [FraudRiskLevel.LOW]: 0,
    [FraudRiskLevel.MEDIUM]: 0,
    [FraudRiskLevel.HIGH]: 0,
    [FraudRiskLevel.CRITICAL]: 0,
  };

  constructor(
    private readonly featureExtractor: FeatureExtractionService,
    private readonly mlModelService: MlModelService,
    private readonly adaptiveLearning: AdaptiveLearningService,
    @InjectRepository(FraudScore)
    private readonly fraudScoreRepo?: Repository<FraudScore>,
    @InjectRepository(FraudFeedback)
    private readonly fraudFeedbackRepo?: Repository<FraudFeedback>,
    @InjectRepository(FraudListEntry)
    private readonly fraudListRepo?: Repository<FraudListEntry>,
  ) {}

  getThresholds(): FraudScoringThresholds {
    return { ...this.thresholds };
  }

  updateThresholds(
    partial: Partial<FraudScoringThresholds>,
  ): FraudScoringThresholds {
    const next: FraudScoringThresholds = { ...this.thresholds, ...partial };
    if (
      !(
        0 <= next.medium &&
        next.medium <= next.high &&
        next.high <= next.critical &&
        next.critical <= 1
      )
    ) {
      throw new BadRequestException(
        'Thresholds must satisfy 0 <= medium <= high <= critical <= 1',
      );
    }
    if (
      next.manualReview < 0 ||
      next.manualReview > 1 ||
      next.blockThreshold < 0 ||
      next.blockThreshold > 1
    ) {
      throw new BadRequestException(
        'manualReview and blockThreshold must be between 0 and 1',
      );
    }
    this.thresholds = next;
    this.scoreCache.clear();
    return this.getThresholds();
  }

  /**
   * Real-time ML fraud scoring with LRU caching, whitelist/blacklist checks,
   * A/B variant routing, SHAP explainability, alerting, and review flagging.
   */
  async scoreTransaction(
    input: TransactionScoringInput,
    options: { skipCache?: boolean; modelVersion?: string } = {},
  ): Promise<FraudScoringResult> {
    const startNs = process.hrtime.bigint();
    const cacheKey = this.buildCacheKey(input, options.modelVersion);

    if (!options.skipCache) {
      const cached = this.scoreCache.get(cacheKey);
      if (cached) {
        return {
          ...cached,
          cached: true,
          latencyMs: this.elapsedMs(startNs),
        };
      }
    }

    const extracted = this.featureExtractor.extract(input);
    const listMatch = await this.checkLists(input);

    const routing = options.modelVersion
      ? { modelVersion: options.modelVersion, variant: 'pinned' }
      : this.adaptiveLearning.selectModelForTransaction(input.transactionId);

    let fraudScore: number;
    let modelVersion = routing.modelVersion;
    let explanation: FraudExplanation;
    let listOverride: 'WHITELIST' | 'BLACKLIST' | undefined;

    if (listMatch?.list_type === FraudListType.BLACKLIST) {
      fraudScore = 1.0;
      listOverride = 'BLACKLIST';
      explanation = {
        method: 'additive_shap_ensemble',
        baseScore: 0.5,
        predictedScore: 1.0,
        modelBreakdown: {
          logisticRegression: 1.0,
          gradientBoostedTrees: 1.0,
          randomForest: 1.0,
        },
        topContributors: [],
        summary: `Blocked by blacklist match on ${listMatch.entity_type} (${listMatch.reason || 'policy'})`,
      };
    } else if (listMatch?.list_type === FraudListType.WHITELIST) {
      fraudScore = 0.0;
      listOverride = 'WHITELIST';
      explanation = {
        method: 'additive_shap_ensemble',
        baseScore: 0.5,
        predictedScore: 0.0,
        modelBreakdown: {
          logisticRegression: 0.0,
          gradientBoostedTrees: 0.0,
          randomForest: 0.0,
        },
        topContributors: [],
        summary: `Trusted by whitelist match on ${listMatch.entity_type} (${listMatch.reason || 'trusted entity'})`,
      };
    } else {
      const prediction = this.mlModelService.predictWithExplanation(
        extracted.vector,
        routing.modelVersion,
      );
      fraudScore = prediction.score;
      modelVersion = prediction.modelVersion;
      explanation = prediction.explanation;
    }

    const riskLevel = this.classifyRisk(fraudScore);
    const requiresManualReview =
      !listOverride && fraudScore >= this.thresholds.manualReview;
    const reviewStatus = requiresManualReview
      ? FraudReviewStatus.PENDING
      : FraudReviewStatus.NONE;
    const recommendedAction = this.determineAction(fraudScore, listOverride);

    const scoreId = crypto.randomUUID();
    const scoreRecord: FraudScore = {
      id: scoreId,
      transaction_id: input.transactionId,
      merchant_id: input.merchantId || null,
      fraud_score: fraudScore,
      risk_level: riskLevel,
      model_version: modelVersion,
      experiment_variant: routing.variant,
      review_status: reviewStatus,
      features: {
        ...extracted.named,
        __vector: extracted.vector,
      },
      explanation: explanation as any,
      created_at: new Date(),
    };

    this.inMemoryScores.set(scoreId, scoreRecord);
    await this.persistScore(scoreRecord);

    const latencyMs = this.elapsedMs(startNs);
    this.recordTelemetry(fraudScore, riskLevel, latencyMs);
    this.adaptiveLearning.recordScoreObservation(
      fraudScore,
      routing.variant,
      modelVersion,
      this.thresholds.high,
    );

    if (
      riskLevel === FraudRiskLevel.HIGH ||
      riskLevel === FraudRiskLevel.CRITICAL
    ) {
      this.emitHighRiskAlert(scoreRecord, explanation);
    }

    const result: FraudScoringResult = {
      scoreId,
      transactionId: input.transactionId,
      fraudScore,
      riskLevel,
      recommendedAction,
      requiresManualReview,
      reviewStatus,
      modelVersion,
      experimentVariant: routing.variant,
      listOverride,
      explanation,
      features: extracted.named,
      latencyMs,
      cached: false,
    };

    this.scoreCache.set(cacheKey, result);
    return result;
  }

  /**
   * Batch fraud scoring for high-throughput scenarios.
   */
  async scoreBatch(
    transactions: TransactionScoringInput[],
  ): Promise<{ results: FraudScoringResult[]; totalLatencyMs: number }> {
    const startNs = process.hrtime.bigint();
    const results: FraudScoringResult[] = [];
    for (const tx of transactions) {
      results.push(await this.scoreTransaction(tx));
    }
    return {
      results,
      totalLatencyMs: this.elapsedMs(startNs),
    };
  }

  /**
   * Record manual review feedback, close pending review status, and feed
   * the adaptive learning & drift detection loop.
   */
  async submitFeedback(params: {
    fraudScoreId: string;
    reviewerId: string;
    isFraud: boolean;
    notes?: string;
    autoRetrain?: boolean;
  }) {
    let scoreRecord = this.inMemoryScores.get(params.fraudScoreId);
    if (!scoreRecord && this.fraudScoreRepo) {
      scoreRecord =
        (await this.fraudScoreRepo.findOne({
          where: { id: params.fraudScoreId },
        })) || undefined;
    }

    if (!scoreRecord) {
      throw new NotFoundException(
        `Fraud score "${params.fraudScoreId}" not found`,
      );
    }

    const feedbackRecord: FraudFeedback = {
      id: crypto.randomUUID(),
      fraud_score_id: params.fraudScoreId,
      reviewer_id: params.reviewerId,
      is_fraud: params.isFraud,
      notes: params.notes || null,
      created_at: new Date(),
    };

    scoreRecord.review_status = params.isFraud
      ? FraudReviewStatus.REJECTED
      : FraudReviewStatus.APPROVED;
    this.inMemoryScores.set(scoreRecord.id, scoreRecord);

    if (this.fraudFeedbackRepo) {
      try {
        await this.fraudFeedbackRepo.save(
          this.fraudFeedbackRepo.create(feedbackRecord),
        );
      } catch (err) {
        this.logger.warn(
          `Failed to persist fraud feedback: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (this.fraudScoreRepo) {
      try {
        await this.fraudScoreRepo.update(
          { id: scoreRecord.id },
          { review_status: scoreRecord.review_status },
        );
      } catch (err) {
        this.logger.warn(
          `Failed to update review_status for ${scoreRecord.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const vector = this.extractVectorFromRecord(scoreRecord);
    const adaptive = await this.adaptiveLearning.ingestFeedback({
      features: vector,
      predictedScore: Number(scoreRecord.fraud_score),
      actualFraud: params.isFraud,
      reviewerId: params.reviewerId,
      modelVersion: scoreRecord.model_version,
      autoRetrain: params.autoRetrain,
    });

    // Clear cache so subsequent queries see updated model behavior
    this.scoreCache.clear();

    return {
      feedbackId: feedbackRecord.id,
      fraudScoreId: scoreRecord.id,
      reviewStatus: scoreRecord.review_status,
      isFraud: params.isFraud,
      onlineUpdate: adaptive.onlineUpdate,
      driftReport: adaptive.driftReport,
      retrainedVersion: adaptive.retrainedVersion,
    };
  }

  async addListEntry(params: {
    listType: FraudListType;
    entityType: FraudListEntityType;
    entityValue: string;
    reason?: string;
    createdBy?: string;
    expiresAt?: Date;
  }): Promise<FraudListEntry> {
    const normalizedValue = params.entityValue.trim().toLowerCase();
    const entry: FraudListEntry = {
      id: crypto.randomUUID(),
      list_type: params.listType,
      entity_type: params.entityType,
      entity_value: normalizedValue,
      reason: params.reason || null,
      created_by: params.createdBy || 'system',
      active: true,
      expires_at: params.expiresAt || null,
      created_at: new Date(),
    };

    this.inMemoryListEntries.set(entry.id, entry);
    this.scoreCache.clear();

    if (this.fraudListRepo) {
      try {
        await this.fraudListRepo.save(this.fraudListRepo.create(entry));
      } catch (err) {
        this.logger.warn(
          `Failed to persist fraud list entry: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return entry;
  }

  async listEntries(listType: FraudListType): Promise<FraudListEntry[]> {
    const now = Date.now();
    return Array.from(this.inMemoryListEntries.values()).filter(
      (e) =>
        e.list_type === listType &&
        e.active &&
        (!e.expires_at || e.expires_at.getTime() > now),
    );
  }

  async removeListEntry(id: string): Promise<{ removed: boolean; id: string }> {
    const existing = this.inMemoryListEntries.get(id);
    if (!existing) {
      throw new NotFoundException(`Fraud list entry "${id}" not found`);
    }
    existing.active = false;
    this.inMemoryListEntries.set(id, existing);
    this.scoreCache.clear();

    if (this.fraudListRepo) {
      try {
        await this.fraudListRepo.update({ id }, { active: false });
      } catch (err) {
        this.logger.warn(
          `Failed to deactivate list entry ${id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    return { removed: true, id };
  }

  getPendingReviews(limit: number = 50): FraudScore[] {
    return Array.from(this.inMemoryScores.values())
      .filter((s) => s.review_status === FraudReviewStatus.PENDING)
      .sort((a, b) => Number(b.fraud_score) - Number(a.fraud_score))
      .slice(0, limit);
  }

  getRecentAlerts(limit: number = 50): FraudAlert[] {
    return this.alerts.slice(-limit).reverse();
  }

  getAnalytics(): FraudAnalyticsSummary {
    const feedbackMetrics = this.adaptiveLearning.getObservedFeedbackMetrics();
    const driftStatus = this.adaptiveLearning.detectConceptDrift();
    const sortedLatencies = this.latenciesMs.slice().sort((a, b) => a - b);
    const avgLatency =
      sortedLatencies.length > 0
        ? sortedLatencies.reduce((sum, v) => sum + v, 0) / sortedLatencies.length
        : 0;
    const p95Idx = Math.min(
      sortedLatencies.length - 1,
      Math.floor(sortedLatencies.length * 0.95),
    );
    const p95Latency = sortedLatencies.length > 0 ? sortedLatencies[p95Idx] : 0;

    const allScores = Array.from(this.inMemoryScores.values());
    const flaggedForReview = allScores.filter(
      (s) => s.review_status !== FraudReviewStatus.NONE,
    ).length;
    const pendingReviews = allScores.filter(
      (s) => s.review_status === FraudReviewStatus.PENDING,
    ).length;

    const activeLists = Array.from(this.inMemoryListEntries.values()).filter(
      (e) => e.active,
    );

    return {
      totalScored: this.totalScored,
      riskDistribution: { ...this.riskCounts },
      averageScore:
        this.totalScored > 0
          ? Math.round((this.scoreSum / this.totalScored) * 10000) / 10000
          : 0,
      averageLatencyMs: Math.round(avgLatency * 100) / 100,
      p95LatencyMs: Math.round(p95Latency * 100) / 100,
      flaggedForReview,
      pendingReviews,
      feedbackCount: feedbackMetrics.feedbackCount,
      observedPrecision: feedbackMetrics.precision,
      observedRecall: feedbackMetrics.recall,
      observedFalsePositiveRate: feedbackMetrics.falsePositiveRate,
      activeModelVersion: this.mlModelService.getActiveModel().version,
      driftStatus,
      experiments: this.adaptiveLearning.getExperimentMetrics(),
      alertsTriggered: this.alerts.length,
      whitelistCount: activeLists.filter(
        (e) => e.list_type === FraudListType.WHITELIST,
      ).length,
      blacklistCount: activeLists.filter(
        (e) => e.list_type === FraudListType.BLACKLIST,
      ).length,
    };
  }

  private async checkLists(
    input: TransactionScoringInput,
  ): Promise<FraudListEntry | null> {
    const candidates: Array<{ type: FraudListEntityType; value?: string }> = [
      { type: FraudListEntityType.MERCHANT, value: input.merchantId },
      { type: FraudListEntityType.ADDRESS, value: input.sourceAddress },
      { type: FraudListEntityType.ADDRESS, value: input.destinationAddress },
      { type: FraudListEntityType.IP, value: input.ipAddress },
      { type: FraudListEntityType.USER, value: input.userId },
      { type: FraudListEntityType.DEVICE, value: input.deviceFingerprint },
    ].filter((c) => Boolean(c.value));

    if (candidates.length === 0) return null;

    const now = Date.now();
    const activeEntries = Array.from(this.inMemoryListEntries.values()).filter(
      (e) => e.active && (!e.expires_at || e.expires_at.getTime() > now),
    );

    // Blacklist takes precedence over whitelist for safety
    for (const candidate of candidates) {
      const normalized = candidate.value!.trim().toLowerCase();
      const blacklisted = activeEntries.find(
        (e) =>
          e.list_type === FraudListType.BLACKLIST &&
          e.entity_type === candidate.type &&
          e.entity_value === normalized,
      );
      if (blacklisted) return blacklisted;
    }

    for (const candidate of candidates) {
      const normalized = candidate.value!.trim().toLowerCase();
      const whitelisted = activeEntries.find(
        (e) =>
          e.list_type === FraudListType.WHITELIST &&
          e.entity_type === candidate.type &&
          e.entity_value === normalized,
      );
      if (whitelisted) return whitelisted;
    }

    return null;
  }

  private classifyRisk(score: number): FraudRiskLevel {
    if (score >= this.thresholds.critical) return FraudRiskLevel.CRITICAL;
    if (score >= this.thresholds.high) return FraudRiskLevel.HIGH;
    if (score >= this.thresholds.medium) return FraudRiskLevel.MEDIUM;
    return FraudRiskLevel.LOW;
  }

  private determineAction(
    score: number,
    listOverride?: 'WHITELIST' | 'BLACKLIST',
  ): FraudScoringResult['recommendedAction'] {
    if (listOverride === 'BLACKLIST' || score >= this.thresholds.blockThreshold) {
      return 'BLOCK';
    }
    if (listOverride === 'WHITELIST') {
      return 'ALLOW';
    }
    if (score >= this.thresholds.manualReview) {
      return 'REVIEW';
    }
    if (score >= this.thresholds.medium) {
      return 'CHALLENGE';
    }
    return 'ALLOW';
  }

  private emitHighRiskAlert(
    scoreRecord: FraudScore,
    explanation: FraudExplanation,
  ): void {
    const alert: FraudAlert = {
      alertId: crypto.randomUUID(),
      transactionId: scoreRecord.transaction_id,
      merchantId: scoreRecord.merchant_id || undefined,
      fraudScore: Number(scoreRecord.fraud_score),
      riskLevel: scoreRecord.risk_level,
      modelVersion: scoreRecord.model_version,
      topReasons: explanation.topContributors
        .filter((c) => c.direction === 'increases_risk')
        .slice(0, 3)
        .map((c) => c.reason),
      createdAt: new Date().toISOString(),
    };
    this.alerts.push(alert);
    if (this.alerts.length > 1000) {
      this.alerts.shift();
    }
    this.logger.warn(
      `High-risk fraud alert tx=${alert.transactionId} score=${alert.fraudScore} level=${alert.riskLevel} model=${alert.modelVersion}`,
    );
  }

  private extractVectorFromRecord(record: FraudScore): number[] {
    if (Array.isArray(record.features?.__vector)) {
      return record.features.__vector;
    }
    return FRAUD_FEATURE_NAMES.map((name) => Number(record.features?.[name] ?? 0));
  }

  private async persistScore(record: FraudScore): Promise<void> {
    if (!this.fraudScoreRepo) return;
    try {
      await this.fraudScoreRepo.save(this.fraudScoreRepo.create(record));
    } catch (err) {
      this.logger.warn(
        `Failed to persist fraud score for tx ${record.transaction_id}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private recordTelemetry(
    score: number,
    riskLevel: FraudRiskLevel,
    latencyMs: number,
  ): void {
    this.totalScored += 1;
    this.scoreSum += score;
    this.riskCounts[riskLevel] += 1;
    this.latenciesMs.push(latencyMs);
    if (this.latenciesMs.length > 2000) {
      this.latenciesMs.shift();
    }
  }

  private buildCacheKey(
    input: TransactionScoringInput,
    modelVersion?: string,
  ): string {
    const payload = JSON.stringify({
      t: input.transactionId,
      a: input.amount,
      c: input.currency,
      m: input.merchantId,
      u: input.userId,
      src: input.sourceAddress,
      dst: input.destinationAddress,
      ip: input.ipAddress,
      mv: modelVersion || this.mlModelService.getActiveModel().version,
    });
    return crypto.createHash('sha256').update(payload).digest('hex');
  }

  private elapsedMs(startNs: bigint): number {
    const diffNs = Number(process.hrtime.bigint() - startNs);
    return Math.round((diffNs / 1_000_000) * 100) / 100;
  }
}
