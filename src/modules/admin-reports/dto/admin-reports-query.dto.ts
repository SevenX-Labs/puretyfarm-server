import { IsIn, IsOptional, IsString, IsUUID, Matches } from 'class-validator';

export const REPORT_STATUS_FILTERS = [
  'ALL',
  'DELIVERED',
  'SCHEDULED',
  'SKIPPED',
  'PAUSED',
  'CANCELLED',
  'RESCHEDULED_IN',
  'RESCHEDULED_OUT',
] as const;

export type ReportStatusFilter = (typeof REPORT_STATUS_FILTERS)[number];

export class AdminReportsQueryDto {
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'date must be in YYYY-MM-DD format',
  })
  date?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'from must be in YYYY-MM-DD format',
  })
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'to must be in YYYY-MM-DD format',
  })
  to?: string;

  @IsOptional()
  @IsIn(REPORT_STATUS_FILTERS)
  status?: ReportStatusFilter;

  @IsOptional()
  @IsUUID()
  areaId?: string;

  @IsOptional()
  @IsString()
  search?: string;
}
