/**
 * The super-admin console and API with the run's own session, for specs that are not about signing
 * in: `/super-admin/login` allows 5 sign-ins a minute per IP, so a page is handed the session
 * the orchestrator made (the real sign-in is `signInSuperAdmin`, driven by `01` and `02`).
 */
import type { Page } from '@playwright/test';
import { urls } from '../env.js';
import { SuperAdminApi } from './world.js';

/** Where the super-admin console keeps its session (apps/super-admin/src/api/super-admin.ts). */
const TOKEN_KEY = 'sa_token';

export async function openSuperAdmin(page: Page, path: string): Promise<void> {
  const token = await new SuperAdminApi().session();
  await page.addInitScript(([key, value]) => {
    if (!sessionStorage.getItem(key!)) sessionStorage.setItem(key!, value!);
  }, [TOKEN_KEY, token]);
  await page.goto(`${urls.superAdmin}${path}`);
}

export interface RawAnswer { status: number; json: Record<string, unknown>; text: string }

/** Any super-admin request, never throwing on a refusal. `token` null sends none. */
export async function superAdminRaw(method: string, path: string, body?: unknown, token?: string | null): Promise<RawAnswer> {
  const bearer = token === undefined ? await new SuperAdminApi().session() : token;
  const r = await fetch(`${urls.server}/super-admin${path}`, {
    method,
    headers: {
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  let json: Record<string, unknown> = {};
  try { json = JSON.parse(text) as Record<string, unknown>; } catch { /* not JSON */ }
  return { status: r.status, json, text };
}

/** The first step of a super-admin sign-in, each from an address of its own (the route's per-IP limit is not what a spec tests). */
export async function superAdminLoginStep(path: '/login' | `/login/mfa/${string}`, body: unknown): Promise<RawAnswer> {
  const part = () => 1 + Math.floor(Math.random() * 250);
  const r = await fetch(`${urls.server}/super-admin${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.${part()}.${part()}.${part()}` },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, json: (text ? JSON.parse(text) : {}) as Record<string, unknown>, text };
}
