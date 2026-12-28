import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, RequirePerm } from '../../common/auth';
import { P } from '../../common/permissions';
import { DashboardService } from '../dashboard/dashboard.service';
import { LeadsService } from '../leads/leads.service';
import { SalesService } from './sales.service';

@ApiTags('sales')
@Controller()
export class SalesController {
  constructor(private sales: SalesService, private leads: LeadsService, private dashboard: DashboardService) {}

  @Get('dashboard/campaigns')
  @RequirePerm(P.DASHBOARD)
  campaigns(@CurrentUser() u: AuthUser, @Query() q: any) {
    const f = this.dashboard.normalize(u, q);
    return this.sales.campaignMetrics(u, (channel) =>
      this.leads.filter(u, { campaign_source: channel, created_from: f.from, created_to: f.to, owner_id: f.owner_id }),
      f,
    );
  }

  @Patch('leads/:id/sales')
  @RequirePerm(P.LEAD_READ)
  update(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    return this.sales.updateSales(u, id, body);
  }

  @Put('leads/:id/next-action')
  @RequirePerm(P.LEAD_READ)
  nextAction(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    return this.sales.setNextAction(u, id, body);
  }

  @Get('leads/:id/demo-meetings')
  @RequirePerm(P.LEAD_READ)
  demos(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.sales.demoMeetings(u, id);
  }

  @Post('leads/:id/demo-meetings')
  @HttpCode(201)
  @RequirePerm(P.LEAD_READ)
  logDemo(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: any) {
    return this.sales.logDemo(u, id, body);
  }

  @Get('leads/:id/payment-reminders')
  @RequirePerm(P.LEAD_READ)
  reminders(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.sales.reminderLog(u, id);
  }
}
