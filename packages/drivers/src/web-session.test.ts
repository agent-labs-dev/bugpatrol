import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebDriver } from './web.js';

let server: Server | undefined;
let driver: WebDriver | undefined;
let dir: string | undefined;

const viewport = { width: 640, height: 400 };

/** A page whose title says whether the request carried the session cookie. */
function page(request: { headers: { cookie?: string } }): string {
  return `<title>${request.headers.cookie?.includes('session=abc') ? 'signed in' : 'signed out'}</title>`;
}

async function listen(app: Server, scheme: 'http' | 'https' = 'http'): Promise<string> {
  server = app;
  await new Promise<void>((done) => app.listen(0, '127.0.0.1', done));
  return `${scheme}://127.0.0.1:${(app.address() as AddressInfo).port}/`;
}

afterEach(async () => {
  await driver?.close();
  server?.closeAllConnections();
  await new Promise((done) => (server ? server.close(done) : done(undefined)));
  if (dir) rmSync(dir, { recursive: true, force: true });
  driver = server = dir = undefined;
});

describe('a session the browser starts with', () => {
  it('sends connect.cookies to the app', { timeout: 30_000 }, async () => {
    const url = await listen(createHttpServer((request, response) => response.end(page(request))));
    driver = new WebDriver({ url, viewport, cookies: { session: 'abc' } });
    await driver.connect();
    expect((await driver.observe()).title).toBe('signed in');
  });

  it('scopes connect.cookies to the origin, not the connect URL path', { timeout: 30_000 }, async () => {
    const url = await listen(
      createHttpServer((request, response) => {
        if (request.url === '/') return response.end(page(request));
        response.writeHead(302, { location: '/' }).end();
      }),
    );
    driver = new WebDriver({ url: `${url}deep/login`, viewport, cookies: { session: 'abc' } });
    await driver.connect();
    expect((await driver.observe()).title).toBe('signed in');
  });

  it('is signed out without them', { timeout: 30_000 }, async () => {
    const url = await listen(createHttpServer((request, response) => response.end(page(request))));
    driver = new WebDriver({ url, viewport });
    await driver.connect();
    expect((await driver.observe()).title).toBe('signed out');
  });

  it('starts from a storage state file', { timeout: 30_000 }, async () => {
    const url = await listen(createHttpServer((request, response) => response.end(page(request))));
    dir = mkdtempSync(join(tmpdir(), 'bugpatrol-state-'));
    const storageState = join(dir, 'state.json');
    writeFileSync(
      storageState,
      JSON.stringify({
        cookies: [
          {
            name: 'session',
            value: 'abc',
            domain: '127.0.0.1',
            path: '/',
            expires: -1,
            httpOnly: false,
            secure: false,
            sameSite: 'Lax',
          },
        ],
        origins: [],
      }),
    );
    driver = new WebDriver({ url, viewport, storageState });
    await driver.connect();
    expect((await driver.observe()).title).toBe('signed in');
  });
});

describe('a self-signed certificate', () => {
  function selfSigned(): { key: string; cert: string } {
    dir = mkdtempSync(join(tmpdir(), 'bugpatrol-cert-'));
    mkdirSync(dir, { recursive: true });
    const key = join(dir, 'key.pem');
    const cert = join(dir, 'cert.pem');
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'rsa:2048',
        '-nodes',
        '-keyout',
        key,
        '-out',
        cert,
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
      ],
      {
        stdio: 'ignore',
      },
    );
    return { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') };
  }

  it('stops the load unless connect.acceptSelfSignedCertificate is set', { timeout: 30_000 }, async () => {
    const url = await listen(
      createHttpsServer(selfSigned(), (_request, response) => response.end('<title>App</title>')),
      'https',
    );
    driver = new WebDriver({ url, viewport });
    await expect(driver.connect()).rejects.toThrow(/did not load/);
  });

  it('loads the app once it is set', { timeout: 30_000 }, async () => {
    const url = await listen(
      createHttpsServer(selfSigned(), (_request, response) => response.end('<title>App</title>')),
      'https',
    );
    driver = new WebDriver({ url, viewport, acceptSelfSignedCertificate: true });
    await driver.connect();
    expect((await driver.observe()).title).toBe('App');
  });
});
