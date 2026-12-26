import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Post,
  Put,
  Query,
  Request,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import * as crypto from 'crypto';
import { JwtAuthGuard } from '../../../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../../auth/guards/roles.guard';
import { FraudListType } from '../../entities/fraud-list-entry.entity';
import { MlFraudScoringService } from '../services/ml-fraud-scoring.service';
import { MlModelService } from '../services/ml-model.service';
import { AdaptiveLearningService } from '../services/adaptive-learning.service';
import {
  AddFraudListEntryDto,
  BatchScoreTransactionsDto,
  ConfigureExperimentDto,
  ScoreTransactionDto,
  SubmitFraudFeedbackDto,
  TrainFraudModelDto,
  UpdateThresholdsDto,
} from '../dto/ml-fraud.dto';

@ApiTags('fraud-detection')
@ApiBearerAuth('JWT-auth')
@Controller('api/fraud')
@UseGuards(JwtAuthGuard)
export class MlFraudController {
  constructor(
    private readonly scoringService: MlFraudScoringService,
    private readonly mlModelService: MlModelService,
    private readonly adaptiveLearning: AdaptiveLearningService,
  ) {}

  @Post('score')
  @ApiOperation({ summary: 'Compute real-time ML fraud score with SHAP explanation' })
  @ApiResponse({ status: 201, description: 'Transaction scored successfully' })
  async scoreTransaction(@Body() dto: ScoreTransactionDto) {
    return this.scoringService.scoreTransaction(dto);
  }

  @Post('score/batch')
  @ApiOperation({ summary: 'Batch score multiple transactions for high throughput' })
  async scoreBatch(@Body() dto: BatchScoreTransactionsDto) {
    return this.scoringService.scoreBatch(dto.transactions);
  }

  @Post('feedback')
  @ApiOperation({ summary: 'Submit manual review feedback and trigger adaptive learning' })
  async submitFeedback(@Body() dto: SubmitFraudFeedbackDto, @Request() req: any) {
    const reviewerId =
      dto.reviewerId || req?.user?.id || crypto.randomUUID();
    return this.scoringService.submitFeedback({
      fraudScoreId: dto.fraudScoreId,
      reviewerId,
      isFraud: dto.isFraud,
      notes: dto.notes,
    });
  }

  @Get('analytics')
  @ApiOperation({ summary: 'Retrieve ML fraud detection performance and drift analytics' })
  getAnalytics() {
    return this.scoringService.getAnalytics();
  }

  @Post('whitelist')
  @UseGuards(RolesGuard)
  @ApiOperation({ summary: 'Add trusted merchant, wallet address, IP, or device to whitelist' })
  async addWhitelist(@Body() dto: AddFraudListEntryDto, @Request() req: any) {
    return this.scoringService.addListEntry({
      listType: FraudListType.WHITELIST,
      entityType: dto.entityType,
      entityValue: dto.entityValue,
      reason: dto.reason,
      createdBy: req?.user?.id || 'system',
      expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : undefined,
    });
  }

  @Get('whitelist')
  @ApiOperation({ summary: 'List active whitelisted entities' })
  async getWhitelist() {
    return this.scoringService.listEntries(FraudListType.WHITELIST);
  }

  @Delete('whitelist/:id')
  @UseGuards(RolesGuard)
  @ApiOperation({ summary: 'Remove entity from whitelist' })
  async removeWhitelist(@Param('id') id: string) {
    return this.scoringService.removeListEntry(id);
  }

  @Post('blacklist')
  @UseGuards(RolesGuard)
  @ApiOperation({ summary: 'Block fraudulent merchant, wallet address, IP, or device' })
  async addBlacklist(@Body() dto: AddFraudListEntryDto, @Request() req: any) {
    return this.scoringService.addListEntry({
      listType: FraudListType.BLACKLIST,
      entityType: dto.entityType,
      entityValue: dto.entityValue,
      reason: dto.reason,
      createdBy: req?.user?.id || 'system',
      expiresAt: dto.expiresAt ? new Date(dto.expiresAt) : undefined,
    });
  }

  @Get('blacklist')
  @ApiOperation({ summary: 'List active blacklisted entities' })
  async getBlacklist() {
    return this.scoringService.listEntries(FraudListType.BLACKLIST);
  }

  @Delete('blacklist/:id')
  @UseGuards(RolesGuard)
  @ApiOperation({ summary: 'Remove entity from blacklist' })
  async removeBlacklist(@Param('id') id: string) {
    return this.scoringService.removeListEntry(id);
  }

  @Get('reviews')
  @ApiOperation({ summary: 'Get flagged transactions awaiting manual review' })
  getPendingReviews(@Query('limit') limit?: string) {
    const parsed = limit ? Math.max(1, Math.min(200, Number(limit) || 50)) : 50;
    return this.scoringService.getPendingReviews(parsed);
  }

  @Get('alerts')
  @ApiOperation({ summary: 'Get recent high-risk fraud alerts' })
  getAlerts(@Query('limit') limit?: string) {
    const parsed = limit ? Math.max(1, Math.min(200, Number(limit) || 50)) : 50;
    return this.scoringService.getRecentAlerts(parsed);
  }

  @Get('models')
  @ApiOperation({ summary: 'List registered fraud ML model versions and metrics' })
  listModels() {
    return this.mlModelService.listModels();
  }

  @Post('models/train')
  @UseGuards(RolesGuard)
  @ApiOperation({ summary: 'Train and register a new fraud ML ensemble model version' })
  async trainModel(@Body() dto: TrainFraudModelDto) {
    return this.mlModelService.trainNewVersion({
      version: dto.version,
      description: dto.description,
      syntheticSampleCount: dto.syntheticSampleCount,
      activate: dto.activate,
    });
  }

  @Post('models/:version/rollback')
  @UseGuards(RolesGuard)
  @ApiOperation({ summary: 'Rollback active fraud ML model to a previous version' })
  async rollbackModel(@Param('version') version: string) {
    return this.mlModelService.rollbackToVersion(version);
  }

  @Get('experiments')
  @ApiOperation({ summary: 'Get active A/B experiment configuration and variant metrics' })
  getExperiments() {
    return {
      activeExperiment: this.adaptiveLearning.getActiveExperiment(),
      metrics: this.adaptiveLearning.getExperimentMetrics(),
    };
  }

  @Post('experiments')
  @UseGuards(RolesGuard)
  @ApiOperation({ summary: 'Configure A/B testing split between control and challenger models' })
  configureExperiment(@Body() dto: ConfigureExperimentDto) {
    return this.adaptiveLearning.configureExperiment(dto);
  }

  @Get('thresholds')
  @ApiOperation({ summary: 'Get current fraud risk thresholds' })
  getThresholds() {
    return this.scoringService.getThresholds();
  }

  @Put('thresholds')
  @UseGuards(RolesGuard)
  @ApiOperation({ summary: 'Update configurable fraud risk thresholds' })
  updateThresholds(@Body() dto: UpdateThresholdsDto) {
    return this.scoringService.updateThresholds(dto);
  }
}
