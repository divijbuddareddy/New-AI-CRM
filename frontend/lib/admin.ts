export const ADMIN_SECTIONS = [
  { href: '/admin/users', label: 'Users & teams', perm: 'user.manage', desc: 'Invite users, set roles, teams, API keys, lock and unlock.' },
  { href: '/admin/config', label: 'Configuration', perm: 'config.manage', desc: 'Services, sources, campaigns, lookups, pipeline stages, templates, SLAs and AI settings.' },
  { href: '/admin/automations', label: 'Automations', perm: 'automation.manage', desc: 'Rules, dry runs, run history, failed jobs and replay.' },
  { href: '/admin/integrations', label: 'Integrations', perm: 'integration.manage', desc: 'Email, WhatsApp, telephony, accounting, web forms and webhooks.' },
  { href: '/admin/imports', label: 'CSV import', perm: 'data.import', desc: 'Import leads from CSV with validation, duplicates check and rollback.' },
  { href: '/admin/migration', label: 'Legacy migration', perm: 'config.manage', desc: 'Profile and load the one-time Frappe CRM export.' },
  { href: '/admin/audit', label: 'Audit log', perm: 'audit.read', desc: 'Who changed what, when.' },
];
