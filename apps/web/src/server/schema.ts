import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import type { Settings } from '../lib/contract';

export const requests = sqliteTable('requests', {
  id: text('id').primaryKey(),
  createdAt: integer('created_at').notNull(),
  status: text('status').notNull(),
  prompt: text('prompt'),
  settings: text('settings', { mode: 'json' }).$type<Omit<Settings, 'prompt'>>(),
});
export const images = sqliteTable('images', {
  id: text('id').primaryKey(),
  requestId: text('request_id')
    .notNull()
    .references(() => requests.id),
  objectKey: text('object_key').notNull(),
  mime: text('mime').notNull(),
  bytes: integer('bytes').notNull(),
});

export const imageObjects = sqliteTable(
  'image_objects',
  {
    objectKey: text('object_key').primaryKey(),
    bytes: integer('bytes').notNull(),
    sha256: text('sha256'),
  },
  (t) => [index('image_objects_lookup').on(t.bytes, t.sha256)],
);

export const imageReferences = sqliteTable(
  'image_references',
  {
    requestId: text('request_id')
      .notNull()
      .references(() => requests.id),
    position: integer('position').notNull(),
    objectKey: text('object_key')
      .notNull()
      .references(() => imageObjects.objectKey),
    mime: text('mime').notNull(),
  },
  (t) => [primaryKey({ columns: [t.requestId, t.position] })],
);
