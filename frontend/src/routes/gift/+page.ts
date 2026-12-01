import { redirect } from '@sveltejs/kit';
import { MIGRATION_PAUSED } from '$lib/migrationStatus';

// While the migration tool is paused, send visitors to the "coming back soon" homepage.
export function load() {
  if (MIGRATION_PAUSED) redirect(307, '/');
}
