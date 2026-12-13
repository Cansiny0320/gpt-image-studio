import { useEffect, useRef, useState } from 'react';
import { ArrowUpLeft, ChevronLeft, ChevronRight, ImagePlus, LoaderCircle } from 'lucide-react';
import { examples } from '../lib/examples';
import { ExpandImage } from './image';
import { Button } from './ui/button';

export function Gallery({
  index,
  onSelect,
  editing,
  hasPrompt,
  onPrompt,
  onReference,
}: {
  index: number;
  onSelect: (index: number) => void;
  editing: boolean;
  hasPrompt: boolean;
  onPrompt: (prompt: string) => void;
  onReference: (file: File) => void;
}) {
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const item = examples[index];
  const src = `/examples/${item.id}.webp`;
  useEffect(() => () => pending.current?.abort(), []);

  const choose = (next: number) => {
    setFailed(false);
    onSelect((next + examples.length) % examples.length);
  };
  const useImage = async () => {
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setFailed(false);
    try {
      const response = await fetch(src, { signal: controller.signal });
      const blob = await response.blob();
      if (!response.ok || blob.type !== 'image/webp') throw new Error();
      if (!controller.signal.aborted) onReference(new File([blob], `${item.id}.webp`, { type: blob.type }));
    } catch {
      if (!controller.signal.aborted) setFailed(true);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  };

  return (
    <section className="gallery" aria-label="灵感画廊">
      <div className="output-toolbar">
        <h2>灵感画廊</h2>
        <div className="gallery-nav">
          <span>
            {index + 1} / {examples.length}
          </span>
          <Button
            variant="outline"
            size="icon"
            aria-label="上一张示例"
            disabled={loading}
            onClick={() => choose(index - 1)}
          >
            <ChevronLeft size={17} />
          </Button>
          <Button
            variant="outline"
            size="icon"
            aria-label="下一张示例"
            disabled={loading}
            onClick={() => choose(index + 1)}
          >
            <ChevronRight size={17} />
          </Button>
        </div>
      </div>
      <figure className="showcase">
        <img
          className="showcase-image"
          src={src}
          alt={item.title}
          width="1536"
          height="1024"
          fetchPriority="high"
        />
        <ExpandImage title={item.title}>
          <img src={src} alt={item.title} />
        </ExpandImage>
        <figcaption>
          <div aria-live="polite">
            <h3>{item.title}</h3>
            <p>{item.prompt}</p>
          </div>
          {editing ? (
            <Button variant="outline" disabled={loading} onClick={() => void useImage()}>
              {loading ? <LoaderCircle className="spin" size={16} /> : <ImagePlus size={16} />}用作参考图
            </Button>
          ) : (
            <Button variant="outline" onClick={() => onPrompt(item.prompt)}>
              <ArrowUpLeft size={17} />
              {hasPrompt ? '替换提示词' : '使用提示词'}
            </Button>
          )}
        </figcaption>
      </figure>
      {failed && (
        <p className="error" role="alert">
          无法加载参考图，请重试或上传本地图片。
        </p>
      )}
      <div className="example-strip">
        {examples.map((example, i) => (
          <button
            key={example.id}
            type="button"
            aria-label={example.style + '，' + example.title}
            aria-pressed={i === index}
            onClick={() => choose(i)}
            disabled={loading}
          >
            <img src={`/examples/${example.id}-small.webp`} alt="" width="360" height="240" />
            <span>{example.style}</span>
          </button>
        ))}
      </div>
    </section>
  );
}
