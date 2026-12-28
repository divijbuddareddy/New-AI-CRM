# Administrator guide

Every change on these screens is recorded in **Admin → Audit log**, with who made it, when, and the before and after values.

## Users and access

**Admin → Users & teams**

- **Invite** users by email with a role and a team. The invite link is single-use and expires. Until an email integration is connected, copy the link from the confirmation and send it yourself.
- **Roles** control what a user can do. The record scope controls which records they see:

  | Role | Scope | Typical use |
  |---|---|---|
  | Founder | all | Company view, approvals |
  | Sales manager | team | Team pipeline, reassignment, targets |
  | Sales executive | own | Own and shared leads and deals |
  | Lead operations | all leads | Intake, assignment, imports |
  | Finance | all | Revenue references, reconciliation |
  | Admin | all | Configuration and users |

- **Deactivate** a leaver instead of deleting them; their history stays attributed. Reassign their open leads from the Leads list with bulk assign.
- **Sign out** revokes all of a user's sessions immediately. **Unlock** clears a lockout after failed logins.
- **API keys** are for website forms and other systems. Give each key only the scopes it needs, usually just `lead.intake`. The key is shown once.

## Configuration

**Admin → Configuration**

- **Services & sources**: service categories, lead sources, campaigns and tags. Deactivate values instead of deleting them, so past reports stay intact.
- **Picklists**: loss reasons, win evidence types, task outcomes and other picklist values.
- **Pipeline stages**:
  - Each stage has a probability, used for the weighted forecast, and requirements that must be met before a deal can enter it, for example a proposal sent or a decision maker identified.
  - Won and Lost are fixed stages and are set through the Won and Lost actions.
- **Message templates**: email, WhatsApp and SMS templates with placeholders such as `{{lead.full_name}}`. Only approved templates can be sent.
- **AI**: off by default. Controls the provider, whether CRM data may leave the server, PII masking, model, effort and which features are enabled.
- **SLAs & policies**:
  - first-response and escalation minutes
  - working hours and holidays
  - assignment mode (round robin, workload or manual) and eligible users
  - fields required before qualification
  - win evidence policy
  - daily digest

  These are edited as JSON. The server validates every change before saving it.

## Automations

**Admin → Automations**

- A rule is: **trigger event** → **conditions** → **actions**, for example `lead.created`, `lead.owner_id is_empty`, `assign_lead` + `notify owner`. Scheduled rules use `schedule.scan` with a selector, such as overdue tasks or unassigned leads.
- New rules are created **disabled**. Use **Dry run** to see what a rule would do against a real record without changing anything, then enable it.
- **Run history** shows every run and its outcome. Failed runs retry automatically with backoff. Replaying a run is safe because duplicate tasks and notifications are prevented.
- **Jobs** and **Event outbox** show anything stuck or failed, with a **Retry** button.

## Integrations

**Admin → Integrations**

- Add a connection per provider. Secrets are encrypted and never shown again. Click **Test** to check it.
- The inbound webhook URL is shown in each connection's details. Inbound events with invalid signatures are rejected and logged.
- **Accounting**: once a connector is linked, invoices and payments sync as revenue references. Figures are labelled verified, manual or unverified, and the **Revenue reconciliation** report compares booked, invoiced and collected amounts.

## Imports and exports

- **Admin → CSV import**: upload the file, check the column mapping, review errors and possible duplicates, then commit. Every import can be **rolled back**: its leads are archived and their open tasks cancelled. Leads that already have logged activity are kept.
- Exports (CSV) obey record scope and are audited. Sales executives cannot export.

## AI approvals

The AI only reads records the requesting user can see, and it never changes data directly. Proposed changes (tasks, lead updates, automation rules) go to **AI assistant → Approvals**. A user can approve low-risk proposals on their own records. Automation rules need an admin, and they are created disabled. Every AI call is logged with the provider, model, tools used and outcome.

## Sales enhancements

- **Campaign channel** (Email, WhatsApp, LinkedIn): required when a lead is added by hand or by CSV import (column `campaign_source`). The dashboard shows one card per channel.
- **Automatic campaign leads:** create a key under Users → API keys with the `lead.intake` and `lead.create` scopes. Have the campaign tool (or Zapier/Make/n8n) send `POST /api/v1/intake/campaigns/email`, `/whatsapp` or `/linkedin` with header `X-Api-Key` and JSON `{"full_name": "...", "email": "...", "phone": "...", "company_name": "...", "interested": true}`. `full_name` and an email or phone are needed. Sending the same person again updates their lead.
- **Pipeline stage and values**: update them on the lead page. Proposal sent needs a quoted value; Closed won needs a closed value. A converted lead follows its deal.
- **Next action**: stored as a task, with a step, owner and due date. The lead list filters and sorts by action owner and due date.
- **Demo meetings**: logged on the lead page.
- **Payment reminders**: off by default. Turn them on under Configuration → SLAs & policies, connect an email provider under Integrations, and add a payment link to the lead. They stop when the lead is marked paid or closed.

## SalesBlink numbers, meeting reminders

- **SalesBlink:** Admin → Integrations → + Connection → Type *Outreach*, provider *Salesblink*. Paste the API key (scope `activity.read`) in Secret, save, then press **Test** to pull the numbers. To also create a lead for everyone SalesBlink has emailed (hourly, no duplicates, replies added to the timeline), set the connection configuration to `{"import_leads": true}`. They refresh hourly and appear on the Email campaign card (sent, opened, clicked, replied) for the dashboard's date range. They cover the whole workspace, so they are hidden when the dashboard is filtered to one owner.
- **Meeting reminders:** Admin → Configuration → *Meeting reminders to clients*. Needs an active email connection (SendGrid). Clients are emailed before each open task of type *Meeting*; opted-out contacts are skipped.
- **WhatsApp:** leads created by incoming WhatsApp messages are counted under the WhatsApp channel.
- **WhatsApp, interested only:** with `"leads_only_interested": true` in the WhatsApp connection configuration, a new number becomes a lead only by tapping or sending "Interested"; other messages from unknown numbers are not stored.
- **LinkedIn:** import a CSV with `campaign_source` = `linkedin`, or post to `/api/v1/intake/campaigns/linkedin`.

- **Raised Hand (LinkedIn):** Admin → Integrations → + Connection → *Outreach* / *Raisedhand*, API key in Secret. Leads are added hourly under the LinkedIn channel; their replies go on the timeline, and leads marked interested there count as interested.
