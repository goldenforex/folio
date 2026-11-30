/**
 * Sandbox for source parser scripts.
 *
 * Scripts run inside QuickJS compiled to WebAssembly: a separate JavaScript engine with its own
 * heap. The script sees only the functions defined in the prelude below. It has no network,
 * file system, timers, process or host objects, a memory cap and a CPU deadline per call.
 * The host keeps the parsed document; the script queries it through a JSON bridge.
 */
import { newQuickJSWASMModuleFromVariant, shouldInterruptAfterDeadline, type QuickJSContext, type QuickJSRuntime, type QuickJSWASMModule } from 'quickjs-emscripten-core';
import RELEASE_SYNC from '@jitl/quickjs-wasmfile-release-sync';
import { Page, evalStrings, parseChapterNumber, parseDate, textOf, jsonPath } from '@folio/engine';
import { SourceError } from './types';

let modulePromise: Promise<QuickJSWASMModule> | undefined;
function quickjs(): Promise<QuickJSWASMModule> {
  // only the synchronous release build is used (keeps the iOS bundle small)
  modulePromise ??= newQuickJSWASMModuleFromVariant(RELEASE_SYNC);
  return modulePromise;
}

export const HOOKS = ['parseSearch', 'parseListing', 'parseNovel', 'parseChapterList', 'parseChapter', 'chapterListUrl'] as const;
export type HookName = (typeof HOOKS)[number];

export interface SandboxOptions {
  memoryBytes?: number;
  timeoutMs?: number;
  log?: (msg: string) => void;
}

const PRELUDE = `
'use strict';
const __call = (op, ...args) => { const r = __host(op, JSON.stringify(args)); return r === undefined ? undefined : JSON.parse(r); };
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
function resolve(href) { return __call('resolve', href); }
function jsonLd() { return __call('jsonLd'); }
function embedded(locator, path) { return __call('embedded', locator, path || ''); }
function pageHtml() { return __call('pageHtml'); }
function chapterNumber(title, url) { return __call('chapterNumber', title, url || ''); }
function parseDate(s) { return __call('parseDate', s); }
function log(...parts) { __call('log', parts.map(String).join(' ')); }
const console = { log, warn: log, error: log, info: log };
`;

export class ScriptSandbox {
  private page: Page | null = null;
  private registry: Element[] = [];
  readonly hooks = new Set<HookName>();

  private constructor(
    private readonly runtime: QuickJSRuntime,
    private readonly vm: QuickJSContext,
    private readonly opts: Required<Omit<SandboxOptions, 'log'>> & Pick<SandboxOptions, 'log'>
  ) {}

  static async create(script: string, name: string, options: SandboxOptions = {}): Promise<ScriptSandbox> {
    const QuickJS = await quickjs();
    const runtime = QuickJS.newRuntime();
    const opts = { memoryBytes: options.memoryBytes ?? 32 * 1024 * 1024, timeoutMs: options.timeoutMs ?? 2000, log: options.log };
    runtime.setMemoryLimit(opts.memoryBytes);
    runtime.setMaxStackSize(1024 * 1024);
    const vm = runtime.newContext();
    const sb = new ScriptSandbox(runtime, vm, opts);
    const host = vm.newFunction('__host', (opHandle, argsHandle) => {
      const op = vm.getString(opHandle);
      const args = JSON.parse(vm.getString(argsHandle));
      const result = sb.hostCall(op, args);
      return result === undefined ? vm.undefined : vm.newString(JSON.stringify(result));
    });
    vm.setProp(vm.global, '__host', host);
    host.dispose();
    try {
      sb.eval(PRELUDE, 'prelude.js');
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

  private eval(code: string, filename: string): void {
    this.runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + this.opts.timeoutMs));
    const r = this.vm.evalCode(code, filename);
    if (r.error) {
      const err = this.vm.dump(r.error);
      r.error.dispose();
      throw this.toError(err);
    }
    r.value.dispose();
  }

  private toError(err: any): SourceError {
    const msg = typeof err === 'object' && err ? `${err.name ?? 'Error'}: ${err.message ?? JSON.stringify(err)}` : String(err);
    if (/interrupted/i.test(msg)) return new SourceError('SCRIPT_TIMEOUT', `Source script exceeded its ${this.opts.timeoutMs} ms time limit.`);
    if (/out of memory/i.test(msg)) return new SourceError('SCRIPT_ERROR', 'Source script exceeded its memory limit.');
    return new SourceError('SCRIPT_ERROR', `Source script error: ${msg}`);
  }

  private el(id: number | null): Element | Document {
    if (id === null || id === undefined) return this.page!.document;
    const e = this.registry[id];
    if (!e) throw new Error(`unknown element handle ${id}`);
    return e;
  }

  private describe(el: Element) {
    const id = this.registry.push(el) - 1;
    const attrs: Record<string, string> = {};
    for (const a of Array.from(el.attributes)) attrs[a.name] = a.value;
    return { id, tag: el.tagName.toLowerCase(), text: textOf(el), attrs };
  }

  private hostCall(op: string, args: any[]): unknown {
    const page = this.page;
    if (!page && op !== 'log') throw new Error('no document loaded');
    switch (op) {
      case 'select': {
        if (this.registry.length > 20000) throw new Error('too many element handles');
        const scope = this.el(args[1]);
        return Array.from(scope.querySelectorAll(String(args[0]))).slice(0, 5000).map((e) => this.describe(e));
      }
      case 'xpath': {
        const scope = this.el(args[1]);
        const res = page!.document.evaluate(String(args[0]), scope, null, 7, null);
        const out: unknown[] = [];
        for (let i = 0; i < Math.min(res.snapshotLength, 5000); i++) {
          const n = res.snapshotItem(i)!;
          out.push(n.nodeType === 1 ? this.describe(n as Element) : (n.nodeValue ?? n.textContent ?? '').trim());
        }
        return out;
      }
      case 'value':
        return evalStrings(page!, this.el(args[1]) as Element, args[0])[0] ?? null;
      case 'values':
        return evalStrings(page!, this.el(args[1]) as Element, args[0], { all: true });
      case 'html':
        return (this.el(args[0]) as Element).innerHTML ?? '';
      case 'outerHtml':
        return (this.el(args[0]) as Element).outerHTML ?? '';
      case 'text':
        return textOf(this.el(args[0]) as Element);
      case 'attr':
        return (this.el(args[0]) as Element).getAttribute?.(String(args[1])) ?? null;
      case 'resolve':
        return page!.resolve(args[0]) ?? null;
      case 'jsonLd':
        return page!.jsonLd;
      case 'embedded': {
        const v = page!.embedded(String(args[0]));
        return args[1] ? jsonPath(v, String(args[1])) ?? null : v ?? null;
      }
      case 'pageHtml':
        return page!.html;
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

  has(hook: HookName): boolean {
    return this.hooks.has(hook);
  }

  /** Call a hook with the given document loaded. Arguments and result are JSON values. */
  call<T = unknown>(hook: HookName, page: Page | null, ...args: unknown[]): T {
    if (!this.hooks.has(hook)) throw new SourceError('SCRIPT_ERROR', `Script does not define ${hook}()`);
    this.page = page;
    this.registry = [];
    const vm = this.vm;
    this.runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + this.opts.timeoutMs));
    const fn = vm.getProp(vm.global, hook);
    const argHandles = args.map((a) => {
      const r = vm.evalCode(`(${JSON.stringify(a ?? null)})`);
      return vm.unwrapResult(r);
    });
    try {
      const r = vm.callFunction(fn, vm.undefined, ...argHandles);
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
      argHandles.forEach((h) => h.dispose());
      this.page = null;
      this.registry = [];
    }
  }

  dispose(): void {
    try {
      this.vm.dispose();
      this.runtime.dispose();
    } catch {
      /* already disposed */
    }
  }
}
