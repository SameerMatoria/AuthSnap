import { describe, it, expect, vi, afterEach } from 'vitest';
import http from 'node:http';
import express from 'express';
import Fastify from 'fastify';
import fastifyCookie from '@fastify/cookie';
import { Hono } from 'hono';
import { AuthSnap } from '../src/index.js';
import { handleLogin, handleCallback } from '../src/core/route-handler.js';

const SECRET = 'test-secret-at-least-32-characters-long!';
const FORM = 'application/x-www-form-urlencoded';

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const appleIdToken = `${b64({ alg: 'RS256' })}.${b64({
  sub: 'apple-1',
  email: 'ada@example.com',
  email_verified: true,
})}.sig`;

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const makeAuth = (callbacks = {}) =>
  new AuthSnap({
    providers: {
      apple: { clientId: 'aid', clientSecret: 'asec' },
      twitter: { clientId: 'tid', clientSecret: 'tsec' },
      google: { clientId: 'gid', clientSecret: 'gsec' },
    },
    session: { secret: SECRET, secure: false },
    rateLimit: false,
    callbacks,
  });

const stubApple = () =>
  vi.stubGlobal('fetch', vi.fn(async () => json({ access_token: 'at', id_token: appleIdToken })));

afterEach(() => vi.unstubAllGlobals());

describe('Twitter: simultaneous logins', () => {
  it('sends each user their own code_verifier', async () => {
    const auth = makeAuth();
    const cb = 'http://localhost/auth/twitter/callback';
    const verifiers = {};
    vi.stubGlobal('fetch', vi.fn(async (url, opts) => {
      if (String(url).includes('oauth2/token')) {
        const body = new URLSearchParams(opts.body);
        verifiers[body.get('code')] = body.get('code_verifier');
        return json({ access_token: 'at' });
      }
      return json({ data: { id: '1', name: 'n', username: 'u' } });
    }));

    const alice = handleLogin(auth, 'twitter', cb);
    const bob = handleLogin(auth, 'twitter', cb); // starts before Alice comes back
    const challenge = (l) => new URL(l.redirectURL).searchParams.get('code_challenge');

    await handleCallback(auth, 'twitter', 'alice', alice.state, alice.state, cb);
    await handleCallback(auth, 'twitter', 'bob', bob.state, bob.state, cb);

    expect(verifiers.alice).toBe(challenge(alice));
    expect(verifiers.bob).toBe(challenge(bob));
  });
});

/** Each driver sends one request and returns { status, location, cookies }. */
const drivers = {
  async express(auth, { bodyParser = false } = {}) {
    const app = express();
    if (bodyParser) app.use(express.urlencoded({ extended: false }));
    app.use(auth.express());
    const server = app.listen(0);
    await new Promise((r) => server.once('listening', r));
    return {
      send: ({ method = 'GET', path, headers = {}, body }) =>
        new Promise((resolve, reject) => {
          const req = http.request({ port: server.address().port, method, path, headers }, (res) => {
            res.resume();
            res.on('end', () => resolve({
              status: res.statusCode,
              location: res.headers.location,
              cookies: res.headers['set-cookie'] || [],
            }));
          });
          req.on('error', reject);
          req.end(body);
        }),
      close: () => new Promise((r) => server.close(r)),
    };
  },
  async fastify(auth) {
    const app = Fastify();
    await app.register(fastifyCookie);
    await app.register(auth.fastify());
    return {
      send: async ({ method = 'GET', path, headers, body }) => {
        const res = await app.inject({ method, url: path, headers, payload: body });
        return {
          status: res.statusCode,
          location: res.headers.location,
          cookies: [res.headers['set-cookie'] || []].flat(),
        };
      },
      close: () => app.close(),
    };
  },
  async hono(auth) {
    const app = new Hono();
    app.route('', auth.hono()(Hono));
    return {
      send: async ({ method = 'GET', path, headers, body }) => {
        const res = await app.request(path, { method, headers, body });
        return {
          status: res.status,
          location: res.headers.get('location'),
          cookies: res.headers.getSetCookie(),
        };
      },
      close: async () => {},
    };
  },
};

const stateCookieOf = (res) => res.cookies.find((c) => c.startsWith('authsnap_state='));

describe.each(Object.keys(drivers))('%s adapter', (name) => {
  const withApp = async (auth, fn, opts) => {
    const app = await drivers[name](auth, opts);
    try { await fn(app); } finally { await app.close(); }
  };

  const appleLogin = async (app, extra = {}) => {
    const login = await app.send({ path: '/auth/apple' });
    const cookie = stateCookieOf(login);
    const state = new URL(login.location).searchParams.get('state');
    const res = await app.send({
      method: 'POST',
      path: '/auth/apple/callback',
      headers: { cookie: cookie?.split(';')[0] ?? '', 'content-type': FORM },
      body: new URLSearchParams({ code: 'c', state, ...extra }).toString(),
    });
    return { cookie, res };
  };

  it('sets a Lax state cookie for GET-callback providers', async () => {
    await withApp(makeAuth(), async (app) => {
      expect(stateCookieOf(await app.send({ path: '/auth/google' }))).toMatch(/SameSite=Lax/i);
    });
  });

  it('marks the Apple state cookie SameSite=None; Secure so the cross-site POST carries it', async () => {
    await withApp(makeAuth(), async (app) => {
      const cookie = stateCookieOf(await app.send({ path: '/auth/apple' }));
      expect(cookie).toMatch(/SameSite=None/i);
      expect(cookie).toMatch(/Secure/i);
    });
  });

  it('completes Apple login from the form POST, with the first-login name', async () => {
    stubApple();
    const onSuccess = vi.fn(() => ({ redirect: '/dashboard' }));
    await withApp(makeAuth({ onSuccess }), async (app) => {
      const { res } = await appleLogin(app, {
        user: JSON.stringify({ name: { firstName: 'Ada', lastName: 'Lovelace' } }),
      });
      expect(res.location).toBe('/dashboard');
      expect(res.cookies.some((c) => c.startsWith('authsnap_session='))).toBe(true);
      expect(onSuccess.mock.calls[0][0]).toMatchObject({ id: 'apple-1', name: 'Ada Lovelace' });
    });
  });

  it('completes a repeat Apple login, where Apple sends no user field', async () => {
    stubApple();
    const onSuccess = vi.fn(() => ({ redirect: '/dashboard' }));
    await withApp(makeAuth({ onSuccess }), async (app) => {
      expect((await appleLogin(app)).res.location).toBe('/dashboard');
      expect(onSuccess.mock.calls[0][0].name).toBe('ada');
    });
  });

  it('ignores a malformed user field', async () => {
    stubApple();
    await withApp(makeAuth({ onSuccess: () => ({ redirect: '/dashboard' }) }), async (app) => {
      expect((await appleLogin(app, { user: '{bad' })).res.location).toBe('/dashboard');
    });
  });

  it('rejects an Apple POST whose state does not match the cookie', async () => {
    stubApple();
    await withApp(makeAuth(), async (app) => {
      const { res } = await appleLogin(app, { state: 'forged' });
      expect(res.location).toBe('/auth/error');
      expect(fetch).not.toHaveBeenCalled();
    });
  });
});

it('express: Apple login also works when the app already parses form bodies', async () => {
  stubApple();
  const app = await drivers.express(
    makeAuth({ onSuccess: () => ({ redirect: '/dashboard' }) }), { bodyParser: true });
  try {
    const login = await app.send({ path: '/auth/apple' });
    const res = await app.send({
      method: 'POST',
      path: '/auth/apple/callback',
      headers: { cookie: stateCookieOf(login).split(';')[0], 'content-type': FORM },
      body: new URLSearchParams({
        code: 'c', state: new URL(login.location).searchParams.get('state'),
      }).toString(),
    });
    expect(res.location).toBe('/dashboard');
  } finally { await app.close(); }
});
