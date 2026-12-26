import { Controller, DynamicModule, Get, INestApplication, Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_INTERCEPTOR, NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { Db } from './db/db';
import { migrate } from './db/migrate';
import { seedBase, seedDemoData, seedUsers } from './db/seed';
import { config } from './config';
import { AuthGuard, Public } from './common/auth';
import { AllExceptionsFilter, EnvelopeInterceptor, requestIdMiddleware } from './common/http';
import { EventsService } from './core/events.service';
import { JobsService } from './core/jobs.service';
import { SettingsService } from './core/settings.service';
import { WorkerService } from './core/worker.service';
import { AuthController } from './modules/auth/auth.controller';
import { NotificationsController, NotificationsService } from './modules/notifications/notifications.service';
import { UsersController } from './modules/admin/users.controller';
import { ConfigController } from './modules/admin/config.controller';
import { ActivitiesService } from './modules/activities/activities.service';
import { LeadsService } from './modules/leads/leads.service';
import { IntakeController, LeadsController, SavedViewsController } from './modules/leads/leads.controller';
import { DealsService } from './modules/deals/deals.service';
import { DealsController } from './modules/deals/deals.controller';
import { ContactsController, TasksController } from './modules/contacts/contacts.controller';
import { AutomationService } from './modules/automation/automation.service';
import { AutomationController } from './modules/automation/automation.controller';
import { DashboardService } from './modules/dashboard/dashboard.service';
import { DashboardController, ReportsController, TargetsController } from './modules/dashboard/reports.controller';
import { ImportsController } from './modules/imports/imports.controller';
import { IntegrationsService } from './modules/integrations/integrations.service';
import { IntegrationsController, WebhooksController } from './modules/integrations/integrations.controller';
import { FilesController } from './modules/files/files.controller';
import { AiToolbox } from './modules/ai/ai.tools';
import { AiService } from './modules/ai/ai.service';
import { AiController } from './modules/ai/ai.controller';
import { MigrationController } from './migration/migration.controller';
import { SalesService } from './modules/sales/sales.service';
import { SalesController } from './modules/sales/sales.controller';

@Controller('health')
class HealthController {
  constructor(private db: Db) {}
  @Public()
  @Get()
  async health() {
    const started = Date.now();
    await this.db.query('SELECT 1');
    const jobs = await this.db.one<any>(`SELECT count(*) FILTER (WHERE status = 'queued')::int AS queued, count(*) FILTER (WHERE status = 'dead')::int AS dead FROM jobs`);
    // demo=true lets the login page offer one-click demo accounts; never in production or with a custom admin password.
    // In production seedDemo is only true when SEED_DEMO=true is set explicitly (a deliberate test deployment).
    const demo = config.seedDemo && !process.env.INITIAL_ADMIN_PASSWORD;
    return { status: 'ok', db: this.db.kind, db_latency_ms: Date.now() - started, jobs, demo, time: new Date().toISOString() };
  }
}

@Module({})
export class AppModule {
  static forRoot(db: Db): DynamicModule {
    return {
      module: AppModule,
      controllers: [
        HealthController, AuthController, NotificationsController, UsersController, ConfigController,
        LeadsController, IntakeController, SavedViewsController, DealsController, ContactsController, TasksController,
        AutomationController, DashboardController, ReportsController, TargetsController, ImportsController,
        IntegrationsController, WebhooksController, FilesController, AiController, MigrationController, SalesController,
      ],
      providers: [
        { provide: Db, useValue: db },
        EventsService, JobsService, SettingsService, WorkerService, NotificationsService,
        ActivitiesService, LeadsService, DealsService, AutomationService, DashboardService, IntegrationsService,
        AiToolbox, AiService, SalesService,
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_INTERCEPTOR, useClass: EnvelopeInterceptor },
        { provide: APP_FILTER, useClass: AllExceptionsFilter },
      ],
    };
  }
}

export interface CreateAppOptions {
  memory?: boolean;
  demo?: boolean;
  /** Synthetic leads/deals/tasks. Defaults to `demo` when demo is passed explicitly (tests), else SEED_SAMPLE_DATA. */
  sampleData?: boolean;
  worker?: 'inline' | 'none';
  logger?: boolean;
}

/** Build a fully initialised application (used by main.ts and the acceptance tests). */
export async function createApp(opts: CreateAppOptions = {}): Promise<{ app: INestApplication; db: Db }> {
  const db = await Db.connect({ memory: opts.memory });
  const quiet = opts.logger === false ? () => undefined : console.log;
  await migrate(db, quiet);
  await seedBase(db, quiet);
  const demo = opts.demo ?? config.seedDemo;
  await seedUsers(db, { demo }, quiet);
  const sample = opts.sampleData ?? (opts.demo !== undefined ? opts.demo : config.seedSampleData);
  if (demo && sample) await seedDemoData(db, quiet);

  const app = await NestFactory.create(AppModule.forRoot(db), { rawBody: true, logger: opts.logger === false ? false : ['error', 'warn', 'log'] });
  app.setGlobalPrefix('api/v1');
  app.enableCors({ origin: config.frontendUrl.split(',').map((s) => s.trim()), credentials: true });
  app.use(requestIdMiddleware);
  app.enableShutdownHooks();
  (app as any).set?.('trust proxy', 1);

  if (!config.isProd) {
    const doc = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().setTitle('AI Automation Labs CRM API').setVersion('1.0').addBearerAuth().addApiKey({ type: 'apiKey', name: 'X-Api-Key', in: 'header' }, 'api-key').build(),
    );
    SwaggerModule.setup('api/docs', app, doc);
  }
  await app.init();
  if ((opts.worker ?? (config.workerInline ? 'inline' : 'none')) === 'inline') app.get(WorkerService).start();
  return { app, db };
}
