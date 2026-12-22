import * as fs from 'fs';
import * as path from 'path';

const envFile = path.resolve(process.cwd(), '.env');
if (fs.existsSync(envFile) && !process.env.CRM_SKIP_ENV_FILE) {
  try {
    (process as any).loadEnvFile(envFile);
  } catch {
    /* ignore malformed env file; defaults apply */
  }
}

function env(name: string, fallback = ''): string {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

export const config = {
  port: parseInt(env('PORT', '4000'), 10),
  nodeEnv: env('NODE_ENV', 'development'),
  isProd: env('NODE_ENV', 'development') === 'production',
  databaseUrl: env('DATABASE_URL'),
  pgliteDir: env('PGLITE_DIR', './data/pglite'),
  jwtSecret: env('JWT_SECRET', 'change-me-dev-jwt-secret-please-rotate-000'),
  appSecret: env('APP_SECRET', 'change-me-dev-app-secret-for-encryption-0000'),
  frontendUrl: env('FRONTEND_URL', 'http://localhost:3000'),
  publicApiUrl: env('PUBLIC_API_URL', 'http://localhost:4000'),
  // Refresh cookie is HTTPS-only in production. COOKIE_SECURE=false is for temporary plain-HTTP test deployments only.
  cookieSecure: env('COOKIE_SECURE', env('NODE_ENV', 'development') === 'production' ? 'true' : 'false') === 'true',
  workerInline: env('WORKER_INLINE', 'true') === 'true',
  fileStorageDir: env('FILE_STORAGE_DIR', './data/files'),
  legacyImportDir: env('LEGACY_IMPORT_DIR', './data/legacy'),
  // Sample leads/deals/tasks for demos. Off by default: demo logins (SEED_DEMO) start with an empty CRM.
  seedSampleData: env('SEED_SAMPLE_DATA', 'false') === 'true',
  seedDemo: env('SEED_DEMO', env('NODE_ENV', 'development') === 'production' ? 'false' : 'true') === 'true',
  anthropicApiKey: env('ANTHROPIC_API_KEY'),
  aiModel: env('AI_MODEL', 'claude-opus-5-5'),
  accessTokenTtlSec: 15 * 60,
  refreshTokenTtlSec: 14 * 24 * 3600,
};

export function assertProductionConfig() {
  if (!config.isProd) return;
  const problems: string[] = [];
  if (config.jwtSecret.startsWith('change-me') || config.jwtSecret.length < 32) problems.push('JWT_SECRET');
  if (config.appSecret.startsWith('change-me') || config.appSecret.length < 32) problems.push('APP_SECRET');
  if (!config.databaseUrl) problems.push('DATABASE_URL (use managed PostgreSQL in production)');
  if (problems.length) {
    throw new Error(`Refusing to start in production with insecure/missing config: ${problems.join(', ')}`);
  }
}
