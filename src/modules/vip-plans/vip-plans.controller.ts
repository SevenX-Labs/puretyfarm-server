import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  UseGuards,
} from '@nestjs/common';
import { VipPlansService } from './vip-plans.service';
import { EnrollVipPlanDto } from './dto/vip-plan.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { JwtPayload } from '../../common/interfaces/jwt-payload.interface';

@Controller(['api/v1/customer/vip-plans', 'customer/vip-plans'])
@UseGuards(JwtAuthGuard)
export class VipPlansController {
  constructor(private readonly vipPlansService: VipPlansService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  async listPlans(@CurrentUser() user: JwtPayload) {
    return this.vipPlansService.getCustomerVipPlans(user.sub);
  }

  @Post(':id/enroll')
  @HttpCode(HttpStatus.CREATED)
  async enroll(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: EnrollVipPlanDto,
  ) {
    return this.vipPlansService.enrollInVipPlan(user.sub, id, dto);
  }
}
