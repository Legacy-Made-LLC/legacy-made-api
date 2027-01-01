/**
 * Uses the stack the way the app does, over its public address: signs in, saves
 * an entry, uploads a file to storage and reads it back, then removes both.
 * Throws on the first step that fails.
 */
import { randomBytes } from 'node:crypto';

/**
 * @param url - the stack's public URL
 * @param token - a session token
 */
export async function check(url, token) {
  const call = async (method, path, body) => {
    const response = await fetch(url + path, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body && { 'Content-Type': 'application/json' }),
      },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`${method} ${path} failed: ${response.status} ${text}`);
    }
    return text ? JSON.parse(text) : undefined;
  };

  const plan = await call('GET', '/plans/me');
  const entry = await call('POST', `/plans/${plan.id}/entries`, {
    taskKey: 'documents.other',
    title: 'Stack check',
  });

  try {
    const content = randomBytes(2048);
    const upload = await call(
      'POST',
      `/entries/${entry.id}/files/upload/init`,
      {
        filename: 'check.png',
        mimeType: 'image/png',
        sizeBytes: content.length,
      },
    );
    if (!upload.uploadUrl.startsWith(url)) {
      throw new Error(`Upload URL is not on ${url}`);
    }
    const stored = await fetch(upload.uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': 'image/png' },
      body: content,
    });
    if (!stored.ok) throw new Error(`Upload failed: ${stored.status}`);
    await call('POST', `/files/${upload.fileId}/complete`, {});

    const { downloadUrl } = await call(
      'GET',
      `/files/${upload.fileId}/download`,
    );
    const downloaded = await fetch(downloadUrl);
    if (!content.equals(Buffer.from(await downloaded.arrayBuffer()))) {
      throw new Error('The downloaded file differs from the uploaded one');
    }
    await call('DELETE', `/files/${upload.fileId}`);
  } finally {
    await call('DELETE', `/plans/${plan.id}/entries/${entry.id}`);
  }
}
