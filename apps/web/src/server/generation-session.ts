import { createHmac } from 'node:crypto';

export function generationSession(env: Env, request: Request, responseHeaders?: Headers) {
  const ip = request.headers.get('CF-Connecting-IP');
  if (!ip || !env.TURNSTILE_SECRET_KEY) return '';
  const local =
    env.APP_ENV === 'development' && ['localhost', '127.0.0.1'].includes(new URL(env.APP_ORIGIN).hostname);
  const name = local ? 'studio-session' : '__Host-studio-session';
  const cookies =
    request.headers
      .get('cookie')
      ?.split(';')
      .map((item) => item.trim()) ?? [];
  let id = cookies.find((entry) => entry.startsWith(name + '='))?.slice(name.length + 1);
  if (!id || !/^[0-9a-f-]{36}$/.test(id)) {
    if (!responseHeaders) return '';
    id = crypto.randomUUID();
    responseHeaders.append(
      'Set-Cookie',
      `${name}=${id}; Path=/; HttpOnly; SameSite=Strict${local ? '' : '; Secure'}`,
    );
  }
  return createHmac('sha256', env.TURNSTILE_SECRET_KEY)
    .update(JSON.stringify(['studio-generate-v1', id, ip, request.headers.get('user-agent')]))
    .digest('hex');
}
