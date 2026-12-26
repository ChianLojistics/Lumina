import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { FraudRule } from './entities/fraud-rule.entity';
import { RuleVersion } from './entities/rule-version.entity';
import { RuleEvaluation } from './entities/rule-evaluation.entity';
import { RuleAnalytics } from './entities/rule-analytics.entity';
import { FraudScore } from './entities/fraud-score.entity';
import { FraudFeedback } from './entities/fraud-feedback.entity';
import { FraudListEntry } from './entities/fraud-list-entry.entity';
import { FraudModelVersion } from './entities/fraud-model-version.entity';
import { RulesEngineService } from './services/rules-engine.service';
import { RuleManagementService } from './services/rule-management.service';
import { RuleTestingService } from './services/rule-testing.service';
import { FraudDetectionService } from './services/fraud-detection.service';
import { FraudDetectionController } from './controllers/fraud-detection.controller';
import { FeatureExtractionService } from './ml/services/feature-extraction.service';
import { MlModelService } from './ml/services/ml-model.service';
import { AdaptiveLearningService } from './ml/services/adaptive-learning.service';
import { MlFraudScoringService } from './ml/services/ml-fraud-scoring.service';
import { MlFraudController } from './ml/controllers/ml-fraud.controller';
import { CommonModule } from '../common/common.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      FraudRule,
      RuleVersion,
      RuleEvaluation,
      RuleAnalytics,
      FraudScore,
      FraudFeedback,
      FraudListEntry,
      FraudModelVersion,
    ]),
    CommonModule,
  ],
  controllers: [FraudDetectionController, MlFraudController],
  providers: [
    RulesEngineService,
    RuleManagementService,
    RuleTestingService,
    FraudDetectionService,
    FeatureExtractionService,
    MlModelService,
    AdaptiveLearningService,
    MlFraudScoringService,
  ],
  exports: [
    RulesEngineService,
    RuleManagementService,
    FraudDetectionService,
    FeatureExtractionService,
    MlModelService,
    AdaptiveLearningService,
    MlFraudScoringService,
  ],
})
export class FraudDetectionModule {}
