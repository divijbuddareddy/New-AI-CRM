# AI Automation Labs — Sales CRM

An independent sales CRM that replaces Frappe CRM, built to PRD v1.1. It covers lead capture → qualification → deal pipeline → won/lost, with tasks and follow-ups, role-based dashboards and reports, automations, integrations, revenue reconciliation, a one-time Frappe migration, and permission-safe AI assistance with human approval.

| Part | Stack |
|---|---|
| `backend/` | NestJS 11 + TypeScript, PostgreSQL (embedded PGlite for local use, real PostgreSQL in production), Postgres-backed job queue and outbox, OpenAPI docs |
| `frontend/` | Next.js 15 + React 19 + Tailwind 4, responsive (desktop and phone) |

## Run it locally (no installs beyond Node 20+)

```bash
cd backend
cp .env.example .env        # dev defaults are fine
npm install
npm run dev                 # builds, migrates, creates demo logins, serves http://localhost:4000

# second terminal
cd frontend
npm install
npm run dev                 # http://localhost:3000
```

Sign in at http://localhost:3000 with any demo user, password `Password@123`:

| User | Role | Sees |
|---|---|---|
| founder@crm.local | Founder | Everything, company dashboard |
| manager@crm.local | Sales manager | Own team + unassigned |
| swedha@crm.local, rahul@crm.local | Sales executives | Own and shared records only |
| ops@crm.local | Lead operations | Intake, assignment, imports |
| finance@crm.local | Finance | Revenue references and reconciliation |
| admin@crm.local | Admin | Users, configuration, automations, integrations, audit |

The CRM starts empty: demo logins only, no sample records. For a sales demo with sample leads, deals and tasks, set `SEED_SAMPLE_DATA=true` in `backend/.env` before the first start. The embedded database lives in `backend/data/`; delete that folder to start fresh. API docs: http://localhost:4000/api/docs.

## Tests

```bash
cd backend && npm test
```

This runs the PRD acceptance tests AT-001 to AT-014 (25 tests) against an in-memory database. They cover intake and auto-assignment, duplicates, assignment audit, follow-up enforcement, task completion, idempotent conversion, stage validation, won/lost, dashboard-to-report reconciliation, role boundaries, automation retry without duplicates, revenue connector labelling, AI guardrails and mobile-critical APIs.

## Production

See [docs/OPERATIONS.md](docs/OPERATIONS.md): Docker Compose with PostgreSQL, a separate worker, secrets, backups, the go-live checklist and rollback. Day-to-day administration is covered in [docs/ADMIN_GUIDE.md](docs/ADMIN_GUIDE.md).

## Layout

```
backend/src/
  core/          settings, events/outbox, jobs, worker, scheduler
  common/        auth (JWT, MFA, RBAC, record scope), validation, envelopes, audit
  db/            migrations, seed, PGlite/pg adapter
  modules/       auth, leads, deals, contacts+tasks, activities, dashboard+reports+targets,
                 automation, integrations, imports, files, notifications, admin, ai
  migration/     Frappe export profiler, loader, rollback (also a CLI: npm run migrate:legacy)
  test/          acceptance tests
frontend/
  app/(app)/     dashboard, leads, deals, tasks, contacts, organizations, reports, targets, ai, admin/*
  components/    UI kit, charts (accessible, table view on every chart), timeline, AI panel
```
