import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { AuthUser, CurrentUser, RequirePerm } from '../../common/auth';
import { P } from '../../common/permissions';
import { parse } from '../../common/http';
import { AiService } from './ai.service';

const ref = z.object({ reference_type: z.enum(['lead', 'deal']), reference_id: z.string().uuid() });

@ApiTags('ai')
@Controller('ai')
export class AiController {
  constructor(private ai: AiService) {}

  @Get('status')
  @RequirePerm(P.AI_USE)
  status(@CurrentUser() u: AuthUser) {
    return this.ai.status(u);
  }

  @Post('leads/:id/summary')
  @HttpCode(200)
  @RequirePerm(P.AI_USE)
  summary(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.ai.leadSummary(u, id);
  }

  @Post('leads/:id/qualification')
  @HttpCode(200)
  @RequirePerm(P.AI_USE)
  qualification(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.ai.qualificationAssistant(u, id);
  }

  @Get('leads/:id/score')
  @RequirePerm(P.AI_USE)
  score(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.ai.scoreLead(u, id);
  }

  @Post('next-best-action')
  @HttpCode(200)
  @RequirePerm(P.AI_USE)
  nba(@CurrentUser() u: AuthUser, @Body() body: any) {
    const b = parse(ref, body);
    return this.ai.nextBestAction(u, b.reference_type, b.reference_id);
  }

  @Post('meeting-prep')
  @HttpCode(200)
  @RequirePerm(P.AI_USE)
  meetingPrep(@CurrentUser() u: AuthUser, @Body() body: any) {
    const b = parse(ref, body);
    return this.ai.meetingPrep(u, b.reference_type, b.reference_id);
  }

  @Post('draft-message')
  @HttpCode(200)
  @RequirePerm(P.AI_USE)
  draft(@CurrentUser() u: AuthUser, @Body() body: any) {
    return this.ai.draftMessage(u, body);
  }

  @Post('call-extraction')
  @HttpCode(200)
  @RequirePerm(P.AI_USE)
  extract(@CurrentUser() u: AuthUser, @Body() body: any) {
    return this.ai.callExtraction(u, body);
  }

  @Post('copilot')
  @HttpCode(200)
  @RequirePerm(P.AI_USE)
  copilot(@CurrentUser() u: AuthUser, @Body() body: any) {
    return this.ai.analyticsCopilot(u, body?.question);
  }

  @Post('automation-agent')
  @HttpCode(200)
  @RequirePerm(P.AI_USE, P.AUTOMATION_MANAGE)
  automationAgent(@CurrentUser() u: AuthUser, @Body() body: any) {
    return this.ai.automationAgent(u, body?.goal);
  }

  @Get('approvals')
  @RequirePerm(P.AI_USE)
  approvals(@CurrentUser() u: AuthUser, @Query() q: any) {
    return this.ai.listApprovals(u, q);
  }

  @Post('approvals/:id/decision')
  @HttpCode(200)
  @RequirePerm(P.AI_USE)
  decide(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    return this.ai.decide(u, id, body);
  }

  @Get('audit-logs')
  @RequirePerm(P.AI_MANAGE)
  audit(@CurrentUser() u: AuthUser, @Query() q: any) {
    return this.ai.auditLogs(u, q);
  }
}
