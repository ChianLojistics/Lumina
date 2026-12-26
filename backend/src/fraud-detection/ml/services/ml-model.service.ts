import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { FraudModelVersion } from '../../entities/fraud-model-version.entity';
import {
  DecisionStump,
  DecisionTreeNode,
  EnsembleModelArtifact,
  FeatureContribution,
  FRAUD_FEATURE_NAMES,
  FraudExplanation,
  FraudFeatureName,
  LabeledSample,
  ModelEvaluationMetrics,
} from '../interfaces/ml-fraud.interfaces';

const FEATURE_REASONS: Record<FraudFeatureName, { high: string; low: string }> = {
  amount_log_norm: {
    high: 'Unusually large transaction amount',
    low: 'Normal transaction size',
  },
  amount_zscore: {
    high: 'Amount significantly exceeds historical user/merchant baseline',
    low: 'Amount consistent with historical baseline',
  },
  currency_risk: {
    high: 'Higher-risk payment currency selected',
    low: 'Low-risk settlement currency',
  },
  velocity_1h_norm: {
    high: 'High short-term transaction velocity (1h window)',
    low: 'Normal hourly transaction velocity',
  },
  velocity_24h_norm: {
    high: 'Elevated 24-hour transaction volume',
    low: 'Normal daily transaction frequency',
  },
  geo_mismatch: {
    high: 'Geolocation mismatch between IP and billing/prior country',
    low: 'Consistent geolocation signals',
  },
  impossible_travel: {
    high: 'Impossible travel speed detected between consecutive transactions',
    low: 'Geolocation travel speed within normal range',
  },
  device_new: {
    high: 'Unrecognized new device used for payment',
    low: 'Known returning device',
  },
  device_fingerprint_drift: {
    high: 'Significant device fingerprint drift from known profile',
    low: 'Stable device fingerprint',
  },
  ip_reputation_risk: {
    high: 'Poor IP address reputation score',
    low: 'Clean IP address reputation',
  },
  proxy_vpn_tor: {
    high: 'Anonymizing network detected (Tor/Proxy/VPN)',
    low: 'Direct non-anonymized network connection',
  },
  unusual_hour_score: {
    high: 'Transaction initiated outside typical active hours',
    low: 'Transaction initiated within typical active hours',
  },
  merchant_fraud_rate: {
    high: 'Elevated historical fraud rate for merchant',
    low: 'Strong merchant historical fraud profile',
  },
  account_age_risk: {
    high: 'Newly created account with limited history',
    low: 'Established account history',
  },
  account_unverified: {
    high: 'Unverified user account status',
    low: 'Verified account identity',
  },
  automation_signal: {
    high: 'Automated/headless browser or emulator indicators detected',
    low: 'Normal interactive browser/device profile',
  },
  network_latency_anomaly: {
    high: 'Abnormal network latency or jitter pattern',
    low: 'Normal network latency characteristics',
  },
  chargeback_history_rate: {
    high: 'Prior chargeback or dispute history on account',
    low: 'Clean chargeback history',
  },
};

export interface TrainingOptions {
  version?: string;
  description?: string;
  samples?: LabeledSample[];
  syntheticSampleCount?: number;
  learningRate?: number;
  epochs?: number;
  l2Lambda?: number;
  boostingRounds?: number;
  forestSize?: number;
  cvFolds?: number;
  activate?: boolean;
  seed?: number;
}

export interface OnlineUpdateResult {
  applied: boolean;
  reason?: string;
  modelVersion: string;
  onlineUpdateCount: number;
  deltaNorm: number;
}

@Injectable()
export class MlModelService {
  private readonly logger = new Logger(MlModelService.name);
  private readonly models = new Map<string, EnsembleModelArtifact>();
  private activeVersion: string;

  // Guardrails against model-poisoning attacks during online updates
  private readonly maxOnlineGradientNorm = 0.25;
  private readonly maxWeightMagnitude = 6.0;
  private readonly onlineLearningRate = 0.03;

  constructor(
    @InjectRepository(FraudModelVersion)
    private readonly modelVersionRepo?: Repository<FraudModelVersion>,
  ) {
    // Bootstrap cold-start ensemble model trained on deterministic synthetic data
    const initial = this.buildAndTrainEnsemble({
      version: 'v1.0.0-coldstart',
      description: 'Cold-start ensemble model trained on synthetic fraud corpus',
      syntheticSampleCount: 600,
      epochs: 120,
      boostingRounds: 18,
      forestSize: 15,
      cvFolds: 5,
      seed: 42,
    });
    this.models.set(initial.version, initial);
    this.activeVersion = initial.version;
  }

  getActiveModel(): EnsembleModelArtifact {
    return this.models.get(this.activeVersion)!;
  }

  getModelByVersion(version: string): EnsembleModelArtifact {
    const model = this.models.get(version);
    if (!model) {
      throw new NotFoundException(`Fraud ML model version "${version}" not found`);
    }
    return model;
  }

  listModels(): Array<{
    version: string;
    algorithm: string;
    isActive: boolean;
    createdAt: string;
    metrics: ModelEvaluationMetrics;
    onlineUpdateCount: number;
  }> {
    return Array.from(this.models.values()).map((m) => ({
      version: m.version,
      algorithm: m.algorithm,
      isActive: m.version === this.activeVersion,
      createdAt: m.createdAt,
      metrics: m.metrics,
      onlineUpdateCount: m.logistic.onlineUpdateCount,
    }));
  }

  async trainNewVersion(options: TrainingOptions = {}): Promise<EnsembleModelArtifact> {
    const nextNum = this.models.size + 1;
    const version = options.version || `v1.${nextNum}.0-${Date.now()}`;
    const artifact = this.buildAndTrainEnsemble({ ...options, version });

    this.models.set(artifact.version, artifact);
    const shouldActivate = options.activate !== false;
    if (shouldActivate) {
      this.activeVersion = artifact.version;
    }

    await this.persistModelVersion(artifact, shouldActivate, options.description);
    this.logger.log(
      `Trained fraud ML model ${artifact.version} (AUC=${artifact.metrics.aucRoc}, F1=${artifact.metrics.f1Score}, FPR=${artifact.metrics.falsePositiveRate})`,
    );
    return artifact;
  }

  async rollbackToVersion(version: string): Promise<EnsembleModelArtifact> {
    const target = this.getModelByVersion(version);
    this.activeVersion = target.version;

    if (this.modelVersionRepo) {
      try {
        await this.modelVersionRepo.update({}, { is_active: false });
        await this.modelVersionRepo.update({ version }, { is_active: true });
      } catch (err) {
        this.logger.warn(
          `Failed to persist rollback for ${version}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    this.logger.warn(`Rolled back active fraud ML model to ${version}`);
    return target;
  }

  /**
   * Predict fraud probability in [0, 1] and produce exact additive SHAP-style
   * explanations across the ensemble (Logistic Regression + Boosted Stumps + Random Forest).
   */
  predictWithExplanation(
    featureVector: number[],
    version?: string,
  ): { score: number; modelVersion: string; explanation: FraudExplanation } {
    const model = version ? this.getModelByVersion(version) : this.getActiveModel();
    const sanitized = this.sanitizeVector(featureVector, model.featureNames.length);

    const lrProb = this.predictLogistic(model, sanitized);
    const gbmProb = this.predictBoostedStumps(model, sanitized);
    const rfProb = this.predictRandomForest(model, sanitized);

    const { logistic, boosted, forest } = model.ensembleWeights;
    const rawScore = logistic * lrProb + boosted * gbmProb + forest * rfProb;
    const score = this.round4(this.clamp01(rawScore));

    const explanation = this.computeExplanation(
      model,
      sanitized,
      score,
      lrProb,
      gbmProb,
      rfProb,
    );

    return {
      score,
      modelVersion: model.version,
      explanation,
    };
  }

  /**
   * Poisoning-resistant online SGD update on the active model's linear head.
   * Rejects malformed vectors, clips gradient norm, and caps total weight magnitude
   * so adversarial feedback cannot invert or destabilize the classifier.
   */
  applyOnlineUpdate(
    featureVector: number[],
    isFraud: boolean,
    version?: string,
    confidenceWeight: number = 1.0,
  ): OnlineUpdateResult {
    const model = version ? this.getModelByVersion(version) : this.getActiveModel();
    const dim = model.featureNames.length;

    if (!Array.isArray(featureVector) || featureVector.length !== dim) {
      return {
        applied: false,
        reason: 'Invalid feature vector length',
        modelVersion: model.version,
        onlineUpdateCount: model.logistic.onlineUpdateCount,
        deltaNorm: 0,
      };
    }

    if (featureVector.some((v) => !Number.isFinite(v) || v < -0.5 || v > 1.5)) {
      return {
        applied: false,
        reason: 'Out-of-bounds feature values rejected by poisoning guard',
        modelVersion: model.version,
        onlineUpdateCount: model.logistic.onlineUpdateCount,
        deltaNorm: 0,
      };
    }

    const boundedConfidence = Math.max(0.1, Math.min(1.0, confidenceWeight));
    const x = this.sanitizeVector(featureVector, dim);
    const y = isFraud ? 1 : 0;
    const pred = this.predictLogistic(model, x);
    const error = y - pred; // positive if missed fraud, negative if false positive

    // Compute L2-regularized gradient and clip norm to prevent poisoning spikes
    const l2 = 0.01;
    const grad = x.map((xi, i) => error * xi - l2 * model.logistic.weights[i]);
    const gradNorm = Math.sqrt(grad.reduce((sum, g) => sum + g * g, 0));
    const clipScale =
      gradNorm > this.maxOnlineGradientNorm
        ? this.maxOnlineGradientNorm / gradNorm
        : 1.0;

    const lr = this.onlineLearningRate * boundedConfidence;
    let deltaSqSum = 0;

    for (let i = 0; i < dim; i++) {
      const delta = lr * grad[i] * clipScale;
      const updated = Math.max(
        -this.maxWeightMagnitude,
        Math.min(this.maxWeightMagnitude, model.logistic.weights[i] + delta),
      );
      deltaSqSum += (updated - model.logistic.weights[i]) ** 2;
      model.logistic.weights[i] = updated;
    }

    const biasDelta = Math.max(
      -this.maxOnlineGradientNorm * lr,
      Math.min(this.maxOnlineGradientNorm * lr, lr * error * 0.5),
    );
    model.logistic.bias = Math.max(
      -this.maxWeightMagnitude,
      Math.min(this.maxWeightMagnitude, model.logistic.bias + biasDelta),
    );
    model.logistic.onlineUpdateCount += 1;

    return {
      applied: true,
      modelVersion: model.version,
      onlineUpdateCount: model.logistic.onlineUpdateCount,
      deltaNorm: this.round4(Math.sqrt(deltaSqSum)),
    };
  }

  /**
   * Generate a realistic, deterministic synthetic dataset for cold-start training
   * and accuracy validation.
   */
  generateSyntheticDataset(count: number = 600, seed: number = 42): LabeledSample[] {
    const rng = this.createSeededRng(seed);
    const samples: LabeledSample[] = [];
    const dim = FRAUD_FEATURE_NAMES.length;

    // Ground-truth risk weights across all 18 normalized features
    const trueWeights = [
      1.1, // amount_log_norm
      1.8, // amount_zscore
      0.9, // currency_risk
      1.9, // velocity_1h_norm
      1.1, // velocity_24h_norm
      2.1, // geo_mismatch
      2.8, // impossible_travel
      1.2, // device_new
      1.7, // device_fingerprint_drift
      2.4, // ip_reputation_risk
      2.2, // proxy_vpn_tor
      0.7, // unusual_hour_score
      1.5, // merchant_fraud_rate
      1.3, // account_age_risk
      1.4, // account_unverified
      2.5, // automation_signal
      0.9, // network_latency_anomaly
      2.3, // chargeback_history_rate
    ];

    for (let i = 0; i < count; i++) {
      // Roughly 25% fraudulent transactions in balanced training corpus
      const isFraudPattern = i % 4 === 0;
      const features = new Array<number>(dim);

      if (isFraudPattern) {
        for (let j = 0; j < dim; j++) {
          // Fraud samples exhibit elevated risk signals across multiple dimensions
          const base = rng() < 0.45 ? 0.55 + rng() * 0.45 : rng() * 0.35;
          features[j] = this.round4(this.clamp01(base));
        }
        // Guarantee strong multi-factor fraud signature on key indicators
        features[5] = this.round4(0.5 + rng() * 0.5); // geo_mismatch
        features[9] = this.round4(0.55 + rng() * 0.45); // ip_reputation_risk
        features[3] = this.round4(0.45 + rng() * 0.55); // velocity_1h_norm
      } else {
        for (let j = 0; j < dim; j++) {
          const base = rng() < 0.08 ? 0.25 + rng() * 0.25 : rng() * 0.18;
          features[j] = this.round4(this.clamp01(base));
        }
        features[6] = 0; // no impossible travel
        features[15] = this.round4(rng() * 0.08); // low automation
      }

      let linear = -4.2;
      for (let j = 0; j < dim; j++) {
        linear += trueWeights[j] * features[j];
      }
      // Small zero-mean noise for realistic boundary
      const prob = this.sigmoid(linear + (rng() - 0.5) * 0.35);
      const label: 0 | 1 = prob >= 0.5 ? 1 : 0;
      samples.push({ features, label });
    }

    return samples;
  }

  evaluateDataset(
    samples: LabeledSample[],
    version?: string,
    threshold: number = 0.5,
  ): ModelEvaluationMetrics {
    const model = version ? this.getModelByVersion(version) : this.getActiveModel();
    return this.computeMetricsForArtifact(model, samples, threshold);
  }

  private buildAndTrainEnsemble(
    options: TrainingOptions & { version: string },
  ): EnsembleModelArtifact {
    const seed = options.seed ?? 42;
    const samples =
      options.samples && options.samples.length >= 10
        ? options.samples
        : this.generateSyntheticDataset(options.syntheticSampleCount ?? 600, seed);

    const dim = FRAUD_FEATURE_NAMES.length;
    const featureMeans = new Array<number>(dim).fill(0);
    for (const s of samples) {
      for (let j = 0; j < dim; j++) {
        featureMeans[j] += s.features[j] ?? 0;
      }
    }
    for (let j = 0; j < dim; j++) {
      featureMeans[j] = this.round4(featureMeans[j] / samples.length);
    }

    const logistic = this.trainLogisticRegression(
      samples,
      dim,
      options.learningRate ?? 0.25,
      options.epochs ?? 120,
      options.l2Lambda ?? 0.01,
    );

    const boostedStumps = this.trainBoostedStumps(
      samples,
      dim,
      options.boostingRounds ?? 18,
      0.3,
    );

    const randomForest = this.trainRandomForest(
      samples,
      dim,
      options.forestSize ?? 15,
      seed + 7,
    );

    const artifact: EnsembleModelArtifact = {
      version: options.version,
      algorithm: 'ensemble_lr_gbstumps_rf',
      createdAt: new Date().toISOString(),
      featureNames: FRAUD_FEATURE_NAMES,
      featureMeans,
      logistic: {
        weights: logistic.weights,
        bias: logistic.bias,
        onlineUpdateCount: 0,
      },
      boostedStumps,
      randomForest,
      ensembleWeights: {
        logistic: 0.45,
        boosted: 0.35,
        forest: 0.2,
      },
      metrics: {
        accuracy: 0,
        precision: 0,
        recall: 0,
        f1Score: 0,
        falsePositiveRate: 0,
        aucRoc: 0,
        sampleCount: samples.length,
        crossValidationFolds: options.cvFolds ?? 5,
      },
    };

    artifact.metrics = this.crossValidate(
      samples,
      dim,
      options.cvFolds ?? 5,
      artifact,
    );

    return artifact;
  }

  private trainLogisticRegression(
    samples: LabeledSample[],
    dim: number,
    learningRate: number,
    epochs: number,
    l2Lambda: number,
  ): { weights: number[]; bias: number } {
    const weights = new Array<number>(dim).fill(0);
    let bias = -1.0;
    const n = samples.length;

    for (let epoch = 0; epoch < epochs; epoch++) {
      const gradW = new Array<number>(dim).fill(0);
      let gradB = 0;

      for (const sample of samples) {
        let z = bias;
        for (let j = 0; j < dim; j++) {
          z += weights[j] * sample.features[j];
        }
        const pred = this.sigmoid(z);
        const diff = pred - sample.label;
        gradB += diff;
        for (let j = 0; j < dim; j++) {
          gradW[j] += diff * sample.features[j];
        }
      }

      for (let j = 0; j < dim; j++) {
        weights[j] -= learningRate * (gradW[j] / n + l2Lambda * weights[j]);
      }
      bias -= learningRate * (gradB / n);
    }

    return {
      weights: weights.map((w) => this.round4(w)),
      bias: this.round4(bias),
    };
  }

  private trainBoostedStumps(
    samples: LabeledSample[],
    dim: number,
    rounds: number,
    learningRate: number,
  ): { baseLogOdds: number; learningRate: number; stumps: DecisionStump[] } {
    const n = samples.length;
    const positives = samples.filter((s) => s.label === 1).length;
    const posRate = Math.max(0.01, Math.min(0.99, positives / Math.max(1, n)));
    const baseLogOdds = Math.log(posRate / (1 - posRate));

    const rawPreds = new Array<number>(n).fill(baseLogOdds);
    const stumps: DecisionStump[] = [];
    const candidateThresholds = [0.2, 0.4, 0.6, 0.8];

    for (let r = 0; r < rounds; r++) {
      const residuals = samples.map((s, idx) => s.label - this.sigmoid(rawPreds[idx]));
      let bestLoss = Infinity;
      let bestStump: DecisionStump = {
        featureIndex: 0,
        threshold: 0.5,
        leftValue: 0,
        rightValue: 0,
        weight: 1,
      };

      for (let f = 0; f < dim; f++) {
        for (const threshold of candidateThresholds) {
          let leftSum = 0;
          let leftCount = 0;
          let rightSum = 0;
          let rightCount = 0;

          for (let i = 0; i < n; i++) {
            if (samples[i].features[f] <= threshold) {
              leftSum += residuals[i];
              leftCount++;
            } else {
              rightSum += residuals[i];
              rightCount++;
            }
          }

          if (leftCount === 0 || rightCount === 0) continue;
          const leftVal = leftSum / leftCount;
          const rightVal = rightSum / rightCount;

          let loss = 0;
          for (let i = 0; i < n; i++) {
            const pred = samples[i].features[f] <= threshold ? leftVal : rightVal;
            const err = residuals[i] - pred;
            loss += err * err;
          }

          if (loss < bestLoss) {
            bestLoss = loss;
            bestStump = {
              featureIndex: f,
              threshold,
              leftValue: this.round4(leftVal * 4),
              rightValue: this.round4(rightVal * 4),
              weight: 1,
            };
          }
        }
      }

      stumps.push(bestStump);
      for (let i = 0; i < n; i++) {
        const update =
          samples[i].features[bestStump.featureIndex] <= bestStump.threshold
            ? bestStump.leftValue
            : bestStump.rightValue;
        rawPreds[i] += learningRate * update;
      }
    }

    return {
      baseLogOdds: this.round4(baseLogOdds),
      learningRate,
      stumps,
    };
  }

  private trainRandomForest(
    samples: LabeledSample[],
    dim: number,
    treeCount: number,
    seed: number,
  ): { trees: DecisionTreeNode[] } {
    const rng = this.createSeededRng(seed);
    const trees: DecisionTreeNode[] = [];
    const n = samples.length;
    const featureSubsetSize = Math.max(3, Math.floor(Math.sqrt(dim)));

    for (let t = 0; t < treeCount; t++) {
      const bootstrap: LabeledSample[] = [];
      for (let i = 0; i < n; i++) {
        bootstrap.push(samples[Math.floor(rng() * n)]);
      }
      trees.push(this.buildTree(bootstrap, dim, featureSubsetSize, 0, 2, rng));
    }

    return { trees };
  }

  private buildTree(
    samples: LabeledSample[],
    dim: number,
    featureSubsetSize: number,
    depth: number,
    maxDepth: number,
    rng: () => number,
  ): DecisionTreeNode {
    const posRate =
      samples.reduce((acc, s) => acc + s.label, 0) / Math.max(1, samples.length);

    if (depth >= maxDepth || samples.length < 10 || posRate === 0 || posRate === 1) {
      return { isLeaf: true, value: this.round4(posRate) };
    }

    // Random feature subset
    const featureIndices: number[] = [];
    while (featureIndices.length < featureSubsetSize) {
      const candidate = Math.floor(rng() * dim);
      if (!featureIndices.includes(candidate)) {
        featureIndices.push(candidate);
      }
    }

    let bestGini = Infinity;
    let bestFeature = featureIndices[0];
    let bestThreshold = 0.5;
    let bestLeft: LabeledSample[] = [];
    let bestRight: LabeledSample[] = [];

    for (const f of featureIndices) {
      for (const threshold of [0.25, 0.5, 0.75]) {
        const left: LabeledSample[] = [];
        const right: LabeledSample[] = [];
        for (const s of samples) {
          if (s.features[f] <= threshold) left.push(s);
          else right.push(s);
        }
        if (left.length === 0 || right.length === 0) continue;

        const gini =
          (left.length / samples.length) * this.giniImpurity(left) +
          (right.length / samples.length) * this.giniImpurity(right);

        if (gini < bestGini) {
          bestGini = gini;
          bestFeature = f;
          bestThreshold = threshold;
          bestLeft = left;
          bestRight = right;
        }
      }
    }

    if (bestLeft.length === 0 || bestRight.length === 0) {
      return { isLeaf: true, value: this.round4(posRate) };
    }

    return {
      isLeaf: false,
      featureIndex: bestFeature,
      threshold: bestThreshold,
      left: this.buildTree(bestLeft, dim, featureSubsetSize, depth + 1, maxDepth, rng),
      right: this.buildTree(bestRight, dim, featureSubsetSize, depth + 1, maxDepth, rng),
    };
  }

  private giniImpurity(samples: LabeledSample[]): number {
    const p =
      samples.reduce((sum, s) => sum + s.label, 0) / Math.max(1, samples.length);
    return 1 - p * p - (1 - p) * (1 - p);
  }

  private crossValidate(
    samples: LabeledSample[],
    dim: number,
    folds: number,
    fullArtifact: EnsembleModelArtifact,
  ): ModelEvaluationMetrics {
    const safeFolds = Math.max(2, Math.min(folds, Math.floor(samples.length / 5)));
    const predictions: Array<{ score: number; label: 0 | 1 }> = [];

    for (let fold = 0; fold < safeFolds; fold++) {
      const train: LabeledSample[] = [];
      const val: LabeledSample[] = [];

      samples.forEach((s, idx) => {
        if (idx % safeFolds === fold) val.push(s);
        else train.push(s);
      });

      if (train.length < 5 || val.length === 0) continue;
      const lr = this.trainLogisticRegression(train, dim, 0.25, 80, 0.01);
      const gb = this.trainBoostedStumps(train, dim, 12, 0.3);
      const rf = this.trainRandomForest(train, dim, 9, 100 + fold);

      const foldArtifact: EnsembleModelArtifact = {
        ...fullArtifact,
        logistic: { ...lr, onlineUpdateCount: 0 },
        boostedStumps: gb,
        randomForest: rf,
      };

      for (const sample of val) {
        const s =
          foldArtifact.ensembleWeights.logistic *
            this.predictLogistic(foldArtifact, sample.features) +
          foldArtifact.ensembleWeights.boosted *
            this.predictBoostedStumps(foldArtifact, sample.features) +
          foldArtifact.ensembleWeights.forest *
            this.predictRandomForest(foldArtifact, sample.features);
        predictions.push({ score: s, label: sample.label });
      }
    }

    return this.computeMetricsFromPredictions(predictions, 0.5, safeFolds);
  }

  private computeMetricsForArtifact(
    model: EnsembleModelArtifact,
    samples: LabeledSample[],
    threshold: number,
  ): ModelEvaluationMetrics {
    const predictions = samples.map((sample) => {
      const s =
        model.ensembleWeights.logistic *
          this.predictLogistic(model, sample.features) +
        model.ensembleWeights.boosted *
          this.predictBoostedStumps(model, sample.features) +
        model.ensembleWeights.forest *
          this.predictRandomForest(model, sample.features);
      return { score: s, label: sample.label };
    });
    return this.computeMetricsFromPredictions(predictions, threshold);
  }

  private computeMetricsFromPredictions(
    predictions: Array<{ score: number; label: 0 | 1 }>,
    threshold: number,
    cvFolds?: number,
  ): ModelEvaluationMetrics {
    let tp = 0;
    let fp = 0;
    let tn = 0;
    let fn = 0;

    for (const p of predictions) {
      const predicted = p.score >= threshold ? 1 : 0;
      if (predicted === 1 && p.label === 1) tp++;
      else if (predicted === 1 && p.label === 0) fp++;
      else if (predicted === 0 && p.label === 0) tn++;
      else fn++;
    }

    const total = Math.max(1, predictions.length);
    const accuracy = (tp + tn) / total;
    const precision = tp + fp > 0 ? tp / (tp + fp) : 1;
    const recall = tp + fn > 0 ? tp / (tp + fn) : 1;
    const f1Score =
      precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
    const falsePositiveRate = fp + tn > 0 ? fp / (fp + tn) : 0;
    const aucRoc = this.computeAucRoc(predictions);

    return {
      accuracy: this.round4(accuracy),
      precision: this.round4(precision),
      recall: this.round4(recall),
      f1Score: this.round4(f1Score),
      falsePositiveRate: this.round4(falsePositiveRate),
      aucRoc: this.round4(aucRoc),
      sampleCount: predictions.length,
      crossValidationFolds: cvFolds,
    };
  }

  private computeAucRoc(
    predictions: Array<{ score: number; label: 0 | 1 }>,
  ): number {
    const positives = predictions.filter((p) => p.label === 1);
    const negatives = predictions.filter((p) => p.label === 0);
    if (positives.length === 0 || negatives.length === 0) return 1;

    let wins = 0;
    for (const pos of positives) {
      for (const neg of negatives) {
        if (pos.score > neg.score) wins += 1;
        else if (pos.score === neg.score) wins += 0.5;
      }
    }
    return wins / (positives.length * negatives.length);
  }

  private predictLogistic(model: EnsembleModelArtifact, x: number[]): number {
    let z = model.logistic.bias;
    for (let i = 0; i < model.logistic.weights.length; i++) {
      z += model.logistic.weights[i] * x[i];
    }
    return this.sigmoid(z);
  }

  private predictBoostedStumps(model: EnsembleModelArtifact, x: number[]): number {
    let logOdds = model.boostedStumps.baseLogOdds;
    const lr = model.boostedStumps.learningRate;
    for (const stump of model.boostedStumps.stumps) {
      const val =
        x[stump.featureIndex] <= stump.threshold
          ? stump.leftValue
          : stump.rightValue;
      logOdds += lr * stump.weight * val;
    }
    return this.sigmoid(logOdds);
  }

  private predictRandomForest(model: EnsembleModelArtifact, x: number[]): number {
    const trees = model.randomForest.trees;
    if (trees.length === 0) return 0.5;
    let sum = 0;
    for (const tree of trees) {
      sum += this.evaluateTree(tree, x);
    }
    return sum / trees.length;
  }

  private evaluateTree(node: DecisionTreeNode, x: number[]): number {
    if (node.isLeaf || node.featureIndex === undefined || node.threshold === undefined) {
      return node.value ?? 0.5;
    }
    return x[node.featureIndex] <= node.threshold
      ? this.evaluateTree(node.left!, x)
      : this.evaluateTree(node.right!, x);
  }

  /**
   * Computes additive SHAP-style feature attributions relative to the training
   * feature baseline so contributors sum to (predictedScore - baseScore).
   */
  private computeExplanation(
    model: EnsembleModelArtifact,
    x: number[],
    predictedScore: number,
    lrProb: number,
    gbmProb: number,
    rfProb: number,
  ): FraudExplanation {
    const baseline = model.featureMeans;
    const baseLr = this.predictLogistic(model, baseline);
    const baseGbm = this.predictBoostedStumps(model, baseline);
    const baseRf = this.predictRandomForest(model, baseline);
    const baseScore = this.round4(
      model.ensembleWeights.logistic * baseLr +
        model.ensembleWeights.boosted * baseGbm +
        model.ensembleWeights.forest * baseRf,
    );

    // Exact linear log-odds attribution + marginal occlusion attribution for trees
    const rawAttributions = model.featureNames.map((_, idx) => {
      const linearDelta = model.logistic.weights[idx] * (x[idx] - baseline[idx]);
      const perturbed = x.slice();
      perturbed[idx] = baseline[idx];
      const gbmDelta = gbmProb - this.predictBoostedStumps(model, perturbed);
      const rfDelta = rfProb - this.predictRandomForest(model, perturbed);

      return (
        model.ensembleWeights.logistic * (linearDelta * 0.25) +
        model.ensembleWeights.boosted * gbmDelta +
        model.ensembleWeights.forest * rfDelta
      );
    });

    // Efficiency normalization so attributions sum cleanly to (predictedScore - baseScore)
    const rawSum = rawAttributions.reduce((acc, v) => acc + v, 0);
    const targetDelta = predictedScore - baseScore;
    const scale =
      Math.abs(rawSum) > 1e-6 ? targetDelta / rawSum : 0;

    const contributions: FeatureContribution[] = model.featureNames.map(
      (feature, idx) => {
        const contribution = this.round4(
          Math.abs(rawSum) > 1e-6 ? rawAttributions[idx] * scale : 0,
        );
        const direction: FeatureContribution['direction'] =
          contribution > 0.005
            ? 'increases_risk'
            : contribution < -0.005
              ? 'decreases_risk'
              : 'neutral';
        const reason =
          direction === 'increases_risk'
            ? FEATURE_REASONS[feature].high
            : FEATURE_REASONS[feature].low;

        return {
          feature,
          value: this.round4(x[idx]),
          contribution,
          direction,
          reason,
        };
      },
    );

    const topContributors = contributions
      .sort((a, b) => Math.abs(b.contribution) - Math.abs(a.contribution))
      .slice(0, 5);

    const riskFactors = topContributors
      .filter((c) => c.direction === 'increases_risk')
      .slice(0, 3)
      .map((c) => c.reason);

    const summary =
      riskFactors.length > 0
        ? `Primary risk drivers: ${riskFactors.join('; ')}`
        : 'Transaction aligns with expected low-risk baseline behavior';

    return {
      method: 'additive_shap_ensemble',
      baseScore,
      predictedScore,
      modelBreakdown: {
        logisticRegression: this.round4(lrProb),
        gradientBoostedTrees: this.round4(gbmProb),
        randomForest: this.round4(rfProb),
      },
      topContributors,
      summary,
    };
  }

  private async persistModelVersion(
    artifact: EnsembleModelArtifact,
    isActive: boolean,
    description?: string,
  ): Promise<void> {
    if (!this.modelVersionRepo) return;
    try {
      if (isActive) {
        await this.modelVersionRepo.update({}, { is_active: false });
      }
      const entity = this.modelVersionRepo.create({
        version: artifact.version,
        algorithm: artifact.algorithm,
        artifact: artifact as any,
        metrics: artifact.metrics as any,
        is_active: isActive,
        description: description || `Trained ${artifact.algorithm}`,
      });
      await this.modelVersionRepo.save(entity);
    } catch (err) {
      this.logger.warn(
        `Could not persist fraud model version ${artifact.version}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private sanitizeVector(vec: number[], expectedLen: number): number[] {
    const out = new Array<number>(expectedLen).fill(0);
    for (let i = 0; i < expectedLen; i++) {
      const val = vec[i];
      out[i] = Number.isFinite(val) ? this.clamp01(val) : 0;
    }
    return out;
  }

  private sigmoid(z: number): number {
    const clamped = Math.max(-30, Math.min(30, z));
    return 1 / (1 + Math.exp(-clamped));
  }

  private clamp01(v: number): number {
    return Math.max(0, Math.min(1, v));
  }

  private round4(v: number): number {
    return Math.round(v * 10000) / 10000;
  }

  private createSeededRng(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (1664525 * state + 1013904223) >>> 0;
      return state / 4294967296;
    };
  }
}
