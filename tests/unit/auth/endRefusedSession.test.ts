/**
 * endRefusedSession (src/lib/auth/endRefusedSession.ts): ends exactly the session the token names (/logout scope
 * local, never global), never throws, and logs a failure by its kind only: neither the token nor GoTrue's reply nor
 * an error message reaches the log. A session already gone is not a failure.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const logout = vi.hoisted(() => vi.fn());
vi.mock('@/lib/auth/gotrue', () => ({ logout }));
const warn = vi.hoisted(() => vi.fn());
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() } }));

import { endRefusedSession } from '@/lib/auth/endRefusedSession';
import { GoTrueLogoutError } from '@/lib/auth/gotrueErrors';
import { AuthUpstreamUnavailableError } from '@/lib/auth/authUpstream';

const TOKEN = 'eyJ.refused-session-token.sig';

beforeEach(() => { vi.clearAllMocks(); logout.mockResolvedValue(undefined); });

describe('endRefusedSession', () => {
  it('logs out the session the token names, scope local, and logs nothing', async () => {
    await endRefusedSession(TOKEN, 'login', { userId: 'u-1' });
    expect(logout).toHaveBeenCalledExactlyOnceWith(TOKEN, 'local');
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['GoTrue refuses (its reply quotes the token)', () => new GoTrueLogoutError(500, JSON.stringify({ msg: `bad ${TOKEN}` })), 'gotrue 500'],
    ['GoTrue cannot be reached (the message quotes the token)', () => new AuthUpstreamUnavailableError(`logout ${TOKEN} timed out`), 'auth upstream unavailable'],
    ['any other throw (the message quotes the token)', () => new TypeError(`fetch ${TOKEN} failed`), 'TypeError'],
    ['a thrown non-error', () => TOKEN, 'string'],
  ])('%s: resolves, logs the kind with the caller fields, never the token', async (_, failure, kind) => {
    logout.mockRejectedValue(failure());
    await expect(endRefusedSession(TOKEN, 'invite accept', { inviteId: 'inv-1' })).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledExactlyOnceWith('invite accept: ending the refused session failed', { inviteId: 'inv-1', failure: kind }, 'Auth');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('refused-session-token');
  });

  it('a session already gone (403 session_not_found) is not a failure', async () => {
    logout.mockRejectedValue(new GoTrueLogoutError(403, JSON.stringify({ error_code: 'session_not_found' })));
    await endRefusedSession(TOKEN, 'login', {});
    expect(warn).not.toHaveBeenCalled();
  });
});
