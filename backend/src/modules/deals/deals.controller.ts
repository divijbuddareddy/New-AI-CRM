import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, RequirePerm } from '../../common/auth';
import { P } from '../../common/permissions';
import { pageParams } from '../../common/http';
import { ActivitiesService } from '../activities/activities.service';
import { AutomationService } from '../automation/automation.service';
import { DealsService } from './deals.service';

@ApiTags('deals')
@Controller()
export class DealsController {
  constructor(private deals: DealsService, private activities: ActivitiesService, private automation: AutomationService) {}

  @Get('deals')
  @RequirePerm(P.DEAL_READ)
  list(@CurrentUser() u: AuthUser, @Query() q: any) {
    const { page, pageSize } = pageParams(q);
    return this.deals.list(u, q, page, pageSize);
  }

  @Get('deals/board')
  @RequirePerm(P.DEAL_READ)
  board(@CurrentUser() u: AuthUser, @Query() q: any) {
    return this.deals.board(u, q);
  }

  @Post('deals')
  @RequirePerm(P.DEAL_CREATE)
  create(@CurrentUser() u: AuthUser, @Body() body: any) {
    return this.deals.create(u, body);
  }

  @Get('deals/:id')
  @RequirePerm(P.DEAL_READ)
  get(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.deals.get(u, id);
  }

  @Patch('deals/:id')
  @RequirePerm(P.DEAL_UPDATE)
  update(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    return this.deals.update(u, id, body);
  }

  @Patch('deals/:id/stage')
  @RequirePerm(P.DEAL_UPDATE)
  stage(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    return this.deals.moveStage(u, id, body);
  }

  @Post('deals/:id/won')
  @HttpCode(200)
  @RequirePerm(P.DEAL_CLOSE)
  won(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    return this.deals.win(u, id, body);
  }

  @Post('deals/:id/lost')
  @HttpCode(200)
  @RequirePerm(P.DEAL_CLOSE)
  lost(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    return this.deals.lose(u, id, body, (ev, ctx) => this.automation.validate(ev, ctx));
  }

  @Post('deals/:id/reopen')
  @HttpCode(200)
  @RequirePerm(P.DEAL_REOPEN)
  reopen(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    return this.deals.reopen(u, id, body);
  }

  @Post('deals/:id/stakeholders')
  @HttpCode(200)
  @RequirePerm(P.DEAL_UPDATE)
  stakeholders(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    return this.deals.setStakeholder(u, id, body);
  }

  @Post('deals/:id/share')
  @HttpCode(200)
  @RequirePerm(P.RECORD_SHARE)
  share(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    return this.deals.share(u, id, body);
  }

  @Get('deals/:id/timeline')
  @RequirePerm(P.DEAL_READ)
  timeline(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.activities.timeline(u, 'deal', id);
  }

  @Post('deals/:id/proposals')
  @RequirePerm(P.DEAL_UPDATE)
  createProposal(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    return this.deals.createProposal(u, id, body);
  }

  @Post('proposals/:id/actions')
  @HttpCode(200)
  proposalAction(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    return this.deals.proposalAction(u, id, body);
  }

  @Get('proposals/:id/versions')
  @RequirePerm(P.DEAL_READ)
  proposalVersions(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.deals.proposalVersions(u, id);
  }

  @Get('pipeline/forecast')
  @RequirePerm(P.DEAL_READ)
  forecast(@CurrentUser() u: AuthUser, @Query() q: any) {
    return this.deals.forecast(u, q);
  }
}
