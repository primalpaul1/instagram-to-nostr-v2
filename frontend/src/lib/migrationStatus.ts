// Master switch for the migration tool. When true the homepage shows a
// "Coming back soon" card and /tiktok, /rss, /gift and /propose redirect home.
export const MIGRATION_PAUSED = false;

export type Platform = 'instagram' | 'tiktok' | 'twitter' | 'rss';

// Platforms that are currently live. Anything not listed is shown grayed out
// in the platform pickers (homepage wizard, /gift, /propose) and its dedicated
// route (/tiktok, /rss) redirects to the homepage. Add a platform back here
// once its upstream API subscription is active again. Note: 'rss' needs no
// subscription (the backend parses feeds directly).
export const ENABLED_PLATFORMS: readonly Platform[] = ['instagram'];

export function isPlatformEnabled(platform: Platform): boolean {
  return ENABLED_PLATFORMS.includes(platform);
}

// Tooltip shown on a grayed-out platform button.
export const PLATFORM_DISABLED_HINT = 'Coming back soon';
