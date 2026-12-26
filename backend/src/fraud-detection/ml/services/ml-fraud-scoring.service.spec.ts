import { FeatureExtractionService } from './feature-extraction.service';
import { MlModelService } from './ml-model.service';
import { AdaptiveLearningService } from './adaptive-learning.service';
import { MlFraudScoringService } from './ml-fraud-scoring.service';
import { MlFraudController } from '../controllers/ml-fraud.controller';
import {
  FraudRiskLevel,
  FraudReviewStatus,
} from '../../entities/fraud-score.entity';
import {
  FraudListEntityType,
  FraudListType,
} from '../../entities/fraud-list-entry.entity';

describe('ML Fraud Detection Pipeline (Integration, Latency, A/B, Adaptive Learning)', () => {
  let extractor: FeatureExtractionService;
  let modelService: MlModelService;
  let adaptiveService: AdaptiveLearningService;
  let scoringService: MlFraudScoringService;
  let controller: MlFraudController;

  beforeEach(() => {
    extractor = new FeatureExtractionService();
    modelService = new MlModelService();
    adaptiveService = new AdaptiveLearningService(modelService);
    scoringService = new MlFraudScoringService(
      extractor,
      modelService,
      adaptiveService,
    );
    controller = new MlFraudController(
      scoringService,
      modelService,
      adaptiveService,
    );
  });

  it('scores transactions in real-time under 50ms and caches repeated queries', async () => {
    const tx = {
      transactionId: '11111111-1111-4111-8111-111111111111',
      amount: 95,
      currency: 'USDC',
      merchantId: 'merchant-1',
      ipCountry: 'US',
      billingCountry: 'US',
      ipReputationScore: 0.95,
      accountAgeDays: 200,
      isAccountVerified: true,
    };

    const first = await scoringService.scoreTransaction(tx);
    expect(first.cached).toBe(false);
    expect(first.latencyMs).toBeLessThan(50);
    expect(first.riskLevel).toBe(FraudRiskLevel.LOW);
    expect(first.recommendedAction).toBe('ALLOW');

    const second = await scoringService.scoreTransaction(tx);
    expect(second.cached).toBe(true);
    expect(second.scoreId).toBe(first.scoreId);
  });

  it('enforces blacklist (score=1.0, BLOCK) and whitelist (score=0.0, ALLOW) with blacklist precedence', async () => {
    await scoringService.addListEntry({
      listType: FraudListType.WHITELIST,
      entityType: FraudListEntityType.MERCHANT,
      entityValue: 'trusted-merchant',
      reason: 'Enterprise verified merchant',
    });

    const whitelisted = await scoringService.scoreTransaction({
      transactionId: '22222222-2222-4222-8222-222222222222',
      amount: 10000,
      currency: 'BTC',
      merchantId: 'trusted-merchant',
      isTor: true,
    });
    expect(whitelisted.fraudScore).toBe(0);
    expect(whitelisted.listOverride).toBe('WHITELIST');
    expect(whitelisted.recommendedAction).toBe('ALLOW');

    // Now blacklist the source address on the same merchant: blacklist must win
    await scoringService.addListEntry({
      listType: FraudListType.BLACKLIST,
      entityType: FraudListEntityType.ADDRESS,
      entityValue: '0xbadactor',
      reason: 'Known sanctioned address',
    });

    const blacklisted = await scoringService.scoreTransaction({
      transactionId: '33333333-3333-4333-8333-333333333333',
      amount: 50,
      currency: 'USDC',
      merchantId: 'trusted-merchant',
      sourceAddress: '0xBadActor',
    });
    expect(blacklisted.fraudScore).toBe(1);
    expect(blacklisted.listOverride).toBe('BLACKLIST');
    expect(blacklisted.riskLevel).toBe(FraudRiskLevel.CRITICAL);
    expect(blacklisted.recommendedAction).toBe('BLOCK');
  });

  it('flags high-risk transactions for manual review, emits alerts, and learns from feedback', async () => {
    const highRisk = await scoringService.scoreTransaction({
      transactionId: '44444444-4444-4444-8444-444444444444',
      amount: 30000,
      currency: 'XMR',
      merchantId: 'merchant-risky',
      txCountLast1h: 16,
      txCountLast24h: 65,
      avgTransactionAmount: 150,
      stdTransactionAmount: 50,
      ipCountry: 'RU',
      billingCountry: 'US',
      distanceFromLastTxKm: 8000,
      hoursSinceLastTx: 1,
      isNewDevice: true,
      deviceFingerprintSimilarity: 0.1,
      isHeadlessBrowser: true,
      ipReputationScore: 0.05,
      isTor: true,
      accountAgeDays: 1,
      isAccountVerified: false,
      userChargebackRate: 0.25,
    });

    expect(highRisk.requiresManualReview).toBe(true);
    expect(highRisk.reviewStatus).toBe(FraudReviewStatus.PENDING);
    expect(scoringService.getPendingReviews().length).toBe(1);
    expect(scoringService.getRecentAlerts().length).toBe(1);

    const feedbackRes = await scoringService.submitFeedback({
      fraudScoreId: highRisk.scoreId,
      reviewerId: '55555555-5555-4555-8555-555555555555',
      isFraud: true,
      notes: 'Confirmed stolen credentials via issuer report',
    });

    expect(feedbackRes.reviewStatus).toBe(FraudReviewStatus.REJECTED);
    expect(feedbackRes.onlineUpdate.applied).toBe(true);
    expect(scoringService.getPendingReviews().length).toBe(0);

    const analytics = scoringService.getAnalytics();
    expect(analytics.totalScored).toBe(1);
    expect(analytics.feedbackCount).toBe(1);
    expect(analytics.alertsTriggered).toBe(1);
  });

  it('routes traffic deterministically in A/B experiments and tracks variant metrics', async () => {
    await modelService.trainNewVersion({
      version: 'v2.0.0-challenger',
      syntheticSampleCount: 200,
      seed: 77,
      activate: false,
    });

    const exp = adaptiveService.configureExperiment({
      experimentId: 'exp-fraud-v2',
      challengerVersion: 'v2.0.0-challenger',
      challengerTrafficPercent: 50,
    });
    expect(exp.active).toBe(true);

    const variantsSeen = new Set<string>();
    for (let i = 0; i < 40; i++) {
      const res = await scoringService.scoreTransaction({
        transactionId: `tx-ab-${i}`,
        amount: 100 + i * 5,
        currency: 'USDC',
      });
      variantsSeen.add(res.experimentVariant!);
    }

    expect(variantsSeen.has('control')).toBe(true);
    expect(variantsSeen.has('challenger')).toBe(true);

    // Deterministic routing for the same transaction ID
    const r1 = adaptiveService.selectModelForTransaction('tx-deterministic-1');
    const r2 = adaptiveService.selectModelForTransaction('tx-deterministic-1');
    expect(r1).toEqual(r2);
  });

  it('detects concept drift when score distribution shifts sharply and supports batch scoring & controller endpoints', async () => {
    // Score a burst of 40 high-risk transactions to induce PSI distribution drift
    const batch = Array.from({ length: 40 }, (_, i) => ({
      transactionId: `tx-drift-${i}`,
      amount: 40000,
      currency: 'XMR',
      txCountLast1h: 19,
      ipCountry: 'RU',
      billingCountry: 'US',
      distanceFromLastTxKm: 9000,
      hoursSinceLastTx: 1,
      isNewDevice: true,
      isHeadlessBrowser: true,
      ipReputationScore: 0.01,
      isTor: true,
      accountAgeDays: 1,
      isAccountVerified: false,
    }));

    const batchRes = await controller.scoreBatch({ transactions: batch });
    expect(batchRes.results).toHaveLength(40);
    // Throughput check: 40 transactions should complete well under 500ms
    expect(batchRes.totalLatencyMs).toBeLessThan(500);

    const analytics = controller.getAnalytics();
    expect(analytics.driftStatus.psiScore).toBeGreaterThan(0.25);
    expect(analytics.driftStatus.driftDetected).toBe(true);
    expect(analytics.driftStatus.recommendedAction).toBe('RETRAIN');
  });

  it('validates configurable thresholds and exposes controller endpoints cleanly', async () => {
    expect(() =>
      scoringService.updateThresholds({ medium: 0.9, high: 0.5 }),
    ).toThrow();

    const updated = controller.updateThresholds({
      medium: 0.3,
      high: 0.6,
      critical: 0.8,
      manualReview: 0.55,
      blockThreshold: 0.8,
    });
    expect(updated.critical).toBe(0.8);
    expect(controller.listModels().length).toBeGreaterThanOrEqual(1);
  });
});
