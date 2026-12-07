import { throttleTracker } from './throttler-options';

describe('throttleTracker', () => {
  it('counts against the signed-in user, not the shared proxy IP', () => {
    expect(
      throttleTracker(
        { ip: '100.64.0.2', headers: { 'x-real-ip': '203.0.113.7' } },
        'user_1',
      ),
    ).toBe('user:user_1');
  });

  it('uses the edge-set client IP when nobody is signed in', () => {
    expect(
      throttleTracker(
        { ip: '100.64.0.2', headers: { 'x-real-ip': '203.0.113.7' } },
        undefined,
      ),
    ).toBe('ip:203.0.113.7');
  });

  it('takes the first value of a repeated X-Real-IP header', () => {
    expect(
      throttleTracker(
        { ip: '100.64.0.2', headers: { 'x-real-ip': ['203.0.113.7', 'x'] } },
        undefined,
      ),
    ).toBe('ip:203.0.113.7');
  });

  it('falls back to the socket IP without X-Real-IP (local dev)', () => {
    expect(throttleTracker({ ip: '127.0.0.1', headers: {} }, undefined)).toBe(
      'ip:127.0.0.1',
    );
  });
});
