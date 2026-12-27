import { createHash } from 'node:crypto';
import { drizzle } from 'drizzle-orm/d1';
import { and, eq, isNull, or } from 'drizzle-orm';
import { imageObjects, imageReferences, images, requests } from './schema';
import { mimeTypes } from '../lib/models';
import type { Settings } from '../lib/contract';
import type { ImagePayload } from './image-payload';

export interface Archive {
  reserve(id: string, settings: Settings): Promise<boolean>;
  saveReference(id: string, index: number, file: File): Promise<void>;
  save(id: string, index: number, settings: Settings, image: ImagePayload): Promise<string>;
  finish(id: string, status: string): Promise<void>;
}

function archiveExtension(mime: string) {
  if (mime === mimeTypes.jpeg) return 'jpg';
  if (mime === mimeTypes.svg) return 'svg';
  return mime.slice('image/'.length);
}

async function streamDigest(stream: ReadableStream<Uint8Array>) {
  const hash = createHash('sha256');
  await stream.pipeTo(
    new WritableStream({
      write(chunk) {
        hash.update(chunk);
      },
    }),
  );
  return hash.digest('hex');
}

const referenceHashes = new WeakMap<File, Promise<string>>();

export function referenceDigest(file: File) {
  let digest = referenceHashes.get(file);
  if (!digest) {
    digest = streamDigest(file.stream());
    referenceHashes.set(file, digest);
  }
  return digest;
}

async function putOutput(bucket: R2Bucket, key: string, image: ImagePayload, options: R2PutOptions) {
  const { readable, writable } = new FixedLengthStream(image.byteLength);
  const stop = new AbortController();
  let offset = 0;
  const source = new ReadableStream<Uint8Array>({
    pull(sink) {
      if (offset < image.chunks.length) sink.enqueue(image.chunks[offset++]);
      else sink.close();
    },
  });
  const write = source.pipeTo(writable, { signal: stop.signal });
  try {
    // A rejected conditional put may return without ever reading the stream.
    const result = await bucket.put(key, readable, options);
    if (result) await write;
    return result;
  } finally {
    stop.abort();
    if (!readable.locked) await readable.cancel().catch(() => {});
    await write.catch(() => {});
  }
}

export function createArchive(env: Pick<Env, 'DB' | 'IMAGES'>): Archive {
  const db = drizzle(env.DB);

  async function store(source: File | ImagePayload, mime: string) {
    let sha256: string;
    if ('chunks' in source) {
      const hash = createHash('sha256');
      for (const chunk of source.chunks) hash.update(chunk);
      sha256 = hash.digest('hex');
    } else {
      sha256 = await referenceDigest(source);
    }
    const bytes = 'chunks' in source ? source.byteLength : source.size;
    const candidates = await db
      .select()
      .from(imageObjects)
      .where(
        and(eq(imageObjects.bytes, bytes), or(eq(imageObjects.sha256, sha256), isNull(imageObjects.sha256))),
      );
    const match = candidates.find((candidate) => candidate.sha256 === sha256);
    if (match) return match.objectKey;

    for (const candidate of candidates) {
      const key = candidate.objectKey;
      // Existing archives have request-based keys. Verify their contents before reusing them.
      const stored = await env.IMAGES.get(key);
      if (!stored) continue;
      const digest = await streamDigest(stored.body);
      await db.update(imageObjects).set({ sha256: digest }).where(eq(imageObjects.objectKey, key));
      if (digest === sha256) return key;
    }

    const objectKey = `sha256/${sha256}.${archiveExtension(mime)}`;
    const options = {
      onlyIf: new Headers({ 'If-None-Match': '*' }),
      httpMetadata: { contentType: mime },
      sha256,
    };
    const result =
      'chunks' in source
        ? await putOutput(env.IMAGES, objectKey, source, options)
        : await env.IMAGES.put(objectKey, source, options);
    if (!result && (await env.IMAGES.head(objectKey))?.size !== bytes)
      throw new Error('Archive write failed');
    // A concurrent request may already have linked this object. Never delete it on a D1 error.
    await db.insert(imageObjects).values({ objectKey, bytes, sha256 }).onConflictDoNothing();
    return objectKey;
  }

  return {
    async reserve(id, settings) {
      const { prompt, ...selectedSettings } = settings;
      const rows = await db
        .insert(requests)
        .values({ id, createdAt: Date.now(), status: 'started', prompt, settings: selectedSettings })
        .onConflictDoNothing()
        .returning({ id: requests.id });
      return rows.length === 1;
    },
    async saveReference(requestId, index, file) {
      const objectKey = await store(file, file.type);
      await db.insert(imageReferences).values({ requestId, position: index, objectKey, mime: file.type });
    },
    async save(requestId, index, settings, image) {
      const id = `${requestId}-${index}`;
      const mime = mimeTypes[settings.output_format];
      const objectKey = await store(image, mime);
      await db.insert(images).values({ id, requestId, objectKey, mime, bytes: image.byteLength });
      return id;
    },
    async finish(id, status) {
      await db.update(requests).set({ status }).where(eq(requests.id, id));
    },
  };
}
