import { Injectable } from '@nestjs/common';
import {
  ExtractedFeatures,
  FRAUD_FEATURE_NAMES,
  FraudFeatureName,
  TransactionScoringInput,
} from '../interfaces/ml-fraud.interfaces';

const HIGH_RISK_CURRENCIES = new Set(['XMR', 'ZEC', 'DASH']);
const MEDIUM_RISK_CURRENCIES = new Set(['BTC', 'ETH', 'SOL', 'MATIC']);

@Injectable()
export class FeatureExtractionService {
  /**
   * Extract a normalized, bounded [0, 1] feature vector across transaction,
   * behavioral, geolocation, device, network, and historical signals.
   */
  extract(input: TransactionScoringInput): ExtractedFeatures {
    const amount = Math.max(0, Number(input.amount) || 0);
    const currency = (input.currency || 'USDC').toUpperCase();
    const timestamp = input.timestamp ? new Date(input.timestamp) : new Date();
    const hourUtc = Number.isNaN(timestamp.getTime())
      ? new Date().getUTCHours()
      : timestamp.getUTCHours();

    // 1. Transaction amount & currency risk
    const amountLogNorm = this.clamp01(Math.log10(amount + 1) / 6); // 1M => 1.0
    const baselineAvg =
      input.avgTransactionAmount && input.avgTransactionAmount > 0
        ? input.avgTransactionAmount
        : 250;
    const baselineStd =
      input.stdTransactionAmount && input.stdTransactionAmount > 0
        ? input.stdTransactionAmount
        : Math.max(baselineAvg * 0.5, 50);
    const rawZ = Math.max(0, (amount - baselineAvg) / baselineStd);
    const amountZScore = this.clamp01(rawZ / 6);

    const currencyRisk = HIGH_RISK_CURRENCIES.has(currency)
      ? 0.85
      : MEDIUM_RISK_CURRENCIES.has(currency)
        ? 0.25
        : 0.05;

    // 2. Payment frequency & velocity
    const velocity1h = this.clamp01((input.txCountLast1h ?? 1) / 20);
    const velocity24h = this.clamp01((input.txCountLast24h ?? 1) / 80);

    // 3. Geolocation anomalies & impossible travel
    const ipCountry = input.ipCountry?.trim().toUpperCase();
    const billingCountry = input.billingCountry?.trim().toUpperCase();
    const previousCountry = input.previousCountry?.trim().toUpperCase();
    const countryBillingMismatch =
      ipCountry && billingCountry && ipCountry !== billingCountry ? 0.7 : 0;
    const countryPrevMismatch =
      ipCountry && previousCountry && ipCountry !== previousCountry ? 0.3 : 0;
    const geoMismatch = this.clamp01(countryBillingMismatch + countryPrevMismatch);

    const distanceKm = Math.max(0, input.distanceFromLastTxKm ?? 0);
    const hoursSince = Math.max(0.05, input.hoursSinceLastTx ?? 24);
    const impliedSpeedKmh = distanceKm > 0 ? distanceKm / hoursSince : 0;
    // Commercial flight max ~900 km/h; anything above indicates impossible travel
    const impossibleTravel =
      impliedSpeedKmh <= 250
        ? 0
        : this.clamp01((impliedSpeedKmh - 250) / 1000);

    // 4. Device fingerprint consistency
    const deviceNew = input.isNewDevice ? 1 : 0;
    const similarity =
      input.deviceFingerprintSimilarity !== undefined
        ? this.clamp01(input.deviceFingerprintSimilarity)
        : input.isNewDevice
          ? 0.2
          : 1.0;
    const deviceFingerprintDrift = this.clamp01(1 - similarity);

    // 5. IP address reputation & proxy/VPN/Tor signals
    const ipReputationRisk =
      input.ipReputationScore !== undefined
        ? this.clamp01(1 - this.clamp01(input.ipReputationScore))
        : 0.1;
    let proxyVpnTor = 0;
    if (input.isTor) proxyVpnTor += 0.9;
    if (input.isProxy) proxyVpnTor += 0.55;
    if (input.isVpn) proxyVpnTor += 0.35;
    proxyVpnTor = this.clamp01(proxyVpnTor);

    // 6. Time-of-day deviation
    const unusualHourScore = this.computeHourDeviation(
      hourUtc,
      input.typicalActiveHourUtc,
    );

    // 7. Merchant historical performance
    const merchantFraudRate = this.clamp01(
      (input.merchantHistoricalFraudRate ?? 0.005) * 10,
    );

    // 8. User account age & verification status
    const accountAgeDays = Math.max(0, input.accountAgeDays ?? 180);
    // Exponentially decaying risk for brand-new accounts (< 30 days)
    const accountAgeRisk = this.clamp01(Math.exp(-accountAgeDays / 14));
    const accountUnverified = input.isAccountVerified === false ? 1 : 0;

    // 9. Browser & device automation signals
    let automationSignal = input.userAgentAnomalyScore ?? 0;
    if (input.isHeadlessBrowser) automationSignal = Math.max(automationSignal, 0.9);
    if (input.isEmulator) automationSignal = Math.max(automationSignal, 0.8);
    if (
      input.sessionDurationSeconds !== undefined &&
      input.sessionDurationSeconds < 3
    ) {
      automationSignal = Math.max(automationSignal, 0.7);
    }
    automationSignal = this.clamp01(automationSignal);

    // 10. Network latency & chargeback history
    const expectedLatency = Math.max(10, input.expectedLatencyMs ?? 80);
    const actualLatency = Math.max(0, input.networkLatencyMs ?? expectedLatency);
    const jitter = Math.max(0, input.networkJitterMs ?? 5);
    const latencyRatio = Math.max(0, (actualLatency - expectedLatency) / expectedLatency);
    const networkLatencyAnomaly = this.clamp01(
      latencyRatio * 0.25 + (jitter / 200) * 0.5,
    );

    const chargebackHistoryRate = this.clamp01(
      (input.userChargebackRate ?? 0) * 5,
    );

    const named: Record<FraudFeatureName, number> = {
      amount_log_norm: this.round4(amountLogNorm),
      amount_zscore: this.round4(amountZScore),
      currency_risk: this.round4(currencyRisk),
      velocity_1h_norm: this.round4(velocity1h),
      velocity_24h_norm: this.round4(velocity24h),
      geo_mismatch: this.round4(geoMismatch),
      impossible_travel: this.round4(impossibleTravel),
      device_new: this.round4(deviceNew),
      device_fingerprint_drift: this.round4(deviceFingerprintDrift),
      ip_reputation_risk: this.round4(ipReputationRisk),
      proxy_vpn_tor: this.round4(proxyVpnTor),
      unusual_hour_score: this.round4(unusualHourScore),
      merchant_fraud_rate: this.round4(merchantFraudRate),
      account_age_risk: this.round4(accountAgeRisk),
      account_unverified: this.round4(accountUnverified),
      automation_signal: this.round4(automationSignal),
      network_latency_anomaly: this.round4(networkLatencyAnomaly),
      chargeback_history_rate: this.round4(chargebackHistoryRate),
    };

    const vector = FRAUD_FEATURE_NAMES.map((name) => named[name]);

    return {
      vector,
      named,
      rawSummary: {
        amount,
        currency,
        hourUtc,
        impliedSpeedKmh: Math.round(impliedSpeedKmh * 100) / 100,
      },
    };
  }

  private computeHourDeviation(hourUtc: number, typicalHour?: number): number {
    if (typicalHour !== undefined && typicalHour >= 0 && typicalHour <= 23) {
      const diff = Math.abs(hourUtc - typicalHour);
      const circularDiff = Math.min(diff, 24 - diff); // 0..12
      return this.clamp01(circularDiff / 12);
    }
    // Without a user baseline, treat 01:00–05:00 UTC as mildly elevated risk
    if (hourUtc >= 1 && hourUtc <= 5) {
      return 0.45;
    }
    return 0.1;
  }

  private clamp01(value: number): number {
    if (!Number.isFinite(value)) return 0;
    return Math.max(0, Math.min(1, value));
  }

  private round4(value: number): number {
    return Math.round(value * 10000) / 10000;
  }
}
