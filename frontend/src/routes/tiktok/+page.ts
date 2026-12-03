import { redirect } from '@sveltejs/kit';
import { MIGRATION_PAUSED, isPlatformEnabled } from '$lib/migrationStatus';

// Send visitors to the homepage while the tool is paused or this platform is off.
export function load() {
  if (MIGRATION_PAUSED || !isPlatformEnabled('tiktok')) redirect(307, '/');
}
