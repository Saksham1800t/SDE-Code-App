import { describe, expect, it, beforeEach, vi } from 'vitest';

// Same vi.hoisted window stub as theme.test.ts, for the same reason.
vi.hoisted(() => {
  (globalThis as any).window = { api: undefined };
});

import { useAuthStore, authenticatedFetch } from './auth';
import { installFakeDesktopApi } from './testUtils/fakeDesktopApi';

const reply = (status: number, body: unknown = {}) => ({ ok: status >= 200 && status < 300, status, json: async () => body });

describe('useAuthStore session refresh', () => {
  beforeEach(() => {
    useAuthStore.setState(useAuthStore.getInitialState());
    useAuthStore.setState({ token: 'old', refreshToken: 'refresh', isAuthenticated: true, user: { username: 'a', email: 'a@b.c' } });
    installFakeDesktopApi({
      secureStoreGet: vi.fn(async () => 'refresh') as any,
      secureStoreSet: vi.fn(async () => {}) as any,
      secureStoreDelete: vi.fn(async () => {}) as any,
    });
    (globalThis as any).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  });

  it('stores the new tokens on success', async () => {
    (globalThis as any).fetch = vi.fn(async () => reply(200, { token: 'new', refreshToken: 'next' }));

    expect(await useAuthStore.getState().refreshSession()).toBe('new');
    expect(useAuthStore.getState()).toMatchObject({ token: 'new', refreshToken: 'next', isAuthenticated: true });
  });

  it.each([401, 403])('signs out when the server rejects the refresh token (%i)', async (status) => {
    (globalThis as any).fetch = vi.fn(async () => reply(status));

    expect(await useAuthStore.getState().refreshSession()).toBeNull();
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
  });

  it.each([429, 500, 502, 503])('stays signed in when the server answers %i', async (status) => {
    (globalThis as any).fetch = vi.fn(async () => reply(status));

    expect(await useAuthStore.getState().refreshSession()).toBeNull();
    expect(useAuthStore.getState()).toMatchObject({ token: 'old', isAuthenticated: true });
  });

  it('stays signed in when the connection drops', async () => {
    (globalThis as any).fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });

    expect(await useAuthStore.getState().refreshSession()).toBeNull();
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
  });

  it('tries again on a later request after a temporary failure', async () => {
    let serverDown = true;
    (globalThis as any).fetch = vi.fn(async (url: string, init?: any) => {
      if (url.endsWith('/refresh')) return serverDown ? reply(503) : reply(200, { token: 'new', refreshToken: 'next' });
      return init?.headers?.Authorization === 'Bearer new' ? reply(200) : reply(401);
    });

    expect((await authenticatedFetch('http://server/api/sync/pull')).status).toBe(401);
    serverDown = false;
    expect((await authenticatedFetch('http://server/api/sync/pull')).status).toBe(200);
  });
});
