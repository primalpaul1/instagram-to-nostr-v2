import { env } from '$env/dynamic/private';

// The mailing list lives in Resend: every signup becomes a Resend contact with a `source`
// property (e.g. "paulinthejungle:hero") in the segment for the site it came from.
// Newsletters are sent from Resend as broadcasts to a segment. SQLite keeps a backup copy.

const API = 'https://api.resend.com';

let segmentIds: Map<string, string> | null = null;

async function resend(method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      'Content-Type': 'application/json'
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
}

// Segment name for a signup source: "paulinthejungle:popup" -> "paulinthejungle"
export function segmentNameFor(source: string | null): string {
  return source?.startsWith('paulinthejungle') ? 'paulinthejungle' : 'ownyourposts';
}

async function segmentIdFor(source: string): Promise<string | undefined> {
  if (!segmentIds) {
    const response = await resend('GET', '/segments');
    if (!response.ok) throw new Error(`listing segments failed: ${response.status} ${await response.text()}`);
    const { data } = (await response.json()) as { data: Array<{ id: string; name: string }> };
    segmentIds = new Map(data.map((s) => [s.name, s.id]));
  }
  return segmentIds.get(segmentNameFor(source));
}

/**
 * Put a signup into Resend. `isNew` is false when the address was already on our list:
 * then we only make sure it is subscribed again, and keep the source it first signed up with.
 */
export async function syncContact(email: string, source: string, isNew: boolean): Promise<boolean> {
  if (!env.RESEND_API_KEY) {
    console.log(`[Resend] RESEND_API_KEY not set, skipping contact sync for ${email}`);
    return false;
  }

  try {
    if (!isNew) {
      const patched = await resend('PATCH', `/contacts/${encodeURIComponent(email)}`, { unsubscribed: false });
      if (patched.ok) return true;
      // Not in Resend yet (e.g. an earlier sync failed): fall through and create it
      if (patched.status !== 404) {
        console.log(`[Resend] Resubscribing ${email} failed: ${patched.status} ${await patched.text()}`);
        return false;
      }
    }

    const segmentId = await segmentIdFor(source);
    if (!segmentId) console.log(`[Resend] No "${segmentNameFor(source)}" segment, adding ${email} without one`);

    // Creating a contact that already exists updates it
    const response = await resend('POST', '/contacts', {
      email,
      unsubscribed: false,
      properties: { source },
      ...(segmentId ? { segments: [{ id: segmentId }] } : {})
    });
    if (response.ok) {
      console.log(`[Resend] Synced contact ${email} (${source})`);
      return true;
    }
    console.log(`[Resend] Syncing contact ${email} failed: ${response.status} ${await response.text()}`);
    return false;
  } catch (e) {
    console.log(`[Resend] Error syncing contact ${email}: ${e}`);
    return false;
  }
}

/** Mark a contact unsubscribed in Resend, so broadcasts skip it. */
export async function unsubscribeContact(email: string): Promise<boolean> {
  // Without a key nothing was ever synced, so there is nothing to unsubscribe
  if (!env.RESEND_API_KEY) return true;
  try {
    const response = await resend('PATCH', `/contacts/${encodeURIComponent(email)}`, { unsubscribed: true });
    if (response.ok || response.status === 404) return true;
    console.log(`[Resend] Unsubscribing ${email} failed: ${response.status} ${await response.text()}`);
    return false;
  } catch (e) {
    console.log(`[Resend] Error unsubscribing ${email}: ${e}`);
    return false;
  }
}
