import { clientIp } from './client-ip';

describe('clientIp', () => {
  it('prefers the edge-set X-Real-IP over the proxy socket address', () => {
    expect(
      clientIp({ headers: { 'x-real-ip': '203.0.113.7' }, ip: '100.64.0.2' }),
    ).toBe('203.0.113.7');
  });

  it('takes the first value when the header was repeated', () => {
    expect(
      clientIp({ headers: { 'x-real-ip': '203.0.113.7, 10.0.0.1' } }),
    ).toBe('203.0.113.7');
  });

  it('ignores X-Forwarded-For', () => {
    expect(
      clientIp({
        headers: { 'x-forwarded-for': '198.51.100.1' },
        ip: '127.0.0.1',
      }),
    ).toBe('127.0.0.1');
  });

  it('is undefined with no source', () => {
    expect(clientIp({ headers: {} })).toBeUndefined();
  });
});
