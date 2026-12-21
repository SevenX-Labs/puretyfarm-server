import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AdminReportsService } from './admin-reports.service';
import { AdminReportsQueryDto } from './dto/admin-reports-query.dto';
import { CustomerCalendarQueryDto } from './dto/customer-calendar-query.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { Roles } from '../../common/decorators/roles.decorator';

@Controller(['api/v1/admin/reports', 'admin/reports'])
@UseGuards(JwtAuthGuard)
@Roles('ADMIN')
export class AdminReportsController {
  constructor(private readonly reportsService: AdminReportsService) {}

  @Get('overview')
  async getOverview(@Query() query: AdminReportsQueryDto) {
    return this.reportsService.getOverview(query);
  }

  @Get('customer-deliveries')
  async getCustomerDeliveries(@Query() query: AdminReportsQueryDto) {
    return this.reportsService.getCustomerDeliveryReport(query);
  }

  @Get('milk-requirement')
  async getMilkRequirement(@Query() query: AdminReportsQueryDto) {
    return this.reportsService.getMilkRequirementReport(query);
  }

  @Get('customer-calendar')
  async getCustomerCalendar(@Query() query: CustomerCalendarQueryDto) {
    return this.reportsService.getCustomerCalendar(query);
  }
}
