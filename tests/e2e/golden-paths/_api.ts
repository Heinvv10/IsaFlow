/**
 * HTTP-only helper for golden-paths specs (A–Z programme, Phase 0).
 *
 * Wraps Playwright's APIRequestContext with:
 *   - login via POST /api/auth/login (cookie jar keeps the GoTrue session)
 *   - CSRF double-submit: mirrors the isaflow_csrf cookie into x-csrf-token
 *   - apiResponse envelope unwrapping ({success,data} | {success:false,error})
 *
 * HTTP-only on purpose: the same specs must run against the workspace dev
 * server, CI, and the production post-deploy run (the Deploy Verification company), where direct DB access is not
 * available. All state assertions go through the public API.
 */
import { request as pwRequest, type APIRequestContext, type APIResponse } from '@playwright/test';
import { existsSync } from 'fs';
import { GOLDEN_STATE_FILE } from './_global-setup';
import { loginGolden } from './helpers/goldenLogin';
import { readGoldenSlot, type GoldenSlot } from './helpers/goldenSlot';
import { CLOSE_HEADERS, healthProbe, newCallLog, trackCall } from './helpers/connectionEvidence';

const CSRF_COOKIE = 'isaflow_csrf';
const CSRF_HEADER = 'x-csrf-token';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: unknown,
    method: string,
    path: string,
  ) {
    super(`${method} ${path} → ${status}: ${JSON.stringify(body)}`);
    this.name = 'ApiError';
  }
}

export class Api {
  private readonly callLog = newCallLog();
  private readonly probe: () => Promise<string>;

  private constructor(
    public readonly ctx: APIRequestContext,
    private csrf: string,
    baseURL: string,
  ) {
    this.probe = healthProbe(baseURL);
  }

  /** Every call goes through here: a dropped connection fails loudly with its evidence (helpers/connectionEvidence.ts). */
  private send(method: string, path: string, call: () => Promise<APIResponse>): Promise<APIResponse> {
    // The body is read inside the tracked call: a reset while it streams is the same dropped connection.
    return trackCall(this.callLog, method, path, async () => { const res = await call(); await res.body(); return res; }, this.probe);
  }

  /**
   * Reuses the session captured by _global-setup (one login per suite run —
   * the login endpoint allows only 10 attempts per email per 15 min). Falls
   * back to a fresh login when the state file is absent (single-spec runs
   * outside the golden config).
   */
  static async login(baseURL: string): Promise<Api> {
    if (existsSync(GOLDEN_STATE_FILE)) {
      const ctx = await pwRequest.newContext({ baseURL, storageState: GOLDEN_STATE_FILE, extraHTTPHeaders: CLOSE_HEADERS });
      const csrf = await Api.readCsrf(ctx);
      if (csrf) return new Api(ctx, csrf, baseURL);
      await ctx.dispose();
    }

    const ctx = await pwRequest.newContext({ baseURL, extraHTTPHeaders: CLOSE_HEADERS });
    try {
      await loginGolden(ctx, readGoldenSlot(process.env));
      const csrf = await Api.readCsrf(ctx);
      if (!csrf) throw new Error('no isaflow_csrf cookie after login');
      return new Api(ctx, csrf, baseURL);
    } catch (err) {
      await ctx.dispose(); // don't leak the context on lockout/bad-cred paths
      throw err;
    }
  }

  /**
   * A fresh login as another user, scoped to `as.companyId`. Always a new context with its own cookie jar: it never
   * reads or writes GOLDEN_STATE_FILE, so the suite's own session is untouched.
   */
  static async loginAs(baseURL: string, as: GoldenSlot): Promise<Api> {
    const ctx = await pwRequest.newContext({ baseURL, extraHTTPHeaders: CLOSE_HEADERS });
    try {
      await loginGolden(ctx, as);
      const csrf = await Api.readCsrf(ctx);
      if (!csrf) throw new Error('no isaflow_csrf cookie after login');
      return new Api(ctx, csrf, baseURL);
    } catch (err) {
      await ctx.dispose();
      const msg = err instanceof Error ? err.message : String(err);
      // loginGolden's company-switch failures are its "golden slot:" messages; the user is not in the company.
      if (msg.startsWith('golden slot: switch to slot company') || msg.startsWith('golden slot: session is scoped')) {
        throw new Error(`approver ${as.email} is not a member of company ${as.companyId} (${msg})`);
      }
      throw err;
    }
  }

  private static async readCsrf(ctx: APIRequestContext): Promise<string> {
    const state = await ctx.storageState();
    return state.cookies.find((c) => c.name === CSRF_COOKIE)?.value ?? '';
  }

  async dispose(): Promise<void> {
    await this.ctx.dispose();
  }

  /** GET returning the unwrapped `data`; throws ApiError on non-2xx/!success. */
  async get<T = any>(path: string): Promise<T> {
    return this.unwrap('GET', path, await this.send('GET', path, () => this.ctx.get(path)));
  }

  /** POST returning the unwrapped `data`; throws ApiError on non-2xx/!success. */
  async post<T = any>(path: string, body?: unknown): Promise<T> {
    return this.unwrap(
      'POST',
      path,
      await this.send('POST', path, () => this.ctx.post(path, { data: body, headers: { [CSRF_HEADER]: this.csrf } })),
    );
  }

  /** PUT returning the unwrapped `data`; throws ApiError on non-2xx/!success. */
  async put<T = any>(path: string, body?: unknown): Promise<T> {
    return this.unwrap(
      'PUT',
      path,
      await this.send('PUT', path, () => this.ctx.put(path, { data: body, headers: { [CSRF_HEADER]: this.csrf } })),
    );
  }

  /** DELETE returning the unwrapped `data`; throws ApiError on non-2xx/!success. */
  async del<T = any>(path: string, body?: unknown): Promise<T> {
    return this.unwrap(
      'DELETE',
      path,
      await this.send('DELETE', path, () => this.ctx.delete(path, { data: body, headers: { [CSRF_HEADER]: this.csrf } })),
    );
  }

  /** Raw POST — no envelope unwrapping, never throws. For asserting failures. */
  async postRaw(path: string, body?: unknown): Promise<{ status: number; json: any }> {
    const res = await this.send('POST', path, () => this.ctx.post(path, {
      data: body,
      headers: { [CSRF_HEADER]: this.csrf },
    }));
    return { status: res.status(), json: await res.json().catch(() => null) };
  }

  /** multipart/form-data POST (file uploads) returning the unwrapped `data`; throws ApiError like post(). */
  async postMultipart<T = any>(
    path: string,
    multipart: Record<string, string | { name: string; mimeType: string; buffer: Buffer }>,
  ): Promise<T> {
    return this.unwrap(
      'POST',
      path,
      await this.send('POST', path, () => this.ctx.post(path, { multipart, headers: { [CSRF_HEADER]: this.csrf } })),
    );
  }

  /** Raw GET — no envelope unwrapping, never throws. */
  async getRaw(path: string): Promise<{ status: number; json: any; text: string }> {
    const res = await this.send('GET', path, () => this.ctx.get(path));
    const text = await res.text();
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      // non-JSON body (e.g. PDF) — callers use `text`/status
    }
    return { status: res.status(), json, text };
  }

  /** GET expecting a binary body (PDF etc.) — returns status + content-type + byte length. */
  async getBinary(path: string): Promise<{ status: number; contentType: string; bytes: number }> {
    const res = await this.send('GET', path, () => this.ctx.get(path));
    const buf = await res.body();
    return {
      status: res.status(),
      contentType: res.headers()['content-type'] ?? '',
      bytes: buf.length,
    };
  }

  private async unwrap<T>(
    method: string,
    path: string,
    res: Awaited<ReturnType<APIRequestContext['get']>>,
  ): Promise<T> {
    const status = res.status();
    const body = await res.json().catch(async () => ({ nonJson: await res.text() }));
    if (status === 401) {
      throw new ApiError(
        status,
        { ...body, hint: 'session expired mid-suite — re-run (global setup logs in once per run)' },
        method,
        path,
      );
    }
    if (status < 200 || status >= 300 || body?.success === false) {
      throw new ApiError(status, body, method, path);
    }
    // apiResponse.success wraps payloads as {success:true, data}
    return (body?.data ?? body) as T;
  }

  /**
   * Find-or-create the suite's fixture customer/supplier. Specs previously
   * created a fresh master per run — unbounded growth in the shared Demo
   * company (and the post-deploy runs, now in the Deploy Verification company). One fixture row each,
   * reused forever. Names start '0GP' so UI dropdowns (first-page-only, see
   * spec d) always include them. Seeded Demo masters can't be used instead:
   * their non-RFC UUIDs fail zod-strict endpoints (baseline finding N1).
   */
  async fixtureCustomer(): Promise<string> {
    const NAME = '0GP-Golden-Customer';
    const exact = (rows: any[]) => rows.find((r) => r?.name === NAME)?.id as string | undefined;
    const found = await this.get<any[]>(`/api/accounting/customers?q=${encodeURIComponent(NAME)}`);
    const hit = Array.isArray(found) ? exact(found) : undefined;
    if (hit) return hit;
    try {
      const created = await this.post<any>('/api/accounting/customers', {
        name: NAME,
        email: 'gp-golden-customer@example.test',
      });
      return created.id;
    } catch (err) {
      // Concurrent run may have created it between our find and create
      // (no unique index on name) — re-find before giving up.
      const again = await this.get<any[]>(`/api/accounting/customers?q=${encodeURIComponent(NAME)}`);
      const retryHit = Array.isArray(again) ? exact(again) : undefined;
      if (retryHit) return retryHit;
      throw err;
    }
  }

  async fixtureSupplier(): Promise<string> {
    const NAME = '0GP-Golden-Supplier';
    const exact = (rows: any[]) => rows.find((r) => r?.name === NAME)?.id as string | undefined;
    const found = await this.get<any>(`/api/accounting/suppliers-list?q=${encodeURIComponent(NAME)}`);
    const hit = exact(found?.suppliers ?? []);
    if (hit) return hit;
    try {
      const created = await this.post<any>('/api/accounting/suppliers-list', {
        name: NAME,
        email: 'gp-golden-supplier@example.test',
        payment_terms: 30,
      });
      return created.id;
    } catch (err) {
      const again = await this.get<any>(`/api/accounting/suppliers-list?q=${encodeURIComponent(NAME)}`);
      const retryHit = exact(again?.suppliers ?? []);
      if (retryHit) return retryHit;
      throw err;
    }
  }
}

/**
 * The one Demo fiscal month (YYYY-MM) reserved for the golden payroll run
 * (h-payroll-run.spec.ts). It is the last month of tax year 2027, the last
 * period payroll can calculate without new tax tables. The close-agent specs,
 * which take the first open 2027 period, must never pick it.
 */
export const PAYROLL_SANDBOX_MONTH = '2027-02';

/** Unique per-run reference so specs can identify and clean their records. */
export function gpRef(tag: string): string {
  return `GP-${tag}-${Date.now().toString(36)}`;
}

/** Today as YYYY-MM-DD (server-local date is fine for spec inputs). */
export function today(): string {
  const d = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
