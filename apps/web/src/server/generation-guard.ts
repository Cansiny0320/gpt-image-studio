import type { Settings } from '../lib/contract';
import { PublicError } from './errors';
import { referenceDigest } from './archive';
import { generationSession } from './generation-session';

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;
const week = 7 * day;
const retryWindow = 10 * minute;
const hourlyRetryLimit = 5;
export const generationTimeout = 4 * minute;
const streakWindow = 10 * minute;
const cooldown = 15 * minute;

async function digest(value: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function verifyTurnstile(
  env: Env,
  ip: string,
  token: string,
  session: string,
  fetcher: typeof fetch,
  signal: AbortSignal,
) {
  const unavailable = new PublicError('人机验证服务暂时不可用，请稍后重试。', 503);
  const result = await fetcher('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ secret: env.TURNSTILE_SECRET_KEY, response: token, remoteip: ip }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    redirect: 'manual',
  })
    .then(async (response) => {
      if (!response.ok) throw unavailable;
      return response.json<{
        success: boolean;
        hostname: string;
        action: string;
        cdata?: string;
        metadata?: { result_with_testing_key?: boolean };
      }>();
    })
    .catch(() => {
      throw unavailable;
    });
  const hostname = new URL(env.APP_ORIGIN).hostname;
  if (
    env.APP_ENV === 'development' &&
    ['localhost', '127.0.0.1'].includes(hostname) &&
    result?.success === true &&
    result.metadata?.result_with_testing_key === true
  )
    return crypto.randomUUID();
  if (
    result?.success !== true ||
    result.hostname !== hostname ||
    result.action !== 'generate' ||
    result.cdata !== session ||
    result.metadata?.result_with_testing_key
  )
    throw new PublicError('人机验证未通过或已过期，请重新验证。', 403);
  return token;
}

const imageLimits = { minute: 4, hour: 30, day: 100 };
const sharedLimits = { minute: 4, hour: 10, day: 20 };
const minuteTotal = `coalesce(sum(image_count) FILTER (WHERE started_at > ?2 - ${minute}),0) + ?3`;
const hourTotal = `coalesce(sum(image_count) FILTER (WHERE started_at > ?2 - ${hour}),0) + ?3`;
const dayTotal = 'coalesce(sum(image_count),0) + ?3';
const exceedsSharedLimit = `${dayTotal} > ${sharedLimits.day}
  OR ${hourTotal} > ${sharedLimits.hour} OR ${minuteTotal} > ${sharedLimits.minute}`;

const activeBan = `SELECT max(banned_until) FROM generation_hourly_rejections
  WHERE ip_hash = ?1 AND rejected_at > ?2 - ${week} AND banned_until > ?2`;

const limitReason = `
  SELECT coalesce((${activeBan}), CASE
    WHEN count(*) FILTER (WHERE finished_at IS NULL AND started_at > ?2 - ${generationTimeout}) > 0 THEN 'busy'
    WHEN (
      SELECT count(*) = 3 AND min(moderated) = 1
        AND max(finished_at) - min(finished_at) <= ${streakWindow}
        AND max(finished_at) > ?2 - ${cooldown}
      FROM (SELECT moderated, finished_at FROM generation_limits WHERE ip_hash = ?1
        ORDER BY started_at DESC, rowid DESC LIMIT 3)
    ) THEN 'moderated'
    WHEN ${dayTotal} > ${imageLimits.day} THEN 'day'
    WHEN ${hourTotal} > ${imageLimits.hour} THEN 'hour'
    WHEN ${minuteTotal} > ${imageLimits.minute} THEN 'minute'
    WHEN ?4 <> '[]' AND EXISTS (
      SELECT 1 FROM generation_limit_references r
      JOIN generation_limits g ON g.reference_batch=r.batch_id
      WHERE r.sha256 IN (SELECT value FROM json_each(?4)) AND g.started_at > ?2 - ${day}
      GROUP BY r.sha256 HAVING ${exceedsSharedLimit}
    ) THEN 'reference'
    WHEN EXISTS (
      SELECT 1 FROM generation_limits WHERE prompt_hash = ?5 AND started_at > ?2 - ${day}
      GROUP BY prompt_hash HAVING ${exceedsSharedLimit}
    ) THEN 'prompt'
  END) AS reason FROM generation_limits WHERE ip_hash = ?1 AND started_at > ?2 - ${day}`;

const recordHourlyRejection = `
  INSERT INTO generation_hourly_rejections (ip_hash, rejected_at, token_hash, banned_until)
  SELECT ?1, ?2, ?6, (
    SELECT CASE WHEN count(*) FILTER (WHERE rejected_at > ?2 - ${retryWindow}) >= ${hourlyRetryLimit}
      THEN ?2 + CASE
        WHEN count(banned_until) >= 2 THEN ${week}
        WHEN count(banned_until) FILTER (WHERE rejected_at > ?2 - ${day}) >= 1 THEN ${day}
        ELSE ${2 * hour}
      END
    END FROM generation_hourly_rejections WHERE ip_hash = ?1 AND rejected_at > ?2 - ${week}
  )
  WHERE NOT EXISTS (SELECT 1 FROM generation_limits WHERE token_hash = ?6)
    AND (${limitReason}) = 'hour'
  ON CONFLICT(token_hash) DO NOTHING`;

const sharedLimitMessage = `每分钟最多生成 ${sharedLimits.minute} 张、每小时 ${sharedLimits.hour} 张、每 24 小时 ${sharedLimits.day} 张，请减少张数或稍后再试。`;
const messages = {
  busy: '当前 IP 已有任务正在生成，请等它完成后再试。',
  moderated: '连续多次未通过内容审核，请在最后一次审核失败 15 分钟后再试。',
  minute: `当前 IP 每分钟最多生成 ${imageLimits.minute} 张图片，请减少张数或稍后再试。`,
  hour: `当前 IP 每小时最多生成 ${imageLimits.hour} 张图片，请稍后再试。`,
  day: `当前 IP 每 24 小时最多生成 ${imageLimits.day} 张图片，请稍后再试。`,
  reference: `同一张参考图${sharedLimitMessage}`,
  prompt: `相同提示词${sharedLimitMessage}`,
};

export async function authorizeGeneration(
  env: Env,
  request: Request,
  token: string | undefined,
  settings: Pick<Settings, 'n' | 'prompt'>,
  references: File[],
  fetcher: typeof fetch,
  signal: AbortSignal,
) {
  if (!env.TURNSTILE_SITE_KEY || !env.TURNSTILE_SECRET_KEY) throw new PublicError('人机验证尚未配置。', 503);
  const ip = request.headers.get('CF-Connecting-IP');
  const session = generationSession(env, request);
  if (!session || !ip || !token || token.trim() !== token)
    throw new PublicError('请刷新页面并完成人机验证。', 403);
  const verifiedToken = await verifyTurnstile(env, ip, token, session, fetcher, signal);
  const hashes = [...new Set(await Promise.all(references.map(referenceDigest)))];
  const [ipHash, tokenHash, promptHash] = await Promise.all([
    digest(`${env.OPENAI_API_KEY}:${ip}`),
    digest(verifiedToken),
    digest(settings.prompt),
  ]);
  signal.throwIfAborted();
  const now = Date.now();
  const db = env.DB;
  const referenceList = JSON.stringify(hashes);
  const limits = [ipHash, now, settings.n, referenceList, promptHash];
  // A fresh batch ID prevents a rejected token replay from adding references to an earlier reservation.
  const batchId = hashes.length ? crypto.randomUUID() : null;
  const statements = [
    db.prepare('DELETE FROM generation_limits WHERE started_at <= ?').bind(now - day),
    db.prepare('DELETE FROM generation_hourly_rejections WHERE rejected_at <= ?').bind(now - week),
    db
      .prepare(`INSERT INTO generation_limits (ip_hash,started_at,image_count,prompt_hash,token_hash,reference_batch)
      SELECT ?1,?2,?3,?5,?6,?7 WHERE (${limitReason}) IS NULL
      AND NOT EXISTS (SELECT 1 FROM generation_hourly_rejections WHERE token_hash = ?6)
      ON CONFLICT(token_hash) DO NOTHING`)
      .bind(...limits, tokenHash, batchId),
    db.prepare(recordHourlyRejection).bind(...limits, tokenHash),
  ];
  if (batchId) {
    statements.push(
      db
        .prepare(`INSERT INTO generation_limit_references (batch_id,sha256)
       SELECT g.reference_batch, r.value FROM generation_limits g CROSS JOIN json_each(?1) r
       WHERE g.reference_batch=?2`)
        .bind(referenceList, batchId),
    );
  }
  const [, , insert] = await db.batch(statements);
  if (!insert.meta.changes) {
    const reason = await db
      .prepare(limitReason)
      .bind(...limits)
      .first<keyof typeof messages | number>('reason');
    if (typeof reason === 'number') {
      const until = new Date(reason).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
      throw new PublicError(`当前 IP 因频繁超出每小时限额已被临时封禁，将于北京时间 ${until} 解封。`, 429);
    }
    if (reason) throw new PublicError(messages[reason], 429);
    throw new PublicError('人机验证已使用，请重新验证。', 403);
  }
  return {
    safetyId: ipHash,
    async release(moderated: boolean) {
      await db
        .prepare(
          'UPDATE generation_limits SET finished_at = ?, moderated = ? WHERE token_hash = ? AND finished_at IS NULL',
        )
        .bind(Date.now(), moderated ? 1 : 0, tokenHash)
        .run();
    },
  };
}
