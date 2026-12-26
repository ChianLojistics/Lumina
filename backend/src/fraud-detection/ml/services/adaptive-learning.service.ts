import { Injectable, Logger } from '@nestjs/common';
import * as crypto from 'crypto';
import {
  DriftReport,
  ExperimentConfig,
  LabeledSample,
} from '../interfaces/ml-fraud.interfaces';
import { MlModelService, OnlineUpdateResult } from './ml-model.service';

interface FeedbackRecord {
  features: number[];
  predictedScore: number;
  actualFraud: boolean;
  reviewerId: string;
  modelVersion: string;
  timestamp: number;
}

@Injectable()
export class AdaptiveLearningService {
  private readonly logger = new Logger(AdaptiveLearningService.name);

  private readonly recentScores: number[] = [];
  private readonly baselineDistribution = [0.65, 0.15, 0.08, 0.06, 0.06]; // 5 score buckets [0..0.2..1.0]
  private readonly feedbackHistory: FeedbackRecord[] = [];
  private readonly maxHistorySize = 2000;
  private readonly maxFeedbackPerReviewerWindow = 50;
  private readonly reviewerTimestamps = new Map<string, number[]>();

  private activeExperiment: ExperimentConfig | null = null;
  private readonly variantStats = new Map<
    string,
    { modelVersion: string; count: number; scoreSum: number; highRiskCount: number }
  >();

  private autoRetrainThresholdPsi = 0.25;
  private autoRetrainErrorRate = 0.18;

  constructor(private readonly mlModelService: MlModelService) {}

  /**
   * Configure an A/B experiment splitting scoring traffic deterministically
   * between control and challenger model versions.
   */
  configureExperiment(config: {
    experimentId?: string;
    controlVersion?: string;
    challengerVersion: string;
    challengerTrafficPercent: number;
  }): ExperimentConfig {
    const controlVersion =
      config.controlVersion || this.mlModelService.getActiveModel().version;

    // Validate both versions exist
    this.mlModelService.getModelByVersion(controlVersion);
    this.mlModelService.getModelByVersion(config.challengerVersion);

    const boundedPercent = Math.max(
      0,
      Math.min(100, Math.round(config.challengerTrafficPercent)),
    );

    this.activeExperiment = {
      experimentId: config.experimentId || `exp-${Date.now()}`,
      controlVersion,
      challengerVersion: config.challengerVersion,
      challengerTrafficPercent: boundedPercent,
      active: boundedPercent > 0,
      createdAt: new Date().toISOString(),
    };

    this.logger.log(
      `Configured fraud A/B experiment ${this.activeExperiment.experimentId}: control=${controlVersion}, challenger=${config.challengerVersion} (${boundedPercent}%)`,
    );

    return this.activeExperiment;
  }

  getActiveExperiment(): ExperimentConfig | null {
    return this.activeExperiment;
  }

  stopExperiment(): void {
    if (this.activeExperiment) {
      this.activeExperiment.active = false;
    }
  }

  /**
   * Deterministically route a transaction to either control or challenger
   * model version based on transactionId hash.
   */
  selectModelForTransaction(transactionId: string): {
    modelVersion: string;
    variant: string;
  } {
    if (!this.activeExperiment || !this.activeExperiment.active) {
      return {
        modelVersion: this.mlModelService.getActiveModel().version,
        variant: 'control',
      };
    }

    const digest = crypto
      .createHash('sha256')
      .update(`${this.activeExperiment.experimentId}:${transactionId}`)
      .digest();
    const bucket = digest.readUInt16BE(0) % 100;

    if (bucket < this.activeExperiment.challengerTrafficPercent) {
      return {
        modelVersion: this.activeExperiment.challengerVersion,
        variant: 'challenger',
      };
    }

    return {
      modelVersion: this.activeExperiment.controlVersion,
      variant: 'control',
    };
  }

  recordScoreObservation(
    score: number,
    variant: string,
    modelVersion: string,
    highRiskThreshold: number,
  ): void {
    this.recentScores.push(score);
    if (this.recentScores.length > this.maxHistorySize) {
      this.recentScores.shift();
    }

    const existing = this.variantStats.get(variant) || {
      modelVersion,
      count: 0,
      scoreSum: 0,
      highRiskCount: 0,
    };
    existing.modelVersion = modelVersion;
    existing.count += 1;
    existing.scoreSum += score;
    if (score >= highRiskThreshold) {
      existing.highRiskCount += 1;
    }
    this.variantStats.set(variant, existing);
  }

  getExperimentMetrics(): Array<{
    variant: string;
    modelVersion: string;
    scoredCount: number;
    averageScore: number;
    highRiskRate: number;
  }> {
    return Array.from(this.variantStats.entries()).map(([variant, stats]) => ({
      variant,
      modelVersion: stats.modelVersion,
      scoredCount: stats.count,
      averageScore:
        stats.count > 0
          ? Math.round((stats.scoreSum / stats.count) * 10000) / 10000
          : 0,
      highRiskRate:
        stats.count > 0
          ? Math.round((stats.highRiskCount / stats.count) * 10000) / 10000
          : 0,
    }));
  }

  /**
   * Process manual review feedback, apply poisoning-guarded online update,
   * check for concept drift, and optionally trigger automatic retraining.
   */
  async ingestFeedback(params: {
    features: number[];
    predictedScore: number;
    actualFraud: boolean;
    reviewerId: string;
    modelVersion: string;
    autoRetrain?: boolean;
  }): Promise<{
    onlineUpdate: OnlineUpdateResult;
    driftReport: DriftReport;
    retrainedVersion?: string;
  }> {
    const now = Date.now();
    // Rate-limit single reviewer to defend against label-flipping poisoning attacks
    const reviewerAllowed = this.checkReviewerVelocity(params.reviewerId, now);

    let onlineUpdate: OnlineUpdateResult;
    if (!reviewerAllowed) {
      onlineUpdate = {
        applied: false,
        reason: 'Reviewer feedback rate limit exceeded (poisoning safeguard)',
        modelVersion: params.modelVersion,
        onlineUpdateCount: this.mlModelService.getActiveModel().logistic.onlineUpdateCount,
        deltaNorm: 0,
      };
    } else {
      onlineUpdate = this.mlModelService.applyOnlineUpdate(
        params.features,
        params.actualFraud,
        params.modelVersion,
      );
    }

    this.feedbackHistory.push({
      features: params.features,
      predictedScore: params.predictedScore,
      actualFraud: params.actualFraud,
      reviewerId: params.reviewerId,
      modelVersion: params.modelVersion,
      timestamp: now,
    });
    if (this.feedbackHistory.length > this.maxHistorySize) {
      this.feedbackHistory.shift();
    }

    const driftReport = this.detectConceptDrift();
    let retrainedVersion: string | undefined;

    if (
      params.autoRetrain !== false &&
      driftReport.recommendedAction === 'RETRAIN' &&
      this.feedbackHistory.length >= 25
    ) {
      const labeledSamples = this.buildRetrainingCorpus();
      const trained = await this.mlModelService.trainNewVersion({
        description: `Auto-retrained due to concept drift (PSI=${driftReport.psiScore}, err=${driftReport.rollingErrorRate})`,
        samples: labeledSamples,
        activate: true,
      });
      retrainedVersion = trained.version;
    }

    return {
      onlineUpdate,
      driftReport,
      retrainedVersion,
    };
  }

  /**
   * Detect concept drift via Population Stability Index (PSI) on predicted scores
   * combined with rolling feedback error rate & false positive rate.
   */
  detectConceptDrift(): DriftReport {
    const psiScore = this.computePsi(this.recentScores);

    const recentFeedback = this.feedbackHistory.slice(-200);
    let errors = 0;
    let fp = 0;
    let tn = 0;

    for (const item of recentFeedback) {
      const predictedFraud = item.predictedScore >= 0.5;
      if (predictedFraud !== item.actualFraud) {
        errors++;
      }
      if (predictedFraud && !item.actualFraud) fp++;
      if (!predictedFraud && !item.actualFraud) tn++;
    }

    const rollingErrorRate =
      recentFeedback.length > 0 ? errors / recentFeedback.length : 0;
    const rollingFalsePositiveRate = fp + tn > 0 ? fp / (fp + tn) : 0;

    const psiDrift =
      this.recentScores.length >= 30 && psiScore >= this.autoRetrainThresholdPsi;
    const errorDrift =
      recentFeedback.length >= 20 && rollingErrorRate >= this.autoRetrainErrorRate;
    const driftDetected = psiDrift || errorDrift;

    let recommendedAction: DriftReport['recommendedAction'] = 'NONE';
    if (driftDetected) {
      recommendedAction = 'RETRAIN';
    } else if (
      (this.recentScores.length >= 30 && psiScore >= 0.12) ||
      (recentFeedback.length >= 10 && rollingErrorRate >= 0.1)
    ) {
      recommendedAction = 'MONITOR';
    }

    return {
      driftDetected,
      psiScore: Math.round(psiScore * 10000) / 10000,
      rollingErrorRate: Math.round(rollingErrorRate * 10000) / 10000,
      rollingFalsePositiveRate:
        Math.round(rollingFalsePositiveRate * 10000) / 10000,
      samplesAnalyzed: Math.max(this.recentScores.length, recentFeedback.length),
      recommendedAction,
      checkedAt: new Date().toISOString(),
    };
  }

  getObservedFeedbackMetrics(): {
    feedbackCount: number;
    precision: number;
    recall: number;
    falsePositiveRate: number;
  } {
    let tp = 0;
    let fp = 0;
    let tn = 0;
    let fn = 0;

    for (const item of this.feedbackHistory) {
      const predicted = item.predictedScore >= 0.5;
      if (predicted && item.actualFraud) tp++;
      else if (predicted && !item.actualFraud) fp++;
      else if (!predicted && !item.actualFraud) tn++;
      else fn++;
    }

    const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
    const recall = tp + fn > 0 ? tp / (tp + fn) : 1;
    const falsePositiveRate = fp + tn > 0 ? fp / (fp + tn) : 0;

    return {
      feedbackCount: this.feedbackHistory.length,
      precision: Math.round(precision * 10000) / 10000,
      recall: Math.round(recall * 10000) / 10000,
      falsePositiveRate: Math.round(falsePositiveRate * 10000) / 10000,
    };
  }

  private buildRetrainingCorpus(): LabeledSample[] {
    // Combine verified manual feedback with baseline synthetic samples to prevent catastrophic forgetting
    const synthetic = this.mlModelService.generateSyntheticDataset(300, Date.now() % 10000);
    const feedbackSamples: LabeledSample[] = this.feedbackHistory.map((f) => ({
      features: f.features,
      label: f.actualFraud ? 1 : 0,
    }));
    return [...synthetic, ...feedbackSamples];
  }

  private computePsi(scores: number[]): number {
    if (scores.length < 10) return 0;
    const buckets = [0, 0, 0, 0, 0];
    for (const s of scores) {
      const idx = Math.min(4, Math.max(0, Math.floor(s * 5)));
      buckets[idx]++;
    }

    const eps = 0.0001;
    let psi = 0;
    for (let i = 0; i < 5; i++) {
      const actual = Math.max(eps, buckets[i] / scores.length);
      const expected = Math.max(eps, this.baselineDistribution[i]);
      psi += (actual - expected) * Math.log(actual / expected);
    }
    return Math.max(0, psi);
  }

  private checkReviewerVelocity(reviewerId: string, now: number): boolean {
    const windowMs = 60_000;
    const timestamps = (this.reviewerTimestamps.get(reviewerId) || []).filter(
      (t) => now - t < windowMs,
    );
    if (timestamps.length >= this.maxFeedbackPerReviewerWindow) {
      this.reviewerTimestamps.set(reviewerId, timestamps);
      return false;
    }
    timestamps.push(now);
    this.reviewerTimestamps.set(reviewerId, timestamps);
    return true;
  }
}
