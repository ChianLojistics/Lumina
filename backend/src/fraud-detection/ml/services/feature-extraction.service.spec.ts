import { FeatureExtractionService } from './feature-extraction.service';
import { FRAUD_FEATURE_NAMES } from '../interfaces/ml-fraud.interfaces';

describe('FeatureExtractionService', () => {
  let service: FeatureExtractionService;

  beforeEach(() => {
    service = new FeatureExtractionService();
  });

  it('extracts a bounded [0, 1] vector matching FRAUD_FEATURE_NAMES for normal transactions', () => {
    const result = service.extract({
      transactionId: 'tx-normal-1',
      amount: 120,
      currency: 'USDC',
      timestamp: '2026-10-01T14:00:00.000Z',
      typicalActiveHourUtc: 14,
      txCountLast1h: 1,
      txCountLast24h: 3,
      avgTransactionAmount: 150,
      stdTransactionAmount: 50,
      ipCountry: 'US',
      billingCountry: 'US',
      previousCountry: 'US',
      distanceFromLastTxKm: 5,
      hoursSinceLastTx: 12,
      isNewDevice: false,
      deviceFingerprintSimilarity: 0.98,
      ipReputationScore: 0.95,
      accountAgeDays: 365,
      isAccountVerified: true,
      merchantHistoricalFraudRate: 0.002,
      userChargebackRate: 0,
      networkLatencyMs: 75,
      expectedLatencyMs: 80,
      networkJitterMs: 5,
    });

    expect(result.vector).toHaveLength(FRAUD_FEATURE_NAMES.length);
    for (const val of result.vector) {
      expect(val).toBeGreaterThanOrEqual(0);
      expect(val).toBeLessThanOrEqual(1);
    }
    expect(result.named.geo_mismatch).toBe(0);
    expect(result.named.impossible_travel).toBe(0);
    expect(result.named.device_new).toBe(0);
    expect(result.named.proxy_vpn_tor).toBe(0);
    expect(result.named.automation_signal).toBe(0);
    expect(result.named.account_unverified).toBe(0);
  });

  it('captures high-risk signals including impossible travel, Tor/proxy, automation, and geo mismatch', () => {
    const result = service.extract({
      transactionId: 'tx-fraud-1',
      amount: 50000,
      currency: 'XMR',
      timestamp: '2026-10-01T03:00:00.000Z',
      typicalActiveHourUtc: 15,
      txCountLast1h: 18,
      txCountLast24h: 75,
      avgTransactionAmount: 200,
      stdTransactionAmount: 50,
      ipCountry: 'RU',
      billingCountry: 'US',
      previousCountry: 'GB',
      distanceFromLastTxKm: 5000,
      hoursSinceLastTx: 1,
      isNewDevice: true,
      deviceFingerprintSimilarity: 0.1,
      isHeadlessBrowser: true,
      ipReputationScore: 0.05,
      isTor: true,
      isProxy: true,
      accountAgeDays: 1,
      isAccountVerified: false,
      merchantHistoricalFraudRate: 0.08,
      userChargebackRate: 0.2,
      networkLatencyMs: 900,
      expectedLatencyMs: 80,
      networkJitterMs: 180,
      sessionDurationSeconds: 1,
    });

    expect(result.named.amount_zscore).toBe(1);
    expect(result.named.currency_risk).toBeGreaterThan(0.8);
    expect(result.named.geo_mismatch).toBe(1);
    expect(result.named.impossible_travel).toBe(1);
    expect(result.rawSummary.impliedSpeedKmh).toBe(5000);
    expect(result.named.device_new).toBe(1);
    expect(result.named.device_fingerprint_drift).toBe(0.9);
    expect(result.named.proxy_vpn_tor).toBe(1);
    expect(result.named.ip_reputation_risk).toBe(0.95);
    expect(result.named.unusual_hour_score).toBe(1);
    expect(result.named.account_age_risk).toBeGreaterThan(0.9);
    expect(result.named.account_unverified).toBe(1);
    expect(result.named.automation_signal).toBe(0.9);
    expect(result.named.chargeback_history_rate).toBe(1);
  });

  it('handles missing optional fields and invalid dates gracefully', () => {
    const result = service.extract({
      transactionId: 'tx-minimal',
      amount: -50,
      currency: 'USDC',
      timestamp: 'not-a-date',
    });

    expect(result.vector).toHaveLength(FRAUD_FEATURE_NAMES.length);
    expect(result.rawSummary.amount).toBe(0);
    expect(result.vector.every((v) => Number.isFinite(v) && v >= 0 && v <= 1)).toBe(
      true,
    );
  });
});
