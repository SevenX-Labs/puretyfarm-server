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
  Query,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import type { JwtPayload } from '../../common/interfaces/jwt-payload.interface';
import { NotificationsService } from './notifications.service';
import {
  ListNotificationsQueryDto,
  RegisterDeviceTokenDto,
  RemoveDeviceTokenDto,
} from './dto/notifications.dto';

@Controller(['api/v1/customer/notifications', 'customer/notifications'])
@UseGuards(JwtAuthGuard)
export class NotificationsController {
  constructor(private readonly notifications: NotificationsService) {}

  @Get()
  async list(
    @CurrentUser() user: JwtPayload,
    @Query() query: ListNotificationsQueryDto,
  ) {
    return this.notifications.listCustomerNotifications(
      user.sub,
      query.page ?? 1,
      query.limit ?? 20,
    );
  }

  @Post('token')
  @HttpCode(HttpStatus.OK)
  async registerToken(
    @CurrentUser() user: JwtPayload,
    @Body() dto: RegisterDeviceTokenDto,
  ) {
    return this.notifications.registerDeviceToken(
      user.sub,
      dto.token,
      dto.platform ?? 'android',
    );
  }

  @Delete('token')
  @HttpCode(HttpStatus.OK)
  async removeToken(
    @CurrentUser() user: JwtPayload,
    @Body() dto: RemoveDeviceTokenDto,
  ) {
    return this.notifications.unregisterDeviceToken(user.sub, dto.token);
  }

  @Patch('read-all')
  @HttpCode(HttpStatus.OK)
  async markAllRead(@CurrentUser() user: JwtPayload) {
    return this.notifications.markAllRead(user.sub);
  }

  @Patch(':id/read')
  @HttpCode(HttpStatus.OK)
  async markRead(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
  ) {
    return this.notifications.markRead(user.sub, id);
  }
}
