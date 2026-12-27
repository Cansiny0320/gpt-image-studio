import { useEffect, useRef, useState } from 'react';

type Turnstile = {
  render: (container: HTMLElement, options: Record<string, unknown>) => string;
  remove: (id: string) => void;
};
declare global {
  interface Window {
    turnstile?: Turnstile;
  }
}

let scriptPromise: Promise<Turnstile> | undefined;
function loadScript() {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  scriptPromise ??= new Promise<Turnstile>((resolve, reject) => {
    const script = document.createElement('script');
    const fail = () => {
      clearTimeout(timer);
      script.remove();
      scriptPromise = undefined;
      reject(new Error('无法加载人机验证'));
    };
    const timer = setTimeout(fail, 15000);
    script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    script.async = true;
    script.onload = () => {
      clearTimeout(timer);
      if (window.turnstile) resolve(window.turnstile);
      else fail();
    };
    script.onerror = fail;
    document.head.appendChild(script);
  });
  return scriptPromise;
}

export function TurnstileWidget({
  siteKey,
  cData,
  onToken,
}: {
  siteKey: string;
  cData: string;
  onToken: (token: string) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (failed) return;
    const lifecycle = new AbortController();
    const update = (token: string) => {
      if (!lifecycle.signal.aborted) onToken(token);
    };
    const fail = () => {
      if (lifecycle.signal.aborted) return;
      update('');
      setFailed(true);
    };
    void loadScript()
      .then((api) => {
        if (lifecycle.signal.aborted || !ref.current) return;
        const id = api.render(ref.current, {
          sitekey: siteKey,
          action: 'generate',
          cData,
          theme: 'light',
          size: 'flexible',
          appearance: 'interaction-only',
          retry: 'never',
          'response-field': false,
          callback: update,
          'expired-callback': () => update(''),
          'timeout-callback': fail,
          'error-callback': fail,
        });
        lifecycle.signal.addEventListener('abort', () => api.remove(id), { once: true });
      })
      .catch(fail);
    return () => lifecycle.abort();
  }, [siteKey, cData, onToken, failed]);
  return failed ? (
    <div role="alert" className="error">
      人机验证未完成，请检查网络后重试。
      <button type="button" onClick={() => setFailed(false)}>
        重新验证
      </button>
    </div>
  ) : (
    <div ref={ref} />
  );
}
