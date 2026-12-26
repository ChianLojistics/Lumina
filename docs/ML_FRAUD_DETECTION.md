# Advanced ML-Based Fraud Detection System

Lumina's ML Fraud Detection module extends `backend/src/fraud-detection` with real-time machine learning inference, explainable AI (SHAP-style additive feature attributions), adaptive online learning, concept drift detection, A/B testing, whitelist/blacklist management, and manual review workflows.

## Architecture

1. **Feature Extraction (`FeatureExtractionService`)**
   Normalizes 18 bounded `[0, 1]` signals across 10 domains:
   - Transaction amount (log-normalized & z-score vs. user/merchant baseline) and currency risk
   - Short-term (`1h`) and daily (`24h`) payment velocity
   - Geolocation country mismatches and impossible travel speed (`distance / hoursSinceLastTx`)
   - Device novelty and fingerprint drift
   - IP reputation and anonymizing networks (Tor / Proxy / VPN)
   - Time-of-day deviation against user's typical active UTC hour
   - Merchant historical fraud rate
   - User account age decay and verification status
   - Headless browser / emulator / ultra-short session automation signals
   - Network latency/jitter anomalies and user chargeback history

2. **Ensemble ML Model & Explainability (`MlModelService`)**
   - **Ensemble**: Combines L2-regularized Logistic Regression (`0.45`), Gradient Boosted Decision Stumps (`0.35`), and a bagged Random Forest (`0.20`).
   - **Cold Start**: Bootstraps `v1.0.0-coldstart` on a deterministic synthetic fraud corpus with k-fold cross-validation (`AUC-ROC`, precision, recall, F1, false positive rate).
   - **Explainability**: Computes efficiency-normalized additive SHAP-style feature attributions relative to the training baseline, returning the top 5 contributors and human-readable risk drivers.
   - **Versioning & Rollback**: Persists model artifacts in `fraud_model_versions` and supports instant rollback to any prior version.
   - **Poisoning Resistance**: Validates feature bounds, clips online SGD gradients, caps maximum weight magnitude, and rate-limits reviewer feedback velocity.

3. **Adaptive Learning & A/B Testing (`AdaptiveLearningService`)**
   - Ingests manual review feedback into the active model's linear head.
   - Monitors **Population Stability Index (PSI)** and rolling feedback error rate to detect concept drift and trigger automatic retraining.
   - Deterministically routes transactions across control and challenger model versions using SHA-256 bucketing on `transactionId`.

4. **Real-Time Scoring Service (`MlFraudScoringService`)**
   - Sub-50ms real-time scoring with LRU caching (`60s` TTL) and batch scoring support.
   - Whitelist and blacklist overrides (`BLACKLIST` takes precedence over `WHITELIST`).
   - Configurable risk thresholds (`medium`, `high`, `critical`, `manualReview`, `blockThreshold`).
   - Automatic high-risk alerting and manual review queue tracking.

## Database Schema

- `fraud_scores`: Stores transaction scores (`DECIMAL(5,4)`), `risk_level`, `model_version`, `features` (`JSONB`), `explanation` (`JSONB`), `experiment_variant`, and `review_status`.
- `fraud_feedback`: Audit trail of manual review decisions (`fraud_score_id`, `reviewer_id`, `is_fraud`, `notes`).
- `fraud_list_entries`: Active whitelist and blacklist entries for merchants, addresses, IPs, users, and devices.
- `fraud_model_versions`: Versioned model artifacts, evaluation metrics, and active model flag.

## API Endpoints (`/api/fraud`)

| Method | Endpoint | Description |
| --- | --- | --- |
| `POST` | `/api/fraud/score` | Score a single transaction in real time with explanation |
| `POST` | `/api/fraud/score/batch` | Batch score multiple transactions |
| `POST` | `/api/fraud/feedback` | Submit manual review feedback and update adaptive model |
| `GET` | `/api/fraud/analytics` | Fraud detection metrics, latency percentiles, drift, and A/B stats |
| `POST` | `/api/fraud/whitelist` | Add trusted merchant/address/IP/user/device |
| `GET` | `/api/fraud/whitelist` | List active whitelist entries |
| `DELETE` | `/api/fraud/whitelist/:id` | Deactivate whitelist entry |
| `POST` | `/api/fraud/blacklist` | Block fraudulent merchant/address/IP/user/device |
| `GET` | `/api/fraud/blacklist` | List active blacklist entries |
| `DELETE` | `/api/fraud/blacklist/:id` | Deactivate blacklist entry |
| `GET` | `/api/fraud/reviews` | List flagged transactions pending manual review |
| `GET` | `/api/fraud/alerts` | List recent high-risk fraud alerts |
| `GET` | `/api/fraud/models` | List registered model versions and CV metrics |
| `POST` | `/api/fraud/models/train` | Train and register a new ensemble model version |
| `POST` | `/api/fraud/models/:version/rollback` | Roll back active model to a previous version |
| `GET` | `/api/fraud/experiments` | View active A/B experiment and variant metrics |
| `POST` | `/api/fraud/experiments` | Configure A/B test traffic split |
| `GET` / `PUT` | `/api/fraud/thresholds` | Read or update risk classification thresholds |
