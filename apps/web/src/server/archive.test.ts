import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { afterAll, beforeAll, expect, it, vi } from 'vite-plus/test';
import { getPlatformProxy, type PlatformProxy } from 'wrangler';
import { defaultSettings } from '../lib/contract';
import { createArchive, type Archive } from './archive';
import { handleApi } from './api';

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aUe0AAAAASUVORK5CYII=',
  'base64',
);
const file = (data: Buffer) => new File([new Uint8Array(data)], 'reference.png', { type: 'image/png' });
const payload = (data: Buffer) => ({
  chunks: [data.subarray(0, 3), data.subarray(3)],
  byteLength: data.length,
});
let platform: PlatformProxy<Env>;
let env: Env;
let archive: Archive;

beforeAll(async () => {
  platform = await getPlatformProxy<Env>({ persist: false, remoteBindings: false });
  const bucket = platform.env.IMAGES;
  // The Node proxy cannot transfer the length of a workerd FixedLengthStream.
  const put = async (key: string, body: ReadableStream | Blob, options: R2PutOptions) => {
    const bytes = await new Response(body).arrayBuffer();
    return bucket.put(key, bytes, options);
  };
  env = {
    ...platform.env,
    IMAGES: new Proxy(bucket, {
      get(target, key) {
        return key === 'put' ? put : Reflect.get(target, key);
      },
    }),
  };
  vi.stubGlobal('FixedLengthStream', function () {
    return new TransformStream();
  });
  archive = createArchive(env);
  for (const name of readdirSync('drizzle')
    .filter((n) => n.endsWith('.sql'))
    .sort()) {
    const statements = readFileSync(`drizzle/${name}`, 'utf8')
      .split(';')
      .filter((s) => s.trim());
    await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
    if (name === '0002_request_settings.sql') {
      await archive.reserve('legacy', defaultSettings);
      await env.IMAGES.put('legacy-0.png', 'legacy');
      await env.DB.prepare(
        "INSERT INTO images VALUES ('legacy-0', 'legacy', 'legacy-0.png', 'image/png', 6)",
      ).run();
    }
  }
}, 20000);

afterAll(async () => {
  vi.unstubAllGlobals();
  await platform?.dispose();
});

function traceArchive() {
  const calls: string[] = [];
  const IMAGES = new Proxy(env.IMAGES, {
    get(target, method) {
      const value = Reflect.get(target, method);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        calls.push(String(method));
        return Reflect.apply(value, target, args);
      };
    },
  });
  return { storage: createArchive({ DB: env.DB, IMAGES }), calls };
}

it('reuses D1 hits for references and outputs without accessing R2, even with a same-size legacy row', async () => {
  const data = Buffer.from('already indexed');
  const sha256 = createHash('sha256').update(data).digest('hex');
  const oldKey = 'sha256/' + sha256;
  await env.DB.prepare('INSERT INTO image_objects (object_key, bytes, sha256) VALUES (?, ?, NULL), (?, ?, ?)')
    .bind('unknown.png', data.length, oldKey, data.length, sha256)
    .run();
  await archive.reserve('cached', defaultSettings);
  const { storage, calls } = traceArchive();
  await storage.saveReference('cached', 0, file(data));
  await storage.save('cached', 0, defaultSettings, payload(data));
  expect(calls).toEqual([]);
  expect(
    await env.DB.prepare("SELECT object_key FROM image_references WHERE request_id='cached'").raw(),
  ).toEqual([[oldKey]]);
  expect(await env.DB.prepare("SELECT object_key FROM images WHERE request_id='cached'").raw()).toEqual([
    [oldKey],
  ]);
});

it('shares reference and output bytes across requests without merging slots or retrying generation', async () => {
  const origin = 'http://127.0.0.1:4327';
  const fetcher = vi.fn(async () => Response.json({ data: [{ b64_json: png.toString('base64') }] }));
  const cfg = {
    ...env,
    GENERATION_PAUSED: 'false',
    APP_ORIGIN: origin,
    OPENAI_API_KEY: 'test',
    IMAGE_RELAY_ORIGIN: '',
    TURNSTILE_SECRET_KEY: 'test',
  };
  const setup = await handleApi(
    new Request(origin + '/api/rpc/config', {
      method: 'POST',
      headers: { origin, 'CF-Connecting-IP': '192.0.2.1', 'content-type': 'application/json' },
      body: '{}',
    }),
    cfg,
  );
  const cookie = setup.headers.get('set-cookie')!.split(';')[0];
  const {
    json: { turnstileCData },
  } = (await setup.json()) as { json: { turnstileCData: string } };
  const ids = [crypto.randomUUID(), crypto.randomUUID()];
  for (const requestId of ids) {
    const body = new FormData();
    body.set(
      'payload',
      JSON.stringify({
        requestId,
        turnstileToken: crypto.randomUUID(),
        settings: { ...defaultSettings, mode: 'edit', prompt: 'blue' },
      }),
    );
    body.append('image', file(png));
    body.append('image', file(png));
    const response = await handleApi(
      new Request(`${origin}/api/generate`, {
        method: 'POST',
        headers: { origin, cookie, 'CF-Connecting-IP': '192.0.2.1' },
        body,
      }),
      cfg,
      {
        fetcher,
        verifyFetcher: async () =>
          Response.json({ success: true, hostname: '127.0.0.1', action: 'generate', cdata: turnstileCData }),
      },
    );
    expect(await response.text()).toContain('"archived":true');
  }
  expect(fetcher).toHaveBeenCalledTimes(2);
  const key = 'sha256/' + createHash('sha256').update(png).digest('hex') + '.png';
  const records = await env.DB.prepare(
    'SELECT request_id, position, object_key FROM image_references WHERE request_id IN (?, ?) ORDER BY request_id, position',
  )
    .bind(...ids)
    .raw();
  expect(records).toEqual(
    ids.sort().flatMap((id) => [
      [id, 0, key],
      [id, 1, key],
    ]),
  );
  const outputs = await env.DB.prepare(
    'SELECT id, object_key FROM images WHERE request_id IN (?, ?) ORDER BY id',
  )
    .bind(...ids)
    .raw();
  expect(outputs).toEqual(ids.map((id) => [id + '-0', key]));
  expect((await env.IMAGES.list()).objects.filter((o) => o.size === png.length).map((o) => o.key)).toEqual([
    key,
  ]);
});

it('reuses legacy bytes only after comparing the actual contents', async () => {
  await archive.reserve('edit', defaultSettings);
  await archive.saveReference('edit', 1, file(Buffer.from('newest')));
  await archive.saveReference('edit', 0, file(Buffer.from('legacy')));
  const rows = await env.DB.prepare(
    "SELECT object_key FROM image_references WHERE request_id='edit' ORDER BY position",
  ).raw();
  expect(rows).toEqual([['legacy-0.png'], [expect.stringMatching(/^sha256\/[a-f0-9]{64}\.png$/)]]);
});

it.each([
  ['jpeg', 'image/jpeg', 'jpg'],
  ['webp', 'image/webp', 'webp'],
  ['gif', 'image/gif', 'gif'],
  ['svg', 'image/svg+xml', 'svg'],
] as const)('stores %s with its file extension and MIME type', async (format, mime, extension) => {
  const data = Buffer.from('output-' + format);
  const sha256 = createHash('sha256').update(data).digest('hex');
  const key = `sha256/${sha256}.${extension}`;
  await archive.reserve(format, defaultSettings);
  await archive.save(format, 0, { ...defaultSettings, output_format: format }, payload(data));
  expect((await env.IMAGES.head(key))?.httpMetadata?.contentType).toBe(mime);
  expect(
    await env.DB.prepare('SELECT object_key FROM images WHERE request_id = ?')
      .bind(format)
      .first('object_key'),
  ).toBe(key);
  if (format === 'jpeg' || format === 'webp') {
    const { storage, calls } = traceArchive();
    await storage.saveReference(format, 0, new File([data], 'upload.png', { type: mime }));
    expect(calls).toEqual([]);
    expect(
      await env.DB.prepare('SELECT object_key FROM image_references WHERE request_id = ?')
        .bind(format)
        .first('object_key'),
    ).toBe(key);
  }
});

it('recovers an unindexed R2 upload without overwriting it', async () => {
  const data = Buffer.from('pending');
  const sha256 = createHash('sha256').update(data).digest('hex');
  const key = 'sha256/' + sha256 + '.png';
  const existing = await env.IMAGES.put(key, data, { sha256 });
  await archive.reserve('pending', defaultSettings);
  const { storage, calls } = traceArchive();
  await storage.save('pending', 0, defaultSettings, payload(data));
  expect(calls).toEqual(['put', 'head']);
  expect((await env.IMAGES.head(key))?.version).toBe(existing.version);
  expect(
    await env.DB.prepare('SELECT sha256 FROM image_objects WHERE object_key = ?').bind(key).first('sha256'),
  ).toBe(sha256);
});

it('deduplicates concurrent outputs, keeps their bytes and survives a failed metadata insert', async () => {
  const data = Buffer.from('generated image');
  const key = 'sha256/' + createHash('sha256').update(data).digest('hex') + '.png';
  await archive.reserve('batch', defaultSettings);
  const save = (index: number) => archive.save('batch', index, defaultSettings, payload(data));
  expect(await Promise.all([save(0), save(1)])).toEqual(['batch-0', 'batch-1']);
  const obj = await env.IMAGES.get(key);
  expect(await obj?.text()).toBe('generated image');
  await expect(save(0)).rejects.toThrow();
  await archive.saveReference('batch', 0, file(data));
  expect((await env.IMAGES.head(key))?.version).toBe(obj?.version);
  expect(await env.DB.prepare("SELECT object_key FROM images WHERE request_id='batch'").raw()).toEqual([
    [key],
    [key],
  ]);
});
