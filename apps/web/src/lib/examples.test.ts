import { readFileSync } from 'node:fs';
import { imageSize } from 'image-size';
import { expect, it } from 'vite-plus/test';
import { defaultSettings, generationSettingsSchema } from './contract';
import { examples } from './examples';

it.each(examples)('ships both images and an applicable prompt for $title', (example) => {
  const image = readFileSync(`public/examples/${example.id}.webp`);
  const thumb = readFileSync(`public/examples/${example.id}-small.webp`);
  expect(imageSize(image)).toMatchObject({ type: 'webp', width: 1536, height: 1024 });
  expect(imageSize(thumb)).toMatchObject({ type: 'webp', width: 360, height: 240 });
  expect(generationSettingsSchema.safeParse({ ...defaultSettings, prompt: example.prompt }).success).toBe(
    true,
  );
});
