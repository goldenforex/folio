/**
 * Content for the Folio test site: a small catalogue of original novels whose chapter text is
 * generated deterministically from a seed, so every run serves exactly the same pages.
 */

export interface TestNovel {
  slug: string;
  id: number;
  title: string;
  altTitles: string[];
  author: string;
  genres: string[];
  tags: string[];
  status: 'ongoing' | 'completed' | 'hiatus';
  description: string[];
  chapters: number;
  views: number;
  /** Which layouts publish this novel. */
  layouts: Array<'classic' | 'modern' | 'archive'>;
  cast: string[];
  place: string;
  /** Index (1-based) of a chapter that is locked on the classic layout, if any. */
  lockedChapter?: number;
}

export const NOVELS: TestNovel[] = [
  {
    slug: 'the-lantern-keeper', id: 101, title: 'The Lantern Keeper', altTitles: ['Keeper of Lanterns'], author: 'Mei Lin',
    genres: ['Fantasy', 'Mystery'], tags: ['Lighthouse', 'Small Town', 'Slow Burn'], status: 'ongoing',
    description: ['In a harbour town where the fog never lifts, Ren inherits the duty of lighting the old lanterns every night.', 'But some lanterns light paths that should have stayed dark.'],
    chapters: 34, views: 98000, layouts: ['classic', 'modern'], cast: ['Ren', 'Hana', 'Captain Oda', 'Mira'], place: 'Greyhaven', lockedChapter: 33,
  },
  {
    slug: 'ashes-of-aurelia', id: 102, title: 'Ashes of Aurelia', altTitles: ["Aurelia's Ashes"], author: 'J. R. Callow',
    genres: ['Fantasy', 'Drama'], tags: ['Alchemy', 'Rebuilding', 'Female Lead'], status: 'completed',
    description: ['A disgraced alchemist returns to rebuild the city her experiment burned.', 'No one trusts her. She does not trust herself.'],
    chapters: 60, views: 152000, layouts: ['modern'], cast: ['Ilse', 'Marten', 'the Guildmistress', 'Pell'], place: 'Aurelia',
  },
  {
    slug: 'clockwork-orchard', id: 103, title: 'The Clockwork Orchard', altTitles: [], author: 'Tobias Wren',
    genres: ['Steampunk', 'Slice of Life'], tags: ['Gardening', 'Machines'], status: 'ongoing',
    description: ['Every apple in the orchard is a tiny brass machine, and every one keeps a slightly different time.', 'Tobias was hired to wind them. Nobody told him there were eleven thousand trees.'],
    chapters: 22, views: 41000, layouts: ['classic', 'archive'], cast: ['Tobias', 'Widow Pemberton', 'Clank', 'Elsie'], place: 'Brasswood',
  },
  {
    slug: 'winter-lessons', id: 104, title: 'Winter Lessons', altTitles: ['Lessons of Winter'], author: 'Aru Sato',
    genres: ['Drama', 'Slice of Life'], tags: ['Coming of Age', 'Snow'], status: 'completed',
    description: ['The first lesson of winter is that the cold is patient, and you must be more patient still.'],
    chapters: 18, views: 27000, layouts: ['archive'], cast: ['Aru', 'Grandmother Sato', 'Kenji', 'Yui'], place: 'Hokuto Valley',
  },
  {
    slug: 'the-cartographers-daughter', id: 105, title: "The Cartographer's Daughter", altTitles: [], author: 'Lucía Ferro',
    genres: ['Adventure', 'Fantasy'], tags: ['Maps', 'Travel', 'Found Family'], status: 'ongoing',
    description: ['Her father mapped every coast in the known world, except the one he disappeared from.', 'Nell sets sail with his last unfinished chart.'],
    chapters: 41, views: 76000, layouts: ['classic', 'modern'], cast: ['Nell', 'Bosun Hale', 'Teodor', 'the Navigator'], place: 'Port Sable',
  },
  {
    slug: 'star-ferry-night-shift', id: 106, title: 'Star-Ferry Night Shift', altTitles: ['Night Shift on the Star Ferry'], author: 'Priya Nandakumar',
    genres: ['Science Fiction', 'Comedy'], tags: ['Space', 'Workplace', 'Found Family'], status: 'hiatus',
    description: ['The ferry between the moons runs all night, and so does Dev, its only conductor.', 'The passengers are strange. The cargo is stranger.'],
    chapters: 15, views: 33000, layouts: ['modern', 'archive'], cast: ['Dev', 'Captain Ruiz', 'Unit Seven', 'Ama'], place: 'the Lunar Ring',
  },
  {
    slug: 'a-quiet-kind-of-magic', id: 107, title: 'A Quiet Kind of Magic', altTitles: [], author: 'Hollis Grey',
    genres: ['Fantasy', 'Romance'], tags: ['Bookshop', 'Cozy'], status: 'ongoing',
    description: ['A bookshop where the books rearrange themselves at night, and a shopkeeper who pretends not to notice.'],
    chapters: 27, views: 64000, layouts: ['classic'], cast: ['Wren', 'Mr. Abernathy', 'Felix', 'the Cat'], place: 'Little Hallow',
  },
];

export function chapterCount(n: TestNovel, extra: Record<string, number>): number {
  return n.chapters + (extra[n.slug] ?? 0);
}

/* ----------------------------------------------------------------------------------------- */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const OPENINGS = [
  'The morning came grey and reluctant over {place}',
  'Nobody in {place} remembered the last time it had been this quiet',
  'By the time {a} reached the old gate, the rain had already decided to stay',
  'It began, as most trouble in {place} began, with a knock at the wrong hour',
  'The lamps along the waterfront flickered once, then held',
  '{a} had promised, more than once, never to come back to this street',
];
const ACTIONS = [
  '{a} turned the problem over like a stone in a pocket, feeling for its edges',
  '{b} laughed, though there was nothing in the sound that could be called amusement',
  'somewhere above them, a shutter banged in the wind',
  '{a} counted the steps out of habit, one hundred and twelve, then lost count',
  'the smell of salt and smoke drifted in through the cracked window',
  '{b} set down the cup with the care of someone handling something far more fragile',
  'the map on the table had been folded so often that its creases had become roads of their own',
  'a bell rang somewhere below, a single note that hung in the air too long',
  '{a} pretended not to notice the way {b} kept glancing at the door',
  'the clock on the mantel ticked with a patience that felt almost like judgement',
];
const REFLECTIONS = [
  'It was not fear, exactly. It was the feeling of standing at the edge of a story that had already started without you.',
  'Some promises were made to be kept. Others were made so that someone, someday, would have to decide whether to break them.',
  'There is a particular silence that follows a question nobody wants to answer, and the room was full of it.',
  'The worst part was not knowing. The second worst part was suspecting.',
  'Later, much later, {a} would remember this as the moment everything tilted.',
  'Every town has its secrets, but {place} kept its own like a miser keeps coins: counted, and recounted, and never spent.',
];
const DIALOGUE = [
  '"You are late," said {b}. "Again."',
  '"I know what I saw," {a} insisted. "I am not asking you to believe me. I am asking you to look."',
  '"Do you ever wonder," {b} asked quietly, "whether we are the ones being watched?"',
  '"Leave it until morning," {b} said. "Whatever it is, it will still be there."',
  '"That is not a door," {a} said slowly. "Doors do not breathe."',
  '"Tell me the truth, just once," {a} said, "and I will never ask again."',
  '"We could run," {b} offered, without much conviction.',
];

function fill(s: string, n: TestNovel, rnd: () => number): string {
  const a = n.cast[Math.floor(rnd() * 2)];
  let b = n.cast[1 + Math.floor(rnd() * (n.cast.length - 1))];
  if (b === a) b = n.cast[(n.cast.indexOf(a) + 1) % n.cast.length];
  return s.replace(/\{a\}/g, a).replace(/\{b\}/g, b).replace(/\{place\}/g, n.place);
}

function cap(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

const TITLES = ['Fog', 'The Key', 'Salt and Smoke', 'A Name in the Ledger', 'The Drowned Bell', 'Low Tide', 'What the Map Forgot', 'Embers', 'An Unexpected Guest', 'Night Market', 'The Long Stair', 'Glass and Iron', 'The Quiet Hour', 'Letters', 'Crossing', 'Old Debts', 'A Door That Breathes', 'First Snow', 'The Archive', 'Homecoming'];

export function chapterTitle(n: TestNovel, i: number): string {
  if (i === 0) return 'Prologue';
  const rnd = mulberry32(n.id * 1000 + i);
  return TITLES[Math.floor(rnd() * TITLES.length)];
}

/** Paragraphs of chapter i (0 = prologue). Deterministic. */
export function chapterParagraphs(n: TestNovel, i: number): string[] {
  const rnd = mulberry32(n.id * 7919 + i * 104729);
  const count = 12 + Math.floor(rnd() * 8);
  const out: string[] = [];
  out.push(`${fill(OPENINGS[Math.floor(rnd() * OPENINGS.length)], n, rnd)}, and ${fill(ACTIONS[Math.floor(rnd() * ACTIONS.length)], n, rnd)}.`);
  for (let p = 1; p < count; p++) {
    const r = rnd();
    if (r < 0.25) out.push(fill(DIALOGUE[Math.floor(rnd() * DIALOGUE.length)], n, rnd));
    else if (r < 0.32 && p > 3 && p < count - 3 && !out.includes('* * *')) out.push('* * *');
    else {
      const sentences = 2 + Math.floor(rnd() * 3);
      const parts: string[] = [];
      for (let s = 0; s < sentences; s++) {
        parts.push(rnd() < 0.3 ? fill(REFLECTIONS[Math.floor(rnd() * REFLECTIONS.length)], n, rnd) : `${cap(fill(ACTIONS[Math.floor(rnd() * ACTIONS.length)], n, rnd))}.`);
      }
      out.push(parts.join(' '));
    }
  }
  out.push(`When ${n.cast[0]} finally slept that night, it was with the uneasy certainty that chapter ${i + 1} of this story would not be kind.`);
  return out;
}

export function chapterDate(n: TestNovel, i: number): Date {
  return new Date(Date.UTC(2024, 0, 1) + (n.id % 7) * 86400000 + i * 3 * 86400000);
}
