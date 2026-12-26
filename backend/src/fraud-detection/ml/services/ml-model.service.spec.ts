import { MlModelService } from './ml-model.service';
import { FeatureExtractionService } from './feature-extraction.service';
import { FRAUD_FEATURE_NAMES } from '../interfaces/ml-fraud.interfaces';

describe('MlModelService', () => {
  let modelService: MlModelService;
  let extractor: FeatureExtractionService;

  beforeEach(() => {
    modelService = new MlModelService();
    extractor = new FeatureExtractionService();
  });

  it('bootstraps a cold-start ensemble model with high accuracy and low FPR', () => {
    const active = modelService.getActiveModel();
    expect(active.version).toBe('v1.0.0-coldstart');
    expect(active.metrics.aucRoc).toBeGreaterThan(0.95);
    expect(active.metrics.recall).toBeGreaterThan(0.9);
    expect(active.metrics.falsePositiveRate).toBeLessThan(0.05);

    // Validate on a fresh unseen synthetic holdout set
    const holdout = modelService.generateSyntheticDataset(400, 999);
    const evalMetrics = modelService.evaluateDataset(holdout);
    expect(evalMetrics.accuracy).toBeGreaterThan(0.92);
    expect(evalMetrics.aucRoc).toBeGreaterThan(0.95);
  });

  it('separates clearly legitimate transactions from clearly fraudulent ones and provides SHAP explanations', () => {
    const legit = extractor.extract({
      transactionId: 'tx-legit',
      amount: 85,
      currency: 'USDC',
      timestamp: '2026-10-01T15:00:00.000Z',
      typicalActiveHourUtc: 15,
      txCountLast1h: 1,
      txCountLast24h: 2,
      ipCountry: 'US',
      billingCountry: 'US',
      isNewDevice: false,
      deviceFingerprintSimilarity: 0.99,
      ipReputationScore: 0.98,
      accountAgeDays: 400,
      isAccountVerified: true,
    });

    const fraud = extractor.extract({
      transactionId: 'tx-fraud',
      amount: 45000,
      currency: 'XMR',
      timestamp: '2026-10-01T03:00:00.000Z',
      typicalActiveHourUtc: 15,
      txCountLast1h: 18,
      txCountLast24h: 70,
      avgTransactionAmount: 200,
      stdTransactionAmount: 40,
      ipCountry: 'KP',
      billingCountry: 'US',
      previousCountry: 'GB',
      distanceFromLastTxKm: 9000,
      hoursSinceLastTx: 1,
      isNewDevice: true,
      deviceFingerprintSimilarity: 0.05,
      isHeadlessBrowser: true,
      ipReputationScore: 0.02,
      isTor: true,
      isProxy: true,
      accountAgeDays: 1,
      isAccountVerified: false,
      merchantHistoricalFraudRate: 0.09,
      userChargebackRate: 0.25,
    });

    const legitPred = modelService.predictWithExplanation(legit.vector);
    const fraudPred = modelService.predictWithExplanation(fraud.vector);

    expect(legitPred.score).toBeLessThan(0.25);
    expect(fraudPred.score).toBeGreaterThan(0.8);
    expect(fraudPred.explanation.method).toBe('additive_shap_ensemble');
    expect(fraudPred.explanation.topContributors.length).toBeGreaterThan(0);
    expect(fraudPred.explanation.summary).toContain('Primary risk drivers');
  });

  it('supports training new versions and rolling back to previous versions', async () => {
    const trained = await modelService.trainNewVersion({
      version: 'v2.0.0-test',
      syntheticSampleCount: 250,
      seed: 123,
      activate: true,
    });

    expect(modelService.getActiveModel().version).toBe('v2.0.0-test');
    expect(trained.metrics.sampleCount).toBe(250);
    expect(modelService.listModels().map((m) => m.version)).toContain('v2.0.0-test');

    await modelService.rollbackToVersion('v1.0.0-coldstart');
    expect(modelService.getActiveModel().version).toBe('v1.0.0-coldstart');
  });

  it('resists model poisoning attacks via bounds validation and gradient clipping', () => {
    // Reject malformed length
    const badLen = modelService.applyOnlineUpdate([0.1, 0.2], true);
    expect(badLen.applied).toBe(false);

    // Reject out-of-bounds poisoning vector
    const extremeVec = new Array(FRAUD_FEATURE_NAMES.length).fill(9999);
    const rejected = modelService.applyOnlineUpdate(extremeVec, true);
    expect(rejected.applied).toBe(false);
    expect(rejected.reason).toContain('poisoning guard');

    // Repeated valid adversarial updates remain bounded by gradient clip & weight cap
    const validVec = new Array(FRAUD_FEATURE_NAMES.length).fill(1);
    for (let i = 0; i < 20; i++) {
      const res = modelService.applyOnlineUpdate(validVec, false);
      expect(res.applied).toBe(true);
      expect(res.deltaNorm).toBeLessThanOrEqual(0.01);
    }

    const active = modelService.getActiveModel();
    expect(active.logistic.weights.every((w) => Math.abs(w) <= 6.0)).toBe(true);
  });
});
