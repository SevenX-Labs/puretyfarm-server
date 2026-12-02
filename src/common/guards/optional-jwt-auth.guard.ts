import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtPayload } from '../interfaces/jwt-payload.interface';

/**
 * Attaches `request.user` when a valid customer Bearer token is supplied,
 * without blocking anonymous requests when no token (or an invalid token) is
 * present. Used on public/semi-public catalog endpoints so logged-in customers
 * receive VIP pricing & review eligibility automatically.
 */
@Injectable()
export class OptionalJwtAuthGuard implements CanActivate {
  constructor(
    private readonly jwtService: JwtService,
    private readonly configService: ConfigService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const authHeader = request.headers?.authorization;

    if (
      !authHeader ||
      typeof authHeader !== 'string' ||
      !authHeader.startsWith('Bearer ')
    ) {
      return true;
    }

    const token = authHeader.slice(7).trim();
    const secret = this.configService.get<string>('JWT_ACCESS_SECRET');
    if (!token || !secret) {
      return true;
    }

    try {
      const payload = await this.jwtService.verifyAsync<JwtPayload>(token, {
        secret,
      });
      if (
        payload.type !== 'access' ||
        !payload.sessionId ||
        payload.role !== 'CUSTOMER'
      ) {
        return true;
      }

      const session = await this.prisma.session.findUnique({
        where: { id: payload.sessionId },
      });
      if (
        session &&
        session.revokedAt === null &&
        session.expiresAt >= new Date() &&
        session.userId === payload.sub
      ) {
        request.user = payload;
        request.session = session;
      }
    } catch {
      // Treat invalid/expired optional tokens as anonymous browsing.
    }

    return true;
  }
}
