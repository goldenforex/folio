import { describe, expect, it } from 'vitest';
import { engine } from '@folio/engine';
import { contentElement, filtersFor, simplifySelector, stableSelector } from '../src/builder/heuristics';
import { repeatedLines } from '../src/builder/lab';
import { matches, selectorsIn, structure } from '../src/builder/outline';

const html = `<html><body class="wp-theme-x">
  <div class="site-content"><div class="profile"><div class="post-title"><h1>The Novel</h1></div>
    <div class="summary_image"><img class="cover-img lazy" src="/c.jpg"></div></div>
    <div class="page-content-listing single-page"><div class="wrap"><ul class="main version-chap">
      <li><a href="/c/1">Chapter 1</a></li><li><a href="/c/2">Chapter 2</a></li><li><a href="/c/3">Chapter 3</a></li>
    </ul></div></div>
    <aside><a href="/other">Other novel</a></aside>
  </div></body></html>`;

describe('selector simplification', () => {
  const page = engine.parse(html, 'https://site.example/novel/x/');

  it('shortens a positional chain to one that selects the same single element, keeping the attribute', () => {
    expect(simplifySelector(page, 'body.wp-theme-x > div.site-content > div.profile > div.post-title > h1')).toBe('div.post-title > h1');
    expect(simplifySelector(page, 'div.site-content > div.profile > div.summary_image > img.cover-img.lazy@src')).toBe('img.cover-img@src');
  });

  it('shortens a chapter-list chain to its container and keeps exactly the same links', () => {
    const s = simplifySelector(page, 'div.site-content > div.page-content-listing.single-page > div.wrap > ul.main.version-chap a');
    expect(s).toMatch(/^(ul\.(main|version-chap)|\.(main|version-chap)|div\.page-content-listing|\.page-content-listing|div\.wrap|\.wrap) a$/);
    expect(Array.from(page.document.querySelectorAll(s)).map((a) => a.getAttribute('href'))).toEqual(['/c/1', '/c/2', '/c/3']);
  });

  it('leaves non-CSS rules, short selectors and selectors that match nothing alone', () => {
    for (const r of ['meta:og:title', 'xpath://h1', 'h1', 'div.nope > h1', 'const:x']) expect(simplifySelector(page, r)).toBe(r);
  });

  it('builds stable selectors that exist on every given page, skipping state and hash-like classes', () => {
    const p1 = engine.parse('<div class="chapter-body active a1b2c3d4e5"><p>x</p></div>', 'https://s.example/1');
    const p2 = engine.parse('<div class="chapter-body"><p>y</p></div>', 'https://s.example/2');
    expect(stableSelector(p1.document.querySelector('div')!, p1, [p2])).toBe('div.chapter-body');
  });
});

describe('content and boilerplate detection', () => {
  it('finds the element holding most of the prose', () => {
    const p = engine.parse(`<body><nav><p>${'menu '.repeat(20)}</p></nav><article class="story">${'<p>A long sentence of story text that goes on for a while.</p>'.repeat(8)}</article><div class="comments"><p>${'nice chapter '.repeat(10)}</p></div></body>`, 'https://s.example/');
    expect(contentElement(p)?.className).toBe('story');
  });

  it('treats only lines at the start or end of every chapter as boilerplate', () => {
    const a = ['Previous | Next', 'Story begins here.', '"You are late," said Oda.', 'More story.', 'Support us on our site'].join('\n');
    const b = ['Previous | Next', 'Different start.', 'Middle part.', '"You are late," said Oda.', 'Another line.', 'Ending.', 'Support us on our site'].join('\n');
    expect(repeatedLines([a, b]).sort()).toEqual(['Previous | Next', 'Support us on our site']);
    expect(repeatedLines([a])).toEqual([]);
    expect(new RegExp(filtersFor(['Support (us) on our site?'])[0]).test('  Support (us)  on our site?  ')).toBe(true);
  });
});

describe('structure comparison helpers', () => {
  it('lists CSS selectors inside rules and checks them against a page', () => {
    expect(selectorsIn(['div.a .b', 'meta:og:title', { select: 'img@src' }, 'css:self'])).toEqual(['div.a .b', 'img']);
    const p = engine.parse('<div id="main" class="a"><span class="b"></span></div>', 'https://s.example/');
    expect(matches(p, 'div.a .b')).toBe(true);
    expect(matches(p, '[[invalid')).toBe(false);
    expect([...structure(p)]).toEqual(expect.arrayContaining(['#main', 'div.a', '.a', 'span.b']));
  });
});
