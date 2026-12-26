import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vite-plus/test';
import { getPlatformProxy, type PlatformProxy } from 'wrangler';
import { defaultSettings } from '../lib/contract';
import { handleApi } from './api';
import type { Archive } from './archive';

const origin = 'https://studio.test';
const ip = '192.0.2.24';
const proof = { success: true, hostname: 'studio.test', action: 'generate' };
const verify = vi.fn<typeof fetch>(async () => Response.json(proof));
const success = () => Response.json({ data: [{ b64_json: 'aGVsbG8=' }] });
const upstream = vi.fn<typeof fetch>(async () => success());
const archive: Archive = {
  reserve: vi.fn(async () => true),
  saveReference: vi.fn(async () => {}),
  save: vi.fn(async () => 'image-id'),
  finish: vi.fn(async () => {}),
};
let platform: PlatformProxy<Env>;
let env: Env;
let now = 0;
beforeAll(async () => {
  platform = await getPlatformProxy<Env>({ persist: false, remoteBindings: false });
  env = {
    ...platform.env,
    APP_ORIGIN: origin,
    OPENAI_API_KEY: 'test',
    TURNSTILE_SITE_KEY: 'widget',
    TURNSTILE_SECRET_KEY: 'secret',
    IMAGE_RELAY_ORIGIN: '',
  };
  const sql = readFileSync('drizzle/0004_generation_limits.sql', 'utf8');
  await env.DB.batch(
    sql
      .split(';')
      .filter((x) => x.trim())
      .map((x) => env.DB.prepare(x)),
  );
}, 20000);
beforeEach(async () => {
  await env.DB.prepare('DELETE FROM generation_limits').run();
  vi.clearAllMocks();
  now = Date.now();
  vi.spyOn(Date, 'now').mockImplementation(() => now);
  return () => {
    vi.restoreAllMocks();
  };
});
afterAll(async () => {
  await platform?.dispose();
});

function generate(token: string | undefined = crypto.randomUUID(), addr = ip, config = env) {
  const body = new FormData();
  body.set(
    'payload',
    JSON.stringify({
      requestId: crypto.randomUUID(),
      settings: { ...defaultSettings, prompt: 'test', stream: false, partial_images: 0 },
      turnstileToken: token || undefined,
    }),
  );
  const request = new Request(origin + '/api/generate', {
    method: 'POST',
    headers: { origin, 'cf-connecting-ip': addr },
    body,
  });
  return handleApi(request, config, { fetcher: upstream, verifyFetcher: verify, archive });
}
async function complete() {
  const response = await generate();
  expect(response.status).toBe(200);
  expect(await response.text()).toContain('"type":"done"');
}
it('fails closed before reserving, writing images or generating', async () => {
  expect((await generate('')).status).toBe(403);
  expect((await generate('abc', ip, { ...env, TURNSTILE_SECRET_KEY: '' })).status).toBe(503);
  expect((await generate('abc', '')).status).toBe(403);
  expect(verify).not.toHaveBeenCalled();
  for (const body of [
    { ...proof, success: false },
    { ...proof, hostname: 'other.test' },
    { ...proof, action: 'login' },
    { ...proof, metadata: { result_with_testing_key: true } },
  ]) {
    verify.mockResolvedValueOnce(Response.json(body));
    expect((await generate()).status).toBe(403);
  }
  verify.mockResolvedValueOnce(Response.redirect('https://other.test'));
  expect((await generate()).status).toBe(503);
  expect(verify.mock.calls.at(-1)?.[1]?.redirect).toBe('manual');
  verify.mockRejectedValueOnce(new Error('offline'));
  expect((await generate()).status).toBe(503);
  expect(archive.reserve).not.toHaveBeenCalled();
  expect(upstream).not.toHaveBeenCalled();
  expect(await env.DB.prepare('SELECT count(*) AS n FROM generation_limits').first('n')).toBe(0);
});
it('does not generate when the limit store is unavailable', async () => {
  const db = new Proxy(env.DB, {
    get(target, key) {
      if (key === 'batch')
        return async () => {
          throw new Error('offline');
        };
      return Reflect.get(target, key);
    },
  });
  expect((await generate('proof', ip, { ...env, DB: db })).status).toBe(503);
  expect(archive.reserve).not.toHaveBeenCalled();
  expect(upstream).not.toHaveBeenCalled();
});
it('allows another request when three moderation blocks fall outside the streak window', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  for (let i = 0; i < 3; i++) {
    upstream.mockResolvedValueOnce(Response.json({ error: { code: 'moderation_blocked' } }, { status: 400 }));
    expect((await generate()).status).toBe(502);
    now += 301000;
  }
  await complete();
});
it('sends the challenge only to Cloudflare and rejects concurrent replay across IPs', async () => {
  const token = 'private-proof';
  const rs = await Promise.all([generate(token), generate(token, '192.0.2.25')]);
  expect(rs.map((x) => x.status).sort()).toEqual([200, 403]);
  await Promise.all(rs.map((r) => r.text()));
  expect(verify.mock.calls[0][0]).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
  expect(verify.mock.calls.map((call) => JSON.parse(String(call[1]?.body)))).toContainEqual({
    secret: 'secret',
    response: token,
    remoteip: ip,
  });
  expect(upstream).toHaveBeenCalledOnce();
  expect(JSON.stringify(upstream.mock.calls)).not.toContain(token);
  expect(JSON.stringify(vi.mocked(archive.reserve).mock.calls)).not.toContain(token);
  const stored = JSON.stringify((await env.DB.prepare('SELECT * FROM generation_limits').all()).results);
  expect(stored).not.toContain(token);
  expect(stored).not.toContain(ip);
});
it('admits one simultaneous request per IP until stream completion or cancellation', async () => {
  const results = await Promise.all([generate(), generate(), generate()]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 429, 429]);
  expect(upstream).toHaveBeenCalledOnce();
  const other = await generate('another', '192.0.2.25');
  expect(other.status).toBe(200);
  await other.text();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await results.find((r) => r.ok)!.body!.cancel();
  await complete();
});
it('expires an abandoned lease even if the stream is never consumed', async () => {
  const stalled = await generate();
  now += 241000;
  await complete();
  await stalled.text();
});
it.each([
  [4, 60000],
  [30, 3600000],
  [100, 86400000],
])('enforces a rolling %i request window and expires its oldest entry', async (limit, window) => {
  await complete();
  const key = await env.DB.prepare('SELECT ip_hash FROM generation_limits').first<string>('ip_hash');
  const step = Math.floor(window / limit);
  const seed = env.DB.prepare(
    'INSERT INTO generation_limits (token_hash,ip_hash,started_at,finished_at) VALUES (?,?,?,?)',
  );
  await env.DB.batch(
    Array.from({ length: limit - 1 }, (_, i) =>
      seed.bind(String(i), key, now + step * (i + 1), now + step * (i + 1)),
    ),
  );
  now += window - 1;
  expect((await generate()).status).toBe(429);
  now++;
  await complete();
  if (limit === 100)
    expect(await env.DB.prepare('SELECT count(*) FROM generation_limits').first('count(*)')).toBe(100);
});
it('counts consecutive moderation blocks across HTTP and streamed errors, then lifts the cooldown', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const error = { code: 'moderation_blocked' };
  for (const status of [400, 200, 400]) {
    upstream.mockResolvedValueOnce(
      status === 400
        ? Response.json({ error }, { status })
        : Response.json({ data: [{ type: 'error', error }] }),
    );
    expect(await (await generate()).text()).toContain('审核');
    now += 30000;
  }
  const limited = await generate();
  expect(limited.status).toBe(429);
  expect(await limited.text()).toContain('审核');
  now += 870000;
  await complete();
});
it('breaks the moderation streak on a successful result', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  for (const blocked of [true, true, false, true]) {
    if (blocked)
      upstream.mockResolvedValueOnce(
        Response.json({ error: { code: 'moderation_blocked' } }, { status: 400 }),
      );
    await (await generate()).text();
    now += 30000;
  }
  await complete();
});
