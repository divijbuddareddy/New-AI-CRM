export const opt = (rows: any[] | undefined, value = 'id', lbl = 'name') => (rows ?? []).filter((r) => r.active !== false).map((r) => ({ value: String(r[value]), label: String(r[lbl]) }));
export const lookup = (boot: any, kind: string) => opt(boot?.lookups?.[kind], 'name', 'name');
export const LIFECYCLE = ['new', 'attempting_contact', 'connected', 'qualified', 'nurture', 'disqualified', 'converted'];
export const PRIORITIES = ['low', 'medium', 'high', 'urgent'].map((p) => ({ value: p, label: p[0].toUpperCase() + p.slice(1) }));
export const TASK_TYPES = ['follow_up', 'call', 'meeting', 'email', 'whatsapp', 'todo', 'review'].map((p) => ({ value: p, label: p.replace('_', ' ').replace(/^\w/, (c) => c.toUpperCase()) }));
