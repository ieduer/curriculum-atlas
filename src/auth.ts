import { hashPrivate } from './security';
import { HttpError } from './http';
import type { Env, Session, SessionUser } from './types';

function sessionCookie(request: Request): string {
  const match = request.headers.get('cookie')?.match(/(?:^|;\s*)bdfz_uc_session=([^;]+)/);
  return match ? `bdfz_uc_session=${match[1]}` : '';
}

function adminSet(env: Env): Set<string> {
  return new Set(String(env.ADMIN_SLUGS || '').split(',').map((value) => value.trim().toLowerCase()).filter(Boolean));
}

export async function getSession(request: Request, env: Env, requireConfirmation = false): Promise<Session> {
  const cookie = sessionCookie(request);
  if (!cookie) return { authenticated: false, user: null, admin: false };
  const sessionRequest = new Request('https://user-center.internal/api/session', {
    headers: { cookie, accept: 'application/json' },
  });
  const response = env.USER_CENTER
    ? await env.USER_CENTER.fetch(sessionRequest)
    : await fetch(`${env.USER_CENTER_ORIGIN}/api/session`, sessionRequest);
  if (requireConfirmation && !response.ok && response.status !== 401) {
    throw new HttpError(503, '暂时无法核实研究账号');
  }
  if (!response.ok) return { authenticated: false, user: null, admin: false };
  const data = await response.json<{ authenticated?: boolean; user?: SessionUser | null }>()
    .catch(() => ({} as { authenticated?: boolean; user?: SessionUser | null }));
  if (requireConfirmation && data?.authenticated !== false &&
      (data?.authenticated !== true || typeof data.user?.slug !== 'string' || !data.user.slug)) {
    throw new HttpError(503, '暂时无法核实研究账号');
  }
  const user = data.authenticated && data.user?.slug ? data.user : null;
  return {
    authenticated: Boolean(user),
    user,
    admin: Boolean(user && adminSet(env).has(user.slug.toLowerCase())),
  };
}

export function requireAuthenticated(session: Session): SessionUser {
  if (!session.authenticated || !session.user) throw new HttpError(401, '请先通过统一用户中心登录');
  return session.user;
}

export function requireAdmin(session: Session): SessionUser {
  const user = requireAuthenticated(session);
  if (!session.admin) throw new HttpError(403, '此操作仅限已配置的内容管理员');
  return user;
}

// The public /api/session object may omit the numeric user id. Use the
// server-verified, immutable account scope from the same cookie, never a slug,
// mutable profile field or client-supplied user id.
export async function researchIdentity(request: Request, env: Env, session: Session) {
  requireAuthenticated(session);
  const cookie = sessionCookie(request);
  if (!cookie || !env.USER_CENTER) throw new HttpError(401, '请重新登录');
  const response = await env.USER_CENTER.fetch(new Request('https://user-center.internal/api/learning-operations?context=1', {
    headers: { cookie, accept: 'application/json' },
  }));
  if (!response.ok) throw new HttpError(response.status === 401 ? 401 : 503, '无法确认研究账号');
  const data = await response.json<{ ok?: boolean; scope?: string; schemaVersion?: string }>();
  if (!data.ok || data.schemaVersion !== 'bdfz-learning-operation-v1' || !data.scope || !/^[a-f0-9]{64}$/.test(data.scope)) {
    throw new HttpError(503, '无法确认研究账号');
  }
  return {
    ...session,
    researchOwner: await hashPrivate(`curriculum:research:v1:${data.scope}`, env),
    viewer: await hashPrivate(`curriculum:viewer:v1:${data.scope}`, env),
  };
}
