/**
 * Lead pipeline stage rules (Sales enhancements PRD 2.2 / 3). Plain functions over Db so the lead and
 * deal services can keep the lead's stage in step without depending on each other.
 */
import { Db } from '../../db/db';

export const PIPELINE_STAGES = ['new', 'interested', 'demo_done', 'proposal_sent', 'closed_won', 'closed_lost'] as const;
export type PipelineStage = (typeof PIPELINE_STAGES)[number];
export const CAMPAIGN_SOURCES = ['email', 'whatsapp', 'linkedin'] as const;
export const OPEN_PIPELINE_STAGES: PipelineStage[] = ['new', 'interested', 'demo_done', 'proposal_sent'];
const PROPOSAL_DEAL_STAGES = ['proposal_sent', 'negotiation', 'verbal_commitment'];

const rank = (s: string) => PIPELINE_STAGES.indexOf(s as PipelineStage);

/** Move a lead to a stage, stamping the milestones that the campaign dashboard counts. */
export async function setLeadStage(db: Db, leadId: string, stage: PipelineStage) {
  const interested = ['interested', 'demo_done', 'proposal_sent', 'closed_won'].includes(stage);
  const proposed = stage === 'proposal_sent';
  await db.query(
    `UPDATE leads SET pipeline_stage = ?,
       interested_at = CASE WHEN ? THEN COALESCE(interested_at, now()) ELSE interested_at END,
       proposal_sent_at = CASE WHEN ? THEN COALESCE(proposal_sent_at, now()) ELSE proposal_sent_at END,
       payment_status = CASE WHEN ? AND payment_status = 'not_applicable' THEN 'pending'
                             WHEN ? AND payment_status = 'pending' THEN 'not_applicable'
                             ELSE payment_status END,
       updated_at = now()
     WHERE id = ?`,
    [stage, interested, proposed, stage === 'proposal_sent' || stage === 'closed_won', stage === 'closed_lost', leadId],
  );
}

/** Automatic progression only ever moves forward and never overrides a closed lead. */
export async function advanceLeadStage(db: Db, leadId: string, stage: PipelineStage) {
  const lead = await db.one<any>('SELECT pipeline_stage FROM leads WHERE id = ?', [leadId]);
  if (!lead || lead.pipeline_stage.startsWith('closed_') || rank(stage) <= rank(lead.pipeline_stage)) return;
  await setLeadStage(db, leadId, stage);
}

/** Stage a lead falls back to when it is reopened. */
export async function reopenedStage(db: Db, leadId: string): Promise<PipelineStage> {
  const l = await db.one<any>(
    `SELECT interested_at, proposal_sent_at, EXISTS (SELECT 1 FROM activities a WHERE a.reference_type = 'lead' AND a.reference_id = leads.id AND a.meta->>'demo' = 'true') AS demo
       FROM leads WHERE id = ?`,
    [leadId],
  );
  return l.proposal_sent_at ? 'proposal_sent' : l.demo ? 'demo_done' : l.interested_at ? 'interested' : 'new';
}

/** Mirror a converted deal onto its lead. `quote` is the amount of a proposal that was just sent. */
export async function syncLeadFromDeal(db: Db, dealId: string, quote?: number | null) {
  const d = await db.one<any>(
    `SELECT d.lead_id, d.outcome, d.amount, d.final_value, s.slug FROM deals d JOIN deal_stages s ON s.id = d.stage_id
       JOIN leads l ON l.id = d.lead_id AND l.converted_deal_id = d.id WHERE d.id = ?`,
    [dealId],
  );
  if (!d) return;
  const lead = await db.one<any>('SELECT pipeline_stage, proposal_sent_at FROM leads WHERE id = ?', [d.lead_id]);
  const proposed = quote !== undefined || PROPOSAL_DEAL_STAGES.includes(d.slug);
  if (d.outcome === 'won') {
    await setLeadStage(db, d.lead_id, 'closed_won');
    await db.query('UPDATE leads SET quoted_value = COALESCE(quoted_value, ?), closed_value = ? WHERE id = ?', [d.amount, d.final_value, d.lead_id]);
  } else if (d.outcome === 'lost') {
    await setLeadStage(db, d.lead_id, 'closed_lost');
  } else {
    const reopened = lead.pipeline_stage.startsWith('closed_');
    if (reopened) await db.query('UPDATE leads SET closed_value = NULL WHERE id = ?', [d.lead_id]);
    if (proposed) {
      await setLeadStage(db, d.lead_id, 'proposal_sent');
      // A newly sent proposal is the latest quote; otherwise keep what is already recorded.
      if (quote !== undefined && quote !== null) await db.query('UPDATE leads SET quoted_value = ? WHERE id = ?', [quote, d.lead_id]);
      else await db.query('UPDATE leads SET quoted_value = COALESCE(quoted_value, ?) WHERE id = ?', [d.amount, d.lead_id]);
    } else if (reopened) await setLeadStage(db, d.lead_id, await reopenedStage(db, d.lead_id));
    else await advanceLeadStage(db, d.lead_id, 'interested');
  }
}
