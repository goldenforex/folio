/**
 * Sandbox for source scripts.
 *
 * Scripts run inside QuickJS compiled to WebAssembly: a separate JavaScript engine with its own
 * heap, a memory cap and a CPU deadline for every slice of execution. A script sees only the
 * functions defined in the prelude below. It has no file system, timers, process or host
 * objects. Network access exists only through fetchText/fetchJson/fetchDoc, which the host
 * routes through Folio's fetcher, so robots.txt, rate limits, SSRF protection and the source's
 * own host restrictions all still apply.
 *
 * Two kinds of hooks:
 *  - synchronous parse hooks (parseSearch, parseNovel, parseChapterList, parseChapter,
 *    chapterListUrl) get the page Folio already fetched;
 *  - asynchronous hooks (search, listing, genre, getNovel, getChapterList, getChapter) may
 *    fetch more pages or JSON themselves: the crawler-style model of lightnovel-crawler.
 */
import { newQuickJSWASMModuleFromVariant, shouldInterruptAfterDeadline, type QuickJSContext, type QuickJSHandle, type QuickJSRuntime, type QuickJSWASMModule } from 'quickjs-emscripten-core';
import RELEASE_SYNC from '@jitl/quickjs-wasmfile-release-sync';
import { Page, evalStrings, parseChapterNumber, parseDate, textOf, jsonPath } from '@folio/engine';
import { SourceError, type FetchInit, type FetchResult } from './types';

let modulePromise: Promise<QuickJSWASMModule> | undefined;
function quickjs(): Promise<QuickJSWASMModule> {
  modulePromise ??= newQuickJSWASMModuleFromVariant(RELEASE_SYNC);
  return modulePromise;
}

export const SYNC_HOOKS = ['parseSearch', 'parseListing', 'parseNovel', 'parseChapterList', 'parseChapter', 'chapterListUrl'] as const;
export const ASYNC_HOOKS = ['search', 'listing', 'genre', 'getNovel', 'getChapterList', 'getChapter', 'login'] as const;
export const HOOKS = [...SYNC_HOOKS, ...ASYNC_HOOKS] as const;
export type SyncHookName = (typeof SYNC_HOOKS)[number];
export type AsyncHookName = (typeof ASYNC_HOOKS)[number];
export type HookName = (typeof HOOKS)[number];

export interface SandboxOptions {
  memoryBytes?: number;
  /** CPU budget for each uninterrupted slice of script execution. */
  timeoutMs?: number;
  log?: (msg: string) => void;
  /** Read-only values exposed to the script as globals (e.g. params, baseUrl). */
  globals?: Record<string, unknown>;
}

/** What an async hook may use to reach the network (provided per call by the source). */
export interface SandboxNetwork {
  fetch(url: string, init?: FetchInit): Promise<FetchResult>;
}

const PRELUDE = `
'use strict';
// The bridge to the host is captured here and locked, so a source script that happens to define
// a function with the same name gets a clear load error instead of silently breaking every call.
const __bridge = globalThis.__host;
const __bridgeAsync = globalThis.__hostAsync;
for (const k of ['__host', '__hostAsync']) Object.defineProperty(globalThis, k, { writable: false, configurable: false });
const __call = (op, ...args) => { const r = __bridge(op, JSON.stringify(args)); return r === undefined ? undefined : JSON.parse(r); };
const __acall = async (op, ...args) => { const r = await __bridgeAsync(op, JSON.stringify(args)); return r === undefined ? undefined : JSON.parse(r); };
const __id = (el) => (el && typeof el === 'object' ? el.id : null);
function select(selector, within) { return __call('select', selector, __id(within)); }
function selectOne(selector, within) { return select(selector, within)[0] || null; }
function xpath(expr, within) { return __call('xpath', expr, __id(within)); }
function value(rule, within) { return __call('value', rule, __id(within)); }
function values(rule, within) { return __call('values', rule, __id(within)); }
function htmlOf(el) { return __call('html', __id(el)); }
function outerHtmlOf(el) { return __call('outerHtml', __id(el)); }
function textOf(el) { return __call('text', __id(el)); }
function attr(el, name) { return __call('attr', __id(el), name); }
function remove(selector, within) { return __call('remove', selector, __id(within)); }
function resolve(href, base) { return __call('resolve', href, base || null); }
function jsonLd(doc) { return __call('jsonLd', __id(doc)); }
function embedded(locator, path, doc) { return __call('embedded', locator, path || '', __id(doc)); }
function pageHtml(doc) { return __call('pageHtml', __id(doc)); }
function parse(html, url) { return __call('parse', String(html), url || ''); }
function chapterNumber(title, url) { return __call('chapterNumber', title, url || ''); }
function parseDate(s) { return __call('parseDate', s); }
function form(obj) { return Object.keys(obj).map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(obj[k] == null ? '' : String(obj[k]))).join('&'); }
async function fetchText(url, opts) { return __acall('fetch', String(url), opts || {}); }
async function fetchJson(url, opts) { const r = await fetchText(url, opts); return JSON.parse(r.text); }
async function fetchDoc(url, opts) { return __acall('fetchDoc', String(url), opts || {}); }
Object.defineProperty(globalThis, '__invoke', {
  value: function (name, args) { return Promise.resolve().then(function () { return globalThis[name].apply(null, args); }); },
  writable: false,
  configurable: false,
});
function log(...parts) { __call('log', parts.map(String).join(' ')); }
const console = { log, warn: log, error: log, info: log };
`;

type Entry = Element | Document;

export class ScriptSandbox {
  /** Default document for selectors without `within` during a synchronous hook. */
  private page: Page | null = null;
  private registry: Entry[] = [];
  private pages = new Map<number, Page>();
  private ownedPages: Page[] = [];
  private active = 0;
  private network: SandboxNetwork | null = null;
  private disposed = false;
  readonly hooks = new Set<HookName>();

  private constructor(
    private readonly runtime: QuickJSRuntime,
    private readonly vm: QuickJSContext,
    private readonly opts: { memoryBytes: number; timeoutMs: number; log?: (m: string) => void }
  ) {}

  static async create(script: string, name: string, options: SandboxOptions = {}): Promise<ScriptSandbox> {
    const QuickJS = await quickjs();
    const runtime = QuickJS.newRuntime();
    const opts = { memoryBytes: options.memoryBytes ?? 48 * 1024 * 1024, timeoutMs: options.timeoutMs ?? 2000, log: options.log };
    runtime.setMemoryLimit(opts.memoryBytes);
    runtime.setMaxStackSize(1024 * 1024);
    const vm = runtime.newContext();
    const sb = new ScriptSandbox(runtime, vm, opts);
    const host = vm.newFunction('__host', (opHandle, argsHandle) => {
      const result = sb.hostCall(vm.getString(opHandle), JSON.parse(vm.getString(argsHandle)));
      return result === undefined ? vm.undefined : vm.newString(JSON.stringify(result));
    });
    vm.setProp(vm.global, '__host', host);
    host.dispose();
    const hostAsync = vm.newFunction('__hostAsync', (opHandle, argsHandle) => {
      const op = vm.getString(opHandle);
      const args = JSON.parse(vm.getString(argsHandle));
      const deferred = vm.newPromise();
      sb.hostCallAsync(op, args).then(
        (res) => {
          if (sb.disposed) return;
          const h = res === undefined ? vm.undefined : vm.newString(JSON.stringify(res));
          deferred.resolve(h);
          if (res !== undefined) h.dispose();
        },
        (err) => {
          if (sb.disposed) return;
          const e = vm.newError(`${err?.code ? err.code + ': ' : ''}${err?.message ?? String(err)}`);
          deferred.reject(e);
          e.dispose();
        }
      ).finally(() => {
        if (sb.disposed) return;
        deferred.dispose();
        sb.pump();
      });
      return deferred.handle;
    });
    vm.setProp(vm.global, '__hostAsync', hostAsync);
    hostAsync.dispose();
    try {
      sb.eval(PRELUDE, 'prelude.js');
      for (const [k, v] of Object.entries(options.globals ?? {})) {
        if (!/^[A-Za-z_$][\w$]*$/.test(k)) continue;
        sb.eval(`const ${k} = Object.freeze(${JSON.stringify(v ?? null)});`, 'globals.js');
      }
      sb.eval(script, `${name}.js`);
      for (const h of HOOKS) {
        const t = vm.getProp(vm.global, h);
        if (vm.typeof(t) === 'function') sb.hooks.add(h);
        t.dispose();
      }
    } catch (e) {
      sb.dispose();
      throw e;
    }
    return sb;
  }

  private deadline() {
    this.runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + this.opts.timeoutMs));
  }

  private eval(code: string, filename: string): void {
    this.deadline();
    const r = this.vm.evalCode(code, filename);
    if (r.error) {
      const err = this.vm.dump(r.error);
      r.error.dispose();
      throw this.toError(err);
    }
    r.value.dispose();
  }

  /** Run queued promise jobs (after a host promise settled or a hook started). */
  private pump(): void {
    if (this.disposed) return;
    this.deadline();
    const r = this.runtime.executePendingJobs();
    if (r.error) {
      // errors inside async functions surface through the hook's own promise; just release it
      r.error.dispose();
    }
  }

  private toError(err: any): SourceError {
    const msg = typeof err === 'object' && err ? `${err.name ?? 'Error'}: ${err.message ?? JSON.stringify(err)}` : String(err);
    if (/interrupted/i.test(msg)) return new SourceError('SCRIPT_TIMEOUT', `Source script exceeded its ${this.opts.timeoutMs} ms time limit.`);
    if (/out of memory/i.test(msg)) return new SourceError('SCRIPT_ERROR', 'Source script exceeded its memory limit.');
    return new SourceError('SCRIPT_ERROR', `Source script error: ${msg}`);
  }

  private entry(id: number | null): Entry {
    if (id === null || id === undefined) {
      if (!this.page) throw new Error('no document: pass a document (from fetchDoc/parse or the hook argument) as the last argument');
      return this.page.document;
    }
    const e = this.registry[id];
    if (!e) throw new Error(`unknown element handle ${id}`);
    return e;
  }

  private pageOf(id: number | null): Page {
    if (id === null || id === undefined) {
      if (!this.page) throw new Error('no document loaded');
      return this.page;
    }
    const p = this.pages.get(id);
    if (!p) throw new Error(`handle ${id} is not a document`);
    return p;
  }

  private describe(el: Element) {
    if (this.registry.length > 50000) throw new Error('too many element handles');
    const id = this.registry.push(el) - 1;
    const attrs: Record<string, string> = {};
    for (const a of Array.from(el.attributes)) attrs[a.name] = a.value;
    return { id, tag: el.tagName.toLowerCase(), text: textOf(el), attrs };
  }

  /** Register a parsed page and return its script-side handle. */
  private describeDoc(page: Page, owned: boolean) {
    const id = this.registry.push(page.document) - 1;
    this.pages.set(id, page);
    if (owned) this.ownedPages.push(page);
    return { id, url: page.url, title: page.title };
  }

  private hostCall(op: string, args: any[]): unknown {
    switch (op) {
      case 'select': {
        const scope = this.entry(args[1]);
        return Array.from(scope.querySelectorAll(String(args[0]))).slice(0, 10000).map((e) => this.describe(e));
      }
      case 'xpath': {
        const scope = this.entry(args[1]);
        const doc = scope.nodeType === 9 ? (scope as Document) : (scope as Element).ownerDocument;
        const res = doc.evaluate(String(args[0]), scope, null, 7, null);
        const out: unknown[] = [];
        for (let i = 0; i < Math.min(res.snapshotLength, 10000); i++) {
          const n = res.snapshotItem(i)!;
          out.push(n.nodeType === 1 ? this.describe(n as Element) : (n.nodeValue ?? n.textContent ?? '').trim());
        }
        return out;
      }
      case 'value':
      case 'values': {
        const scope = this.entry(args[1]);
        const page = this.pageFor(scope);
        const vals = evalStrings(page, scope as Element, args[0], { all: op === 'values' });
        return op === 'value' ? vals[0] ?? null : vals;
      }
      case 'html':
        return (this.entry(args[0]) as Element).innerHTML ?? '';
      case 'outerHtml':
        return (this.entry(args[0]) as Element).outerHTML ?? '';
      case 'text':
        return textOf(this.entry(args[0]) as Element);
      case 'attr':
        return (this.entry(args[0]) as Element).getAttribute?.(String(args[1])) ?? null;
      case 'remove': {
        const scope = this.entry(args[1]);
        const els = Array.from(scope.querySelectorAll(String(args[0])));
        els.forEach((e) => e.remove());
        return els.length;
      }
      case 'resolve': {
        const base = args[1] ?? this.page?.url;
        try {
          return args[0] ? new URL(String(args[0]), base ?? undefined).toString() : null;
        } catch {
          return null;
        }
      }
      case 'jsonLd':
        return this.pageOf(args[0]).jsonLd;
      case 'embedded': {
        const v = this.pageOf(args[2]).embedded(String(args[0]));
        return args[1] ? jsonPath(v, String(args[1])) ?? null : v ?? null;
      }
      case 'pageHtml':
        return this.pageOf(args[0]).html;
      case 'parse': {
        const page = new Page(String(args[0]), String(args[1] || this.page?.url || 'about:blank'));
        return this.describeDoc(page, true);
      }
      case 'chapterNumber':
        return parseChapterNumber(String(args[0] ?? ''), args[1] || undefined);
      case 'parseDate':
        return parseDate(String(args[0] ?? ''));
      case 'log':
        this.opts.log?.(String(args[0]).slice(0, 2000));
        return undefined;
      default:
        throw new Error(`unknown host operation ${op}`);
    }
  }

  private pageFor(scope: Entry): Page {
    const doc = scope.nodeType === 9 ? (scope as Document) : (scope as Element).ownerDocument;
    for (const p of this.pages.values()) if (p.document === doc) return p;
    if (this.page && this.page.document === doc) return this.page;
    throw new Error('element does not belong to a known document');
  }

  private async hostCallAsync(op: string, args: any[]): Promise<unknown> {
    if (!this.network) throw new Error('network access is only available inside asynchronous hooks');
    const url = String(args[0]);
    const o = (args[1] ?? {}) as { method?: string; body?: string; form?: Record<string, unknown>; json?: unknown; headers?: Record<string, string>; fresh?: boolean; noStore?: boolean };
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    let body = o.body;
    if (o.form) {
      body = Object.entries(o.form).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v == null ? '' : String(v))}`).join('&');
      headers['Content-Type'] ??= 'application/x-www-form-urlencoded';
    } else if (o.json !== undefined) {
      body = JSON.stringify(o.json);
      headers['Content-Type'] ??= 'application/json';
    } else if (body !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }
    const method = (o.method ?? (body !== undefined ? 'POST' : 'GET')).toUpperCase() === 'POST' ? 'POST' : 'GET';
    const res = await this.network.fetch(url, { method, body, headers, fresh: o.fresh, noStore: o.noStore });
    if (op === 'fetch') return { url: res.url, status: res.status, headers: res.headers, text: res.text };
    if (op === 'fetchDoc') {
      if (this.disposed) return undefined;
      return this.describeDoc(new Page(res.text, res.url), true);
    }
    throw new Error(`unknown host operation ${op}`);
  }

  has(hook: HookName): boolean {
    return this.hooks.has(hook);
  }

  private argHandles(args: unknown[]): QuickJSHandle[] {
    return args.map((a) => this.vm.unwrapResult(this.vm.evalCode(`(${JSON.stringify(a ?? null)})`)));
  }

  private release(): void {
    this.active--;
    if (this.active <= 0) {
      this.active = 0;
      this.registry = [];
      this.pages.clear();
      for (const p of this.ownedPages) p.dispose();
      this.ownedPages = [];
    }
  }

  /** Call a synchronous hook with the given document as the default. */
  call<T = unknown>(hook: SyncHookName, page: Page | null, ...args: unknown[]): T {
    if (!this.hooks.has(hook)) throw new SourceError('SCRIPT_ERROR', `Script does not define ${hook}()`);
    const prevPage = this.page;
    this.page = page;
    this.active++;
    const vm = this.vm;
    this.deadline();
    const fn = vm.getProp(vm.global, hook);
    const handles = this.argHandles(args);
    try {
      const r = vm.callFunction(fn, vm.undefined, ...handles);
      if (r.error) {
        const err = vm.dump(r.error);
        r.error.dispose();
        throw this.toError(err);
      }
      const out = vm.dump(r.value) as T;
      r.value.dispose();
      return out;
    } finally {
      fn.dispose();
      handles.forEach((h) => h.dispose());
      this.page = prevPage;
      this.release();
    }
  }

  /**
   * Call an asynchronous hook. `page` (if given) is passed to the script as a document handle
   * appended to the arguments. Network requests go through `network`.
   */
  async callAsync<T = unknown>(hook: AsyncHookName, network: SandboxNetwork, page: Page | null, ...args: unknown[]): Promise<T> {
    if (!this.hooks.has(hook)) throw new SourceError('SCRIPT_ERROR', `Script does not define ${hook}()`);
    if (this.disposed) throw new SourceError('SCRIPT_ERROR', 'Source was unloaded.');
    this.network = network;
    this.active++;
    const vm = this.vm;
    try {
      const allArgs = page ? [...args, this.describeDoc(page, false)] : args;
      this.deadline();
      const fn = vm.getProp(vm.global, '__invoke');
      const handles = this.argHandles([hook, allArgs]);
      let promiseHandle: QuickJSHandle;
      try {
        const r = vm.callFunction(fn, vm.undefined, ...handles);
        if (r.error) {
          const err = vm.dump(r.error);
          r.error.dispose();
          throw this.toError(err);
        }
        promiseHandle = r.value;
      } finally {
        fn.dispose();
        handles.forEach((h) => h.dispose());
      }
      const settled = vm.resolvePromise(promiseHandle);
      promiseHandle.dispose();
      this.pump();
      const result = await settled;
      if (this.disposed) throw new SourceError('SCRIPT_ERROR', 'Source was unloaded.');
      if (result.error) {
        const err = vm.dump(result.error);
        result.error.dispose();
        throw this.toError(err);
      }
      const out = vm.dump(result.value) as T;
      result.value.dispose();
      return out;
    } finally {
      this.release();
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const p of this.ownedPages) p.dispose();
    try {
      this.vm.dispose();
      this.runtime.dispose();
    } catch {
      /* already disposed, or pending handles: the WebAssembly memory is reclaimed with the module */
    }
  }
}
