/**
 * @vitest-environment node
 * Pure rule — no DOM.
 */
// The web remote's "Device on this computer" (USB) button: offered only while
// the server's TCode transport is the browser relay. With the server driving
// a USB device itself, a port opened in the page took it away from the server.
import { describe, it, expect } from 'vitest';
import { relayOffered } from '../../crates/funsync-server/web/remote/serial-relay.js';

const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';
const PHONE = 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Mobile Safari/537.36';
const serial = { supported: true, reason: null };
const insecure = { supported: false, reason: 'insecure' };

describe('relayOffered', () => {
  it('is off while the server drives its device itself, whatever the browser can do', () => {
    for (const transport of ['serial', 'websocket', 'udp', undefined]) {
      expect(relayOffered({ transport, support: serial, userAgent: CHROME })).toBe(false);
      expect(relayOffered({ transport, support: insecure, userAgent: CHROME })).toBe(false);
    }
  });

  it('is on for the relay transport where Web Serial exists or can be allowed', () => {
    expect(relayOffered({ transport: 'remote-serial', support: serial, userAgent: CHROME })).toBe(true);
    expect(relayOffered({ transport: 'remote-serial', support: insecure, userAgent: CHROME })).toBe(true);
    expect(relayOffered({ transport: 'remote-serial', support: insecure, userAgent: PHONE })).toBe(false);
    expect(relayOffered({ transport: 'remote-serial', support: { supported: false, reason: 'unsupported' }, userAgent: CHROME })).toBe(false);
  });
});
