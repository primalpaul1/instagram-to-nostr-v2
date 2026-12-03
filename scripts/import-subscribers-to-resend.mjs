#!/usr/bin/env node
// Copies the subscribers list from the live site into Resend contacts.
// Safe to re-run: addresses already in Resend are left alone (so nobody who
// unsubscribed there gets resubscribed).
//
//   node scripts/import-subscribers-to-resend.mjs            # import
//   node scripts/import-subscribers-to-resend.mjs --dry-run  # show what would happen
//
// Reads ADMIN_KEY and RESEND_API_KEY from the environment or the repo's .env.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const dryRun = process.argv.includes('--dry-run');
const SITE = process.env.BASE_URL || 'https://ownyourposts.com';
const API = 'https://api.resend.com';

function fromEnvFile(name) {
  try {
    const file = readFileSync(fileURLToPath(new URL('../.env', import.meta.url)), 'utf8');
    const line = file.split('\n').find((l) => l.startsWith(`${name}=`));
    return line?.slice(name.length + 1).trim().replace(/^["']|["']$/g, '');
  } catch {
    return undefined;
  }
}
const ADMIN_KEY = process.env.ADMIN_KEY || fromEnvFile('ADMIN_KEY');
const RESEND_API_KEY = process.env.RESEND_API_KEY || fromEnvFile('RESEND_API_KEY');
if (!ADMIN_KEY || !RESEND_API_KEY) {
  console.error('ADMIN_KEY and RESEND_API_KEY are required');
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Resend allows only a few requests a second: space them out and back off on 429
async function resend(method, path, body) {
  for (let attempt = 0; ; attempt++) {
    await sleep(600);
    const response = await fetch(`${API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    });
    if (response.status !== 429 || attempt >= 4) return response;
    await sleep(2000 * (attempt + 1));
  }
}

const segmentNameFor = (source) => (source?.startsWith('paulinthejungle') ? 'paulinthejungle' : 'ownyourposts');

const listResponse = await fetch(`${SITE}/api/subscribers?key=${encodeURIComponent(ADMIN_KEY)}`);
if (!listResponse.ok) {
  console.error(`Fetching subscribers failed: ${listResponse.status}`);
  process.exit(1);
}
const subscribers = await listResponse.json();

const segmentsResponse = await resend('GET', '/segments');
if (!segmentsResponse.ok) {
  console.error(`Listing segments failed: ${segmentsResponse.status} ${await segmentsResponse.text()}`);
  process.exit(1);
}
const segments = new Map((await segmentsResponse.json()).data.map((s) => [s.name, s.id]));
for (const name of ['paulinthejungle', 'ownyourposts']) {
  if (!segments.has(name)) {
    console.error(`Resend has no "${name}" segment; create it first`);
    process.exit(1);
  }
}

let created = 0, skipped = 0, failed = 0;
for (const { email, source } of subscribers) {
  // Rows from before the source column existed all came from ownyourposts.com
  const contactSource = source || 'ownyourposts';
  const segment = segmentNameFor(contactSource);

  const existing = await resend('GET', `/contacts/${encodeURIComponent(email)}`);
  if (existing.ok) {
    skipped++;
    console.log(`skip    ${email} (already in Resend)`);
    continue;
  }
  if (existing.status !== 404) {
    failed++;
    console.log(`FAILED  ${email}: lookup ${existing.status} ${await existing.text()}`);
    continue;
  }
  if (dryRun) {
    created++;
    console.log(`would   ${email} -> ${segment} (${contactSource})`);
    continue;
  }

  const response = await resend('POST', '/contacts', {
    email,
    unsubscribed: false,
    properties: { source: contactSource },
    segments: [{ id: segments.get(segment) }]
  });
  if (response.ok) {
    created++;
    console.log(`created ${email} -> ${segment} (${contactSource})`);
  } else {
    failed++;
    console.log(`FAILED  ${email}: ${response.status} ${await response.text()}`);
  }
}

console.log(`\n${subscribers.length} subscribers: ${created} ${dryRun ? 'to create' : 'created'}, ${skipped} already in Resend, ${failed} failed`);
process.exit(failed ? 1 : 0);
