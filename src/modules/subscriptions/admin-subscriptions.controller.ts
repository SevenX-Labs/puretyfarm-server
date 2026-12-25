import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import type { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import {
  ApproveCreditDaysDto,
  SetAutoRenewDto,
} from './dto/subscription-actions.dto';
import { SubscriptionsService } from './subscriptions.service';

@Controller([
  'api/v1/admin/plans/subscriptions',
  'admin/plans/subscriptions',
])
@UseGuards(JwtAuthGuard)
@Roles('ADMIN')
export class AdminSubscriptionsController {
  constructor(private readonly subscriptions: SubscriptionsService) {}

  /** Customers whose wallet cannot cover their next delivery. */
  @Get('wallet-alerts')
  async getWalletAlerts() {
    return { data: await this.subscriptions.getWalletAlerts() };
  }

  /** Keep delivering for 2–3 more days; the charges become dues. */
  @Post(':id/approve-credit')
  @HttpCode(HttpStatus.OK)
  approveCredit(
    @CurrentUser() admin: JwtPayload,
    @Param('id') id: string,
    @Body() dto: ApproveCreditDaysDto,
  ) {
    return this.subscriptions.approveCreditDays(admin.sub, id, dto.days);
  }

  @Patch(':id/auto-renew')
  setAutoRenew(@Param('id') id: string, @Body() dto: SetAutoRenewDto) {
    return this.subscriptions.setAutoRenew(id, dto.autoRenew);
  }
}
