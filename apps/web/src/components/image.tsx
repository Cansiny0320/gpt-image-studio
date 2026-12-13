import { Dialog } from '@base-ui/react/dialog';
import { Expand, X } from 'lucide-react';
import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
export function LocalImage({ blob, alt, className }: { blob: Blob; alt: string; className?: string }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const next = URL.createObjectURL(blob);
    // Object URLs are external resources; synchronize and revoke them with the Blob lifetime.
    // oxlint-disable-next-line react/set-state-in-effect
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [blob]);
  return url ? <img src={url} alt={alt} className={className} /> : null;
}

export function ExpandImage({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Dialog.Root>
      <Dialog.Trigger className="expand-image" aria-label="查看大图">
        <Expand size={18} />
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Backdrop className="viewer-backdrop" />
        <Dialog.Popup className="viewer">
          <Dialog.Title className="sr-only">{title}</Dialog.Title>
          <Dialog.Close className="viewer-close" aria-label="关闭大图">
            <X size={21} />
          </Dialog.Close>
          {children}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
