/**
 * Stands in for what the outside services would do to a deployed API:
 * - Clerk: delivers signed user webhooks, which can't reach a private address.
 * - Resend: keeps every email instead of sending it. Read them at /_dev/emails.
 * - RevenueCat: answers "unavailable" unless the stack has its own project's key.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { listTestUsers } from './clerk.mjs';

const { API_URL, SIGNING_SECRET, RESEND_API_KEY } = process.env;

// ---------------------------------------------------------------------------
// Clerk webhooks
// ---------------------------------------------------------------------------

/** Clerk user id -> updated_at of the version the API has. */
const delivered = new Map();
let lastSyncError = 'not synced yet';

/** Sends one event, signed the way Clerk signs (Svix). */
async function deliver(type, data) {
  const id = `msg_${randomUUID()}`;
  const timestamp = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({ type, data, object: 'event' });
  const key = Buffer.from(SIGNING_SECRET.replace('whsec_', ''), 'base64');
  const signature = createHmac('sha256', key)
    .update(`${id}.${timestamp}.${body}`)
    .digest('base64');
  const response = await fetch(`${API_URL}/users/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'svix-id': id,
      'svix-timestamp': String(timestamp),
      'svix-signature': `v1,${signature}`,
    },
    body,
  });
  if (!response.ok) throw new Error(`${type} webhook got ${response.status}`);
  console.log(`${type} ${data.id}`);
}

async function syncUsers() {
  const users = await listTestUsers();
  let failure;
  for (const user of users) {
    if (delivered.get(user.id) === user.updated_at) continue;
    try {
      await deliver(
        delivered.has(user.id) ? 'user.updated' : 'user.created',
        user,
      );
      delivered.set(user.id, user.updated_at);
    } catch (error) {
      // Retried next time. Meanwhile, the users after this one still arrive.
      failure = error;
    }
  }
  const current = new Set(users.map((user) => user.id));
  for (const id of delivered.keys()) {
    if (current.has(id)) continue;
    await deliver('user.deleted', { id, object: 'user', deleted: true });
    delivered.delete(id);
  }
  if (failure) throw failure;
}

/** Polls forever; Clerk allows a development instance 100 requests per 10 s. */
async function watchUsers() {
  for (;;) {
    try {
      await syncUsers();
      lastSyncError = null;
    } catch (error) {
      if (error.message !== lastSyncError) console.error(error.message);
      lastSyncError = error.message;
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}

// ---------------------------------------------------------------------------
// Email
// ---------------------------------------------------------------------------

const MAX_EMAILS = 200;
/** Newest first. */
const emails = [];

const allowedRecipients = (process.env.RESEND_ALLOWED_RECIPIENTS ?? '')
  .toLowerCase()
  .split(',')
  .map((address) => address.trim())
  .filter(Boolean);

/** Resend's own test inboxes, plus addresses the stack's owner listed. */
const mayReceive = (address) =>
  address.toLowerCase().endsWith('@resend.dev') ||
  allowedRecipients.includes(address.toLowerCase());

/** The addresses an email's links and buttons open, each once. */
const linksIn = (html) => [
  ...new Set(
    [...html.matchAll(/<a\s[^>]*?href="(https?:[^"]+)"/g)].map(([, link]) =>
      link.replaceAll('&amp;', '&'),
    ),
  ),
];

/** Keeps an email, and sends it for real only when every recipient is allowed. */
async function acceptEmail(message) {
  const to = [message.to].flat();
  const email = {
    id: randomUUID(),
    at: new Date().toISOString(),
    to,
    from: message.from,
    subject: message.subject,
    links: linksIn(message.html ?? ''),
    html: message.html,
  };
  emails.unshift(email);
  emails.length = Math.min(emails.length, MAX_EMAILS);

  if (!RESEND_API_KEY || !to.every(mayReceive)) {
    return { status: 200, body: { id: email.id } };
  }
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    // Only these fields: a cc or bcc would get past the check above.
    body: JSON.stringify({
      from: message.from,
      to,
      reply_to: message.reply_to,
      subject: message.subject,
      html: message.html,
    }),
  });
  return { status: response.status, body: await response.json() };
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const NOT_FOUND = { status: 404, body: { error: 'not found' } };

async function readJson(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString());
}

/** What Caddy exposes under /_dev. Each route returns a status and a body. */
async function publicRoute(request) {
  const { pathname, searchParams } = new URL(request.url, 'http://helper');

  if (pathname === '/_dev/health') {
    return lastSyncError
      ? { status: 503, body: { error: lastSyncError } }
      : { status: 200, body: { status: 'ok' } };
  }
  if (pathname === '/_dev/emails') {
    // A `+` typed into a URL, as in every test address, arrives as a space.
    const to = searchParams.get('to')?.replaceAll(' ', '+');
    return {
      status: 200,
      body: emails
        .filter((email) => !to || email.to.includes(to))
        .map(({ html, ...summary }) => summary),
    };
  }
  if (pathname.startsWith('/_dev/emails/')) {
    const email = emails.find(({ id }) => pathname.endsWith(id));
    if (email) return { status: 200, body: email.html };
  }
  return NOT_FOUND;
}

/** What only the API may call, on a port that Caddy doesn't know. */
async function privateRoute(request) {
  if (request.url === '/resend/emails' && request.method === 'POST') {
    return acceptEmail(await readJson(request));
  }
  if (request.url.startsWith('/revenuecat/')) {
    // An empty customer would downgrade the user, so fail like an outage.
    return {
      status: 503,
      body: { message: 'No RevenueCat key in this stack' },
    };
  }
  return NOT_FOUND;
}

/** Answers with JSON, or with HTML when the body is a string. */
const serve = (route, port) =>
  createServer(async (request, response) => {
    const { status, body } = await route(request).catch((error) => ({
      status: 500,
      body: { error: error.message },
    }));
    const isHtml = typeof body === 'string';
    response.writeHead(status, {
      'Content-Type': isHtml ? 'text/html; charset=utf-8' : 'application/json',
    });
    response.end(isHtml ? body : JSON.stringify(body, null, 2));
  }).listen(port);

serve(publicRoute, 4000);
serve(privateRoute, 4001);

await watchUsers();
