/**
 * @vitest-environment node
 * Pure rule — no DOM.
 */
// Which browsers the Device tab offers the browser relay's Connect device in:
// Web Serial present, or desktop Chrome / Edge over plain http (the flag allows it).
import { describe, it, expect } from 'vitest';
import { browserCanRelay } from '../../crates/funsync-server/web/remote/serial-relay.js';

const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
const PHONE = 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36';

describe('browserCanRelay', () => {
  it('is on where Web Serial exists or can be allowed on desktop Chrome / Edge', () => {
    expect(browserCanRelay({ support: { supported: true, reason: null }, userAgent: CHROME })).toBe(true);
    expect(browserCanRelay({ support: { supported: false, reason: 'insecure' }, userAgent: CHROME })).toBe(true);
  });

  it('is off on phones and browsers without Web Serial', () => {
    expect(browserCanRelay({ support: { supported: false, reason: 'insecure' }, userAgent: PHONE })).toBe(false);
    expect(browserCanRelay({ support: { supported: false, reason: 'unsupported' }, userAgent: CHROME })).toBe(false);
  });
});
