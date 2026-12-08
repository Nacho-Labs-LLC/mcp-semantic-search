import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';

export const MAX_RESPONSE = 32 * 1024 * 1024;
export const MAX_REQUEST = 262144;
export class RemoteError extends Error {
  constructor(
    public readonly code: string,
    public readonly uncertain = false,
  ) {
    super(code);
  }
}
export function profileToken(home: string, reference: string): string {
  if (!isAbsolute(home) || !/^[A-Z][A-Z0-9_]{0,127}$/.test(reference))
    throw new RemoteError('invalid_secret_reference');
  const file = join(realpathSync(home), '.env');
  const stat = lstatSync(file);
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 65536) throw new RemoteError('profile_secret_unavailable');
  const values = readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .flatMap((line) => {
      const at = line.indexOf('=');
      return at >= 0 && line.slice(0, at).trim() === reference ? [line.slice(at + 1).trim()] : [];
    });
  if (values.length !== 1 || !/^[A-Za-z0-9._~-]{16,4096}$/.test(values[0]!))
    throw new RemoteError('profile_secret_unavailable');
  return values[0]!;
}
export class RemoteClient {
  private readonly url: URL;
  private readonly token: string;
  constructor(home: string, config: Record<string, unknown>) {
    this.url = new URL(String(config.remote_url ?? ''));
    if (this.url.username || this.url.password || this.url.search || this.url.hash || this.url.pathname !== '/')
      throw new RemoteError('invalid_remote_url');
    if (
      this.url.protocol !== 'https:' &&
      !(
        this.url.protocol === 'http:' &&
        config.remote_fixture_http === true &&
        ['127.0.0.1', '[::1]', 'localhost'].includes(this.url.hostname)
      )
    )
      throw new RemoteError('https_required');
    this.token = profileToken(home, String(config.remote_secret_ref ?? ''));
    this.timeout = config.remote_timeout_s === undefined ? 10 : Number(config.remote_timeout_s);
    if (
      !Number.isFinite(this.timeout) ||
      this.timeout < 0.1 ||
      this.timeout > 30 ||
      typeof config.remote_timeout_s === 'boolean'
    )
      throw new RemoteError('invalid_timeout');
  }
  readonly timeout: number;
  async request(method: string, path: string, payload?: unknown): Promise<any> {
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    if (body && Buffer.byteLength(body) > MAX_REQUEST) throw new RemoteError('request_too_large');
    const mutation = method !== 'GET';
    let response: Response | undefined;
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), this.timeout * 1000);
    try {
      response = await fetch(new URL(path, this.url), {
        method,
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
        redirect: 'manual',
        signal: controller.signal,
        ...(body === undefined ? {} : { body }),
      });
      if (response.status >= 300 && response.status < 400) throw new RemoteError('redirect_rejected', mutation);
      if (response.status !== 200) throw new RemoteError(`http_${response.status}`, mutation && response.status >= 500);
      const reader = response.body?.getReader();
      if (!reader) throw new RemoteError('invalid_response', mutation);
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.length;
        if (bytes > MAX_RESPONSE) {
          await reader.cancel();
          throw new RemoteError('response_too_large', mutation);
        }
        chunks.push(part.value);
      }
      const result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (!result || typeof result !== 'object' || Array.isArray(result))
        throw new RemoteError('invalid_response', mutation);
      return result;
    } catch (error) {
      if (error instanceof RemoteError) throw error;
      throw new RemoteError('transport_or_invalid_response', mutation);
    } finally {
      clearTimeout(deadline);
      if (response?.body && !response.body.locked) await response.body.cancel().catch(() => {});
    }
  }
  async capabilities() {
    const c = await this.request('GET', '/v2/capabilities');
    if (
      c.apiVersion !== 2 ||
      c.entryIdentity !== 'uuid' ||
      c.aliases !== 'owner-scoped' ||
      c.defaultVisibility !== 'private' ||
      typeof c.model?.id !== 'string' ||
      !c.model.id ||
      !Number.isInteger(c.model?.dimensions) ||
      c.model.dimensions < 1 ||
      c.search?.ordering !== '0.6*cosine+0.4*ts_rank' ||
      c.search?.rank !== 'cosine_similarity' ||
      c.search?.threshold !== false ||
      ['manifest', 'resources', 'stats', 'promotion'].some((key) => c.features?.[key] !== true)
    )
      throw new RemoteError('capability_mismatch');
    return c;
  }
  async multiPut(args: Record<string, any>) {
    this.fields(args, ['items', 'start']);
    const { items, start = 0 } = args;
    if (
      !Array.isArray(items) ||
      items.length < 1 ||
      items.length > 25 ||
      !Number.isInteger(start) ||
      start < 0 ||
      start >= items.length
    )
      throw new RemoteError('invalid_multi_put');
    const fields = ['key', 'title', 'summary', 'category', 'body'];
    for (const item of items) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new RemoteError('invalid_multi_put');
      this.fields(item, fields);
      if (Object.keys(item).length !== 5 || fields.some((key) => typeof item[key] !== 'string'))
        throw new RemoteError('invalid_multi_put');
    }
    const outcomes = [];
    for (let index = start; index < items.length; index++) {
      const item = items[index];
      let committed = false;
      try {
        let entry: any = {};
        try {
          entry = (await this.call('alias', { key: item.key })).entry;
        } catch (error) {
          if (!(error instanceof RemoteError) || error.code !== 'http_404') throw error;
        }
        if (!fields.every((key) => entry[key] === item[key])) {
          await this.call('put', item);
          committed = true;
          entry = (await this.call('alias', { key: item.key })).entry;
        }
        if (!fields.every((key) => entry[key] === item[key])) throw new RemoteError('readback_conflict', true);
        outcomes.push({ index, outcome: 'canonical_match', id: entry.id });
      } catch (error) {
        const e = error instanceof RemoteError ? error : new RemoteError('invalid_response', true);
        outcomes.push({ index, outcome: e.uncertain || committed ? 'unknown' : 'rejected', error: e.code });
        return { atomic: false, outcomes, next: index, complete: false };
      }
    }
    return { atomic: false, outcomes, next: items.length, complete: true };
  }
  private fields(args: Record<string, any>, allowed: string[]) {
    if (Object.keys(args).some((key) => !allowed.includes(key))) throw new RemoteError('unsupported_fields');
  }
  async call(operation: string, args: Record<string, any>): Promise<any> {
    if (
      ['history', 'revert', 'reconciliation', 'provenance', 'batch', 'atomic-batch', 'idempotency-key'].includes(
        operation,
      ) ||
      ['atomic', 'idempotency_key', 'metadata', 'supersedes', 'scope', 'source'].some((key) => key in args)
    )
      throw new RemoteError('unsupported');
    await this.capabilities();
    if (operation === 'capabilities') {
      this.fields(args, []);
      return this.capabilities();
    }
    if (['list', 'manifest', 'resources'].includes(operation)) {
      this.fields(args, ['limit', 'after']);
      const limit = args.limit ?? 25;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new RemoteError('invalid_limit');
      return this.request('GET', `/v2/${operation === 'list' ? 'entries' : operation}?${new URLSearchParams(args)}`);
    }
    if (operation === 'stats') {
      this.fields(args, []);
      return this.request('GET', '/v2/stats');
    }
    if (['get', 'resource', 'remove', 'promote'].includes(operation)) {
      this.fields(args, operation === 'promote' ? ['id', 'visibility'] : ['id']);
      if (typeof args.id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(args.id))
        throw new RemoteError('invalid_id');
      const path = `/v2/${operation === 'resource' ? 'resources' : 'entries'}/${args.id}`;
      if (operation === 'promote') {
        await this.request('POST', `${path}/promote`, { visibility: args.visibility });
        try {
          return await this.request('GET', path);
        } catch (error) {
          throw new RemoteError(error instanceof RemoteError ? error.code : 'invalid_response', true);
        }
      }
      return this.request(operation === 'remove' ? 'DELETE' : 'GET', path);
    }
    if (operation === 'alias') {
      this.fields(args, ['key']);
      return this.request('GET', `/v2/aliases?${new URLSearchParams({ key: args.key })}`);
    }
    if (operation === 'search') {
      this.fields(args, ['q', 'limit']);
      return this.request('GET', `/v2/search?${new URLSearchParams(args)}`);
    }
    if (operation === 'multi_put') return this.multiPut(args);
    if (operation === 'put') {
      this.fields(args, ['key', 'title', 'summary', 'category', 'body', 'visibility']);
      return this.request('POST', '/v2/entries', args);
    }
    throw new RemoteError('unsupported');
  }
}
