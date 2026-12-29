import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vite-plus/test';
import { getPlatformProxy, type PlatformProxy } from 'wrangler';
import { defaultSettings } from '../lib/contract';
import { handleApi } from './api';
import type { Archive } from './archive';

const origin = 'https://studio.test';
const ip = '192.0.2.24';
const proof = { success: true, hostname: 'studio.test', action: 'generate' };
const verify = vi.fn(async (_url: RequestInfo | URL, _init: RequestInit | undefined, cdata: string) =>
  Response.json({ ...proof, cdata }),
);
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
    GENERATION_PAUSED: 'false',
    APP_ORIGIN: origin,
    OPENAI_API_KEY: 'test',
    TURNSTILE_SITE_KEY: 'widget',
    TURNSTILE_SECRET_KEY: 'secret',
    IMAGE_RELAY_ORIGIN: '',
  };
  const sql =
    readFileSync('drizzle/0004_generation_limits.sql', 'utf8') +
    readFileSync('drizzle/0005_image_quotas.sql', 'utf8') +
    readFileSync('drizzle/0006_generation_ip_bans.sql', 'utf8') +
    readFileSync('drizzle/0007_prompt_quotas.sql', 'utf8');
  await env.DB.batch(
    sql
      .split(';')
      .filter((x) => x.trim())
      .map((x) => env.DB.prepare(x)),
  );
}, 20000);
beforeEach(async () => {
  await env.DB.prepare('DELETE FROM generation_limits').run();
  await env.DB.prepare('DELETE FROM generation_hourly_rejections').run();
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

async function session(addr = ip) {
  const response = await handleApi(
    new Request(origin + '/api/rpc/config', {
      method: 'POST',
      headers: {
        origin,
        'cf-connecting-ip': addr,
        'user-agent': 'browser-a',
        'content-type': 'application/json',
      },
      body: '{}',
    }),
    env,
  );
  const settings = (await response.json()) as { json: { turnstileCData: string } };
  return { cookie: response.headers.get('set-cookie') ?? '', data: settings.json.turnstileCData };
}
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aUe0AAAAASUVORK5CYII=',
  'base64',
);
async function generate(
  token: string = crypto.randomUUID(),
  addr = ip,
  config = env,
  options?: { n: number; refs: string[]; headers: Record<string, string>; prompt?: string },
) {
  const { n, refs, headers } = options ?? { n: 1, refs: [], headers: {} };
  const { cookie, data } = await session(addr);
  const body = new FormData();
  body.set(
    'payload',
    JSON.stringify({
      requestId: crypto.randomUUID(),
      turnstileToken: token || undefined,
      settings: {
        ...defaultSettings,
        mode: refs.length ? 'edit' : 'generate',
        prompt: options?.prompt ?? crypto.randomUUID(),
        n,
        stream: false,
        partial_images: 0,
      },
    }),
  );
  refs.forEach((ref, i) =>
    body.append(
      'image',
      new File([Buffer.concat([png, Buffer.from(ref)])], 'image-' + i + '.png', { type: 'image/png' }),
    ),
  );
  const request = new Request(origin + '/api/generate', {
    method: 'POST',
    headers: {
      origin,
      'cf-connecting-ip': addr,
      cookie: cookie.split(';')[0],
      'user-agent': 'browser-a',
      ...headers,
    },
    body,
  });
  return handleApi(request, config, {
    archive,
    verifyFetcher: (url, init) => verify(url, init, data),
    fetcher: options
      ? async () => Response.json({ data: Array.from({ length: n }, () => ({ b64_json: 'aGVsbG8=' })) })
      : upstream,
  });
}
function issue(n: number, addr: string, refs: string[] = [], headers: Record<string, string> = {}) {
  return generate(crypto.randomUUID(), addr, env, { n, refs, headers });
}
async function consume(response: Response) {
  expect(response.status).toBe(200);
  expect(await response.text()).toContain('"type":"done"');
}
it('binds the challenge to the HttpOnly browser session and client context', async () => {
  const a = await session(),
    b = await session();
  expect(a.cookie).toMatch(/^__Host-/);
  expect(a.cookie).toContain('Secure');
  expect(a.cookie).toContain('HttpOnly');
  expect(a.cookie).toContain('SameSite=Strict');
  expect(a.data).toMatch(/^[a-f0-9]{64}$/);
  expect(a.data).not.toBe(b.data);
  for (const headers of [
    { cookie: '' },
    { cookie: b.cookie.split(';')[0] },
    { 'user-agent': 'browser-b' },
    { 'cf-connecting-ip': '192.0.2.99' },
  ] as Record<string, string>[]) {
    expect((await issue(1, ip, [], headers)).status).toBe(403);
  }
  expect(archive.reserve).not.toHaveBeenCalled();
  await consume(await issue(1, ip));
});
it('counts requested output images including multi-image attempts before contacting the provider', async () => {
  await consume(await issue(3, ip));
  expect((await issue(2, ip)).status).toBe(429);
  await consume(await issue(1, ip));
  expect((await issue(1, ip)).status).toBe(429);
  expect(archive.reserve).toHaveBeenCalledTimes(2);
  now += 60000;
  await consume(await issue(2, ip));
});
it('counts each distinct reference once across addresses, names, order and sets', async () => {
  await consume(await issue(3, ip, ['a', 'a', 'b']));
  await consume(await issue(1, '192.0.2.26', ['b', 'a']));
  const blocked = await issue(1, '192.0.2.33', ['c', 'a']);
  expect(blocked.status).toBe(429);
  expect(await blocked.text()).toContain('参考图');
  expect(archive.reserve).toHaveBeenCalledTimes(2);
  expect(archive.saveReference).toHaveBeenCalledTimes(5);
  await consume(await issue(3, '192.0.2.33', ['c']));
  now += 60000;
  await consume(await issue(2, ip, ['a']));
});
it('atomically limits competing submissions of a shared reference across IPs', async () => {
  const rs = await Promise.all([issue(3, ip, ['x']), issue(3, '192.0.2.33', ['x'])]);
  expect(rs.map((r) => r.status).sort()).toEqual([200, 429]);
  await Promise.all(rs.map((r) => r.text()));
  expect(archive.reserve).toHaveBeenCalledOnce();
});
it.each([
  [10, 3600000],
  [20, 86400000],
])(
  'applies the %i-image budget per reference and expires old links',
  async (limit, window) => {
    const count = Math.ceil(limit / 3);
    for (let i = 0; i < count; i++) {
      await consume(await issue(Math.min(3, limit - 3 * i), '192.0.2.' + (i + 1), ['common']));
      now += Math.floor(window / count);
    }
    now += window % count;
    now--;
    expect((await issue(1, '192.0.2.200', ['common'])).status).toBe(429);
    now++;
    await consume(await issue(3, '192.0.2.200', ['common']));
    if (limit === 20)
      expect(await env.DB.prepare('SELECT count(*) FROM generation_limit_references').first('count(*)')).toBe(
        count,
      );
  },
  20000,
);
it('keeps quotas intact on token reuse with different reference files', async () => {
  const options = { n: 1, refs: ['one'], headers: {} };
  await consume(await generate('same', ip, env, options));
  const replay = await generate('same', '192.0.2.26', env, { ...options, refs: ['two'] });
  expect(replay.status).toBe(403);
  expect(await env.DB.prepare('SELECT count(*) FROM generation_limit_references').first('count(*)')).toBe(1);
});
async function complete() {
  const response = await generate();
  expect(response.status).toBe(200);
  expect(await response.text()).toContain('"type":"done"');
}
const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

function submitPrompt(prompt: string, addr: string, n: number, refs: string[] = []) {
  return generate(crypto.randomUUID(), addr, env, { n, prompt, refs, headers: {} });
}

it('shares a trimmed prompt budget across IPs, generation and edits without charging other prompts', async () => {
  const prompt = '画一杯蓝色的茶';
  await consume(await submitPrompt('  ' + prompt + '\n', ip, 3));
  await consume(await submitPrompt(prompt, '192.0.2.25', 1, ['one']));
  for (let i = 0; i < 6; i++) {
    const denied = await submitPrompt(prompt, '192.0.2.26', 1, ['two']);
    expect(denied.status).toBe(429);
    expect(await denied.text()).toContain('提示词');
  }
  expect(archive.reserve).toHaveBeenCalledTimes(2);
  expect(archive.saveReference).toHaveBeenCalledOnce();
  expect(await env.DB.prepare('SELECT count(*) FROM generation_hourly_rejections').first('count(*)')).toBe(0);
  const limits = await env.DB.prepare('SELECT * FROM generation_limits').all();
  expect(limits.results).toHaveLength(2);
  expect(limits.results[0].prompt_hash).toMatch(/^[a-f0-9]{64}$/);
  expect(limits.results[1].prompt_hash).toBe(limits.results[0].prompt_hash);
  expect(JSON.stringify(limits.results)).not.toContain(prompt);
  await consume(await submitPrompt(prompt + '！', '192.0.2.26', 3, ['two']));
  now += minute;
  await consume(await submitPrompt(prompt, ip, 3));
});

it('atomically admits only one competing three-image batch for the same prompt', async () => {
  const rs = await Promise.all([submitPrompt('sky', ip, 3), submitPrompt('sky', '192.0.2.33', 3, ['x'])]);
  expect(rs.map((r) => r.status).sort()).toEqual([200, 429]);
  await Promise.all(rs.map((r) => r.text()));
  expect(archive.reserve).toHaveBeenCalledOnce();
  await consume(await submitPrompt('sky', '192.0.2.34', 1));
});

it.each([
  [10, hour],
  [20, day],
])('enforces the rolling %i-image prompt limit across addresses', async (limit, window) => {
  const count = Math.ceil(limit / 3);
  const start = now;
  for (let i = 0; i < count; i++) {
    now = start + Math.floor((i * window) / count);
    await consume(
      await submitPrompt('repeat', '192.0.2.' + (i + 1), Math.min(3, limit - 3 * i), [String(i)]),
    );
  }
  now = start + window - 1;
  const response = await submitPrompt('repeat', '192.0.2.90', 1);
  expect(response.status).toBe(429);
  expect(await response.text()).toContain('提示词');
  now++;
  await consume(await submitPrompt('repeat', '192.0.2.90', 3));
});

async function fillHour() {
  for (let i = 0; i < 10; i++) {
    await consume(await issue(3, ip));
    now += minute;
  }
}

async function triggerBan() {
  for (let i = 0; i < 5; i++) {
    const limited = await generate();
    expect(limited.status).toBe(429);
    expect(await limited.text()).toContain('每小时');
  }
  const banned = await generate();
  expect(banned.status).toBe(429);
  expect(await banned.text()).toContain('临时封禁');
}

it('escalates IP bans for repeated hourly rejections and releases at each exact expiry', async () => {
  for (const duration of [2 * hour, day, 7 * day]) {
    await fillHour();
    await triggerBan();
    const until = await env.DB.prepare(
      'SELECT max(banned_until) AS expiry FROM generation_hourly_rejections',
    ).first('expiry');
    expect(until).toBe(now + duration);
    await consume(await issue(1, '192.0.2.25'));
    now += duration - 1;
    const denied = await issue(1, ip, ['new']);
    expect(denied.status).toBe(429);
    expect(await denied.text()).toContain('临时封禁');
    now++;
  }
  await complete();
  expect(await env.DB.prepare('SELECT count(*) FROM generation_hourly_rejections').first('count(*)')).toBe(0);
}, 20000);

it('expires past attempts and bans exactly at the rolling 10-minute, 24-hour and 7-day boundaries', async () => {
  await fillHour();
  expect((await generate()).status).toBe(429);
  now += 10 * minute;
  await triggerBan();
  const first = now;
  now = first + day - 10 * minute;
  await fillHour();
  await triggerBan();
  const bans = await env.DB.prepare(
    'SELECT banned_until - rejected_at AS duration FROM generation_hourly_rejections WHERE banned_until IS NOT NULL',
  ).all();
  expect(bans.results).toEqual([{ duration: 2 * hour }, { duration: 2 * hour }]);
  now = first + 7 * day - 10 * minute;
  await fillHour();
  await triggerBan();
  now += 2 * hour;
  await complete();
}, 20000);

it('counts each verified submission once and creates only one ban under concurrent retries', async () => {
  await fillHour();
  for (let i = 0; i < 6; i++) await generate('same-rejection');
  for (let i = 0; i < 6; i++) expect((await generate('')).status).toBe(403);
  expect(await env.DB.prepare('SELECT count(*) FROM generation_hourly_rejections').first('count(*)')).toBe(1);
  const retries = await Promise.all(Array.from({ length: 10 }, () => generate()));
  expect(retries.every((r) => r.status === 429)).toBe(true);
  const result = await env.DB.prepare(
    'SELECT count(*) attempts, count(banned_until) bans FROM generation_hourly_rejections',
  ).first();
  expect(result).toEqual({ attempts: 6, bans: 1 });
  expect(archive.reserve).toHaveBeenCalledTimes(10);
  expect(upstream).not.toHaveBeenCalled();
  expect((await generate('same-rejection', '192.0.2.25')).status).toBe(403);
  now += 2 * hour;
  await complete();
});

it('does not count busy, per-minute or shared reference denials toward IP bans', async () => {
  const active = await generate();
  for (let i = 0; i < 6; i++) expect((await generate()).status).toBe(429);
  await consume(active);
  await consume(await issue(3, ip));
  for (let i = 0; i < 6; i++) expect((await generate()).status).toBe(429);
  for (const n of [3, 3, 3, 1]) {
    now += minute;
    await consume(await issue(n, '192.0.2.25', ['shared']));
  }
  now += minute;
  for (let i = 0; i < 6; i++) {
    const denied = await issue(1, ip, ['shared']);
    expect(denied.status).toBe(429);
    expect(await denied.text()).toContain('参考图');
  }
  expect(await env.DB.prepare('SELECT count(*) FROM generation_hourly_rejections').first('count(*)')).toBe(0);
  await consume(await issue(1, ip, ['different']));
});

it('does not count daily limits as hourly retries', async () => {
  await complete();
  const key = await env.DB.prepare('SELECT ip_hash FROM generation_limits').first<string>('ip_hash');
  const seed = env.DB.prepare(
    'INSERT INTO generation_limits (token_hash,ip_hash,started_at,finished_at,image_count) VALUES (?,?,?,?,3)',
  );
  await env.DB.batch(
    Array.from({ length: 33 }, (_, i) => {
      const start = now - (i + 1) * 30 * minute;
      return seed.bind(String(i), key, start, start);
    }),
  );
  for (let i = 0; i < 6; i++) {
    const denied = await generate();
    expect(denied.status).toBe(429);
    expect(await denied.text()).toContain('24 小时');
  }
  expect(await env.DB.prepare('SELECT count(*) FROM generation_hourly_rejections').first('count(*)')).toBe(0);
});

it('fails closed before reserving, writing images or generating', async () => {
  expect((await generate('')).status).toBe(403);
  expect((await generate('abc', ip, { ...env, TURNSTILE_SECRET_KEY: '' })).status).toBe(503);
  expect((await generate('abc', '')).status).toBe(403);
  expect(verify).not.toHaveBeenCalled();
  for (const body of [
    proof,
    { ...proof, cdata: 'wrong' },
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
