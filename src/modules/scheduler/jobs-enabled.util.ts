/**
 * Controls whether scheduled background jobs run on this server instance.
 * Defaults to ON (true) so existing single-server deployments keep working unchanged.
 * Set JOBS_ENABLED=false (or 0 / no) to disable all cron handlers on a replica.
 */
export function areJobsEnabled(): boolean {
  const raw = process.env.JOBS_ENABLED;
  if (raw === undefined || raw === null || raw.trim() === '') {
    return true;
  }
  const normalized = raw.trim().toLowerCase();
  return normalized !== 'false' && normalized !== '0' && normalized !== 'no';
}
