import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  UseGuards,
} from '@nestjs/common';
import { VipPlansService } from './vip-plans.service';
import {
  CreateVipPlanDto,
  CreditVipCashbackDto,
  UpdateVipPlanDto,
} from './dto/vip-plan.dto';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { JwtPayload } from '../../common/interfaces/jwt-payload.interface';

@Controller(['api/v1/admin/vip-plans', 'admin/vip-plans'])
@UseGuards(JwtAuthGuard)
@Roles('ADMIN')
export class AdminVipPlansController {
  constructor(private readonly vipPlansService: VipPlansService) {}

  @Get()
  @HttpCode(HttpStatus.OK)
  async listPlans() {
    return this.vipPlansService.listAdminVipPlans();
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  async createPlan(@Body() dto: CreateVipPlanDto) {
    return this.vipPlansService.createVipPlan(dto);
  }

  @Patch(':id')
  @HttpCode(HttpStatus.OK)
  async updatePlan(@Param('id') id: string, @Body() dto: UpdateVipPlanDto) {
    return this.vipPlansService.updateVipPlan(id, dto);
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  async deletePlan(@Param('id') id: string) {
    return this.vipPlansService.deleteOrDeactivateVipPlan(id);
  }

  @Get('enrollments')
  @HttpCode(HttpStatus.OK)
  async listEnrollments() {
    return this.vipPlansService.listEnrollments();
  }

  @Post('enrollments/:id/credit-cashback')
  @HttpCode(HttpStatus.OK)
  async creditCashback(
    @CurrentUser() admin: JwtPayload,
    @Param('id') id: string,
    @Body() dto: CreditVipCashbackDto,
  ) {
    return this.vipPlansService.creditCashbackAndActivate(id, admin.sub, dto);
  }
}
