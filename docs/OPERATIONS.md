# Operations: deploy, migrate, back up, roll back

## 1. Deploy with Docker Compose

Requirements: a Linux host with Docker, a DNS name, and an HTTPS reverse proxy (Caddy, nginx or a cloud load balancer) forwarding to port 3000.

```bash
cp .env.production.example .env.production      # fill in every value; never commit it
docker compose --env-file .env.production up -d --build
docker compose logs api | grep "\[seed\]"         # first start only: the first admin login
```

| Service | Role |
|---|---|
| `db` | PostgreSQL 17, volume `pgdata` |
| `api` | REST API; runs database migrations on start, refuses to start with weak or missing secrets |
| `worker` | Outbox processing, automations, retries, scheduled scans, digests, accounting sync |
| `web` | Next.js UI; proxies `/api/v1` to `api`, so the refresh cookie stays first-party |

The API refuses to start in production unless JWT_SECRET, APP_SECRET and DATABASE_URL are set and strong. APP_SECRET encrypts integration secrets at rest. **Back it up separately: if you lose it, every saved integration secret must be re-entered.**

Health: `GET /api/v1/health` returns database latency, the queued job count and the dead job count. Alert on `jobs.dead > 0`.

Scaling: run more `worker` replicas if you need to. Jobs are claimed with `SKIP LOCKED`, so replicas never process the same job twice.

## 2. One-time migration from Frappe CRM

1. In Frappe, export CSVs for CRM Lead, CRM Deal, Contact, CRM Organization, CRM Task and notes (FCRM Note).
2. Put them in `./legacy-export/<folder>/`; it is mounted read-only into the API container. The file names `leads.csv` and `CRM Lead.csv` are both accepted.
3. Optional: add `mapping.json` to map Frappe statuses and owner emails to CRM values. The defaults are in `backend/src/migration/legacy-etl.ts` (`DEFAULT_MAPPING`).
4. Go to **Admin → Legacy migration → Profile (dry run)**. Fix every blocker, such as missing columns or unmapped statuses. Review the data-quality counts with the sales manager.
5. Run **Load into CRM**. Each record is keyed by its Frappe ID, so re-running the load skips records already migrated.
6. Reconcile: compare lead and deal counts and open pipeline totals with Frappe, then spot-check 20 records with their owners.
7. If anything is wrong, **Roll back** the batch. It removes only the records that batch created.

There is also a CLI, run in the API container: `node dist/migration/legacy-etl-cli.js profile|load|rollback <folder|batch-id>`.

After cut-over, keep Frappe read-only for 30 days, then archive the export.

## 3. Backups

- Database: run `docker compose exec db pg_dump -U crm -Fc crm > crm-$(date +%F).dump` nightly and keep 30 days off-host. Test a restore monthly into a scratch database.
- Uploaded files: back up the `files` volume.
- Secrets: store `.env.production`, including APP_SECRET, in a password manager or secrets vault.

Restore:

```bash
docker compose stop api worker
docker compose exec -T db pg_restore -U crm -d crm --clean --if-exists < crm-YYYY-MM-DD.dump
docker compose start api worker
```

## 4. Releases and rollback

- Database migrations are forward-only and additive. Run each release against a copy of production before go-live.
- Before every release, take a fresh `pg_dump`.
- To roll back:
  1. Deploy the previous image tag.
  2. If that release's migration made a breaking change, restore the dump taken just before the release.
- Disable a misbehaving automation in **Admin → Automations** instead of redeploying. Failed runs can be replayed after the fix, and their idempotency keys prevent duplicates.

## 5. Go-live checklist

- [ ] Secrets generated and stored. HTTPS in front of `web`. `FRONTEND_URL` is set to the public URL.
- [ ] First admin signs in, changes the password and enables MFA. All admins and managers enable MFA.
- [ ] Users invited, with roles and teams set. Round-robin eligible users set in **Configuration → SLAs & policies → assignment**.
- [ ] Services, lead sources, pipeline stages and their entry requirements, loss reasons and templates match the business. This comes from PRD §20 open questions 2 and 3.
- [ ] Monthly targets entered (open question 4).
- [ ] Integrations connected, tested, and showing an inbound event:
  - email (SendGrid or a relay)
  - WhatsApp Business
  - telephony
  - website form API key
  - accounting connector (open questions 5 to 7)
- [ ] Legacy migration profiled, loaded and reconciled.
- [ ] Automations reviewed and enabled one at a time. Dead-job alerting is configured.
- [ ] AI stays disabled until it has been evaluated on real data (PRD §13). Before enabling it, decide whether CRM data may go to an external provider, and keep PII masking on.
- [ ] Backups scheduled and a restore tested.

## 6. Open decisions from PRD §20

These need business answers. The software already supports each option through configuration.

1. Number of users, and team visibility. Use teams and roles; the record scope is all, team or own.
2. Active lead sources. Configure them under **Configuration → Services & sources**.
3. The final pipeline, and whether the Demo stages apply to every service. Configure under **Configuration → Pipeline stages**.
4. Per-salesperson monthly targets. Set them on **Targets**.
5. Communication providers. Set them up under **Integrations**.
6. Whether the accounting connector is in release 1. Until one is connected, revenue shows as unverified.
7. What "₹1.14 L outgoing bills" means. The revenue tile shows booked, invoiced and collected values separately, each labelled with its verification status.
8. Commission calculation. Not built. The CRM exports verified deal attribution for payroll.
