/**
 * The source watcher.
 *
 *   node watch/watch.mjs                 read the real sources, update state
 *   node watch/watch.mjs --dry-run       read them, write nothing
 *   node watch/watch.mjs --fixtures DIR  read fixtures instead of the internet
 *
 * Detect and draft, never apply. This process has no code path that writes
 * under `data/`, and `refuseDataPath` below turns that from an intention into
 * something the test suite can prove. The reason is in the repository's own
 * history: the cabinets record was wrong for several builds because nobody had
 * read the instrument, and no feed would have caught it because the source
 * never changed. A watcher that edited records would have propagated that
 * mistake faster rather than catching it.
 *
 * It reports two different kinds of silence and never confuses them. "This page
 * is the same as last time" and "I could not read this page" are separate
 * outcomes all the way through, because a watcher that goes quiet exactly when
 * a site is having trouble is worse than no watcher at all.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from './net.mjs';
import { contentHash, meaningfulText } from './extract.mjs';
import { documentSource } from './documents.mjs';
import { FEEDS, loadFactBase, isRelevant, relatedRecords } from './sources.mjs';
import { composeBody, hasSomethingToSay, needsAPerson, summarise } from './report.mjs';
import { dateEvents } from './dates.mjs';
import { today, dayDiff } from '../src/util.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.join(here, '..');
const STATE_VERSION = 1;
/**
 * Per feed. This has to stay larger than the longest feed, or the oldest ids
 * fall off the end and look new again on the next run: Canada Gazette Part I
 * carries 431 issues in a single response today, so 300 was already too small
 * for it the moment that feed started being read properly.
 */
const KEEP_SEEN = 800;

/**
 * How many issues one run will open and read in detail.
 *
 * Ordinarily this is never reached; the Gazette publishes an issue a week or a
 * fortnight. It is here so that a feed being reordered, re-dated or re-issued
 * upstream cannot turn one run into hundreds of requests against gazette.gc.ca.
 * Anything over the limit is reported as unread and left unmarked, so the next
 * run picks it up rather than it being silently dropped.
 */
const MAX_EXPAND_PER_RUN = 6;

/**
 * How many past raw counts each feed remembers, and how many are needed before
 * they are worth comparing against.
 *
 * Eight covers four days at twice daily, which is enough to see a normal range
 * without state.json growing without bound. Three is the smallest history that
 * is not one bad reading: comparing against a single prior run would make the
 * first run after any upstream hiccup look like a collapse.
 */
const KEEP_COUNTS = 8;
const MIN_COUNT_HISTORY = 3;

/**
 * How far below its own recent floor a feed has to fall to be worth reporting.
 *
 * Half is a blunt number and it is meant to be. Every one of the four ordinary
 * feeds is either a standing index that only grows (CBSA lists notices back to
 * 2014) or a list pinned to a size the request itself asks for (Finance 25 of
 * at least 50 available, the Federal Register 40 of 5,449 matches, the Prime
 * Minister's ten, which is a fixed page size, since pages 0, 1 and 2 all return
 * exactly ten). None of them can halve through anything the sources do
 * normally, so anything this check fires on is a page that changed shape or a
 * parser that stopped fitting it.
 */
const THIN_FRACTION = 0.5;

/**
 * How long a feed may read fine and accept nothing before that is worth a line.
 *
 * The Prime Minister's feed accepted nothing for five weeks after the watcher
 * shipped, because its relevance test could not match the way his statements
 * are titled, and there was no way to know without opening state.json. Four
 * weeks is long enough that an honestly quiet source is not nagged, and short
 * enough that a blind one is noticed inside a month. Reported at most once per
 * period per feed, and never for the Gazette, whose issues are read whole and
 * judged entry by entry rather than as a list that ought to hold something.
 */
const QUIET_DAYS = 28;

/* ------------------------------------------------------------------ */
/* The boundary that is the product                                    */

/**
 * Refuse to write anywhere near the fact base.
 *
 * This is not defensive programming for its own sake. It is the one rule the
 * whole brief is downstream of, and it is here as an executable statement so
 * that a later change which "helpfully" makes the watcher update a `verified`
 * date fails loudly instead of quietly working.
 */
export function refuseDataPath(root, file) {
  const rel = path.relative(path.resolve(root), path.resolve(file));
  const norm = rel.split(path.sep).join('/');
  if (norm === 'data' || norm.startsWith('data/')) {
    throw new Error(
      `the watcher refuses to write ${norm}: nothing under data/ is ever written by a script. `
      + 'A verified date means a person opened the primary instrument.');
  }
  return file;
}

/** State may only ever live under watch/. */
function assertStatePath(root, file) {
  refuseDataPath(root, file);
  const norm = path.relative(path.resolve(root), path.resolve(file)).split(path.sep).join('/');
  if (norm !== 'watch/state.json' && !norm.startsWith('watch/')) {
    throw new Error(`state must live under watch/, got ${norm}`);
  }
  return file;
}

function writeGuarded(root, file, text) {
  refuseDataPath(root, file);
  mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  writeFileSync(file, text);
}

/* ------------------------------------------------------------------ */
/* State                                                               */

export function emptyState() {
  return { version: STATE_VERSION, lastRun: null, feeds: {}, sources: {}, dates: {} };
}

export function loadState(file) {
  if (!existsSync(file)) return emptyState();
  try {
    const s = JSON.parse(readFileSync(file, 'utf8'));
    return {
      version: STATE_VERSION,
      lastRun: s.lastRun || null,
      feeds: s.feeds || {},
      sources: s.sources || {},
      dates: s.dates || {}
    };
  } catch (e) {
    // A corrupt state file means "start again from baseline", which reports
    // nothing this run rather than reporting everything as new.
    process.stderr.write(`watch: state unreadable (${e.message}), starting from baseline\n`);
    return emptyState();
  }
}

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */

/**
 * A fetch-compatible function backed by a directory of files and a manifest.
 * The test suite uses this instead of the live internet, because a suite that
 * fails when a government site is slow is a suite that gets disabled.
 */
export function fixtureFetch(dir) {
  const manifest = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  return async (url, opts = {}) => {
    // A "*" entry stands in for every URL the manifest does not name, so a
    // fixture set does not have to be rewritten each time a record gains or
    // loses a source. Without one, an unnamed URL is a 404.
    // A longer key ending in "*" stands in for the addresses it begins.
    const prefix = Object.keys(manifest).filter(k => k.length > 1 && k.endsWith('*') && url.startsWith(k.slice(0, -1)))
      .sort((a, b) => b.length - a.length)[0];
    const entry = manifest[url] || manifest[prefix] || manifest['*'];
    if (!entry) return response(404, '', {});
    if (entry.status && !(entry.status >= 200 && entry.status < 300)) return response(entry.status, '', {});
    if (entry.error) { const e = new Error(entry.error); e.name = entry.errorName || 'Error'; throw e; }
    const headers = opts.headers || {};
    // Honour a conditional request the way a well-configured server would.
    if (entry.etag && headers['if-none-match'] === entry.etag) return response(304, '', {});
    // {{url}} stands for the address asked for, so that one fixture page can be
    // served for many sources without them all being the same document, and
    // {{id}} for the document number at the end of an API address.
    const body = entry.body === undefined ? ''
      : readFileSync(path.join(dir, entry.body), 'utf8').replaceAll('{{url}}', url)
        .replaceAll('{{id}}', new URL(url).pathname.split('/').pop().replace(/\.json$/, ''));
    return response(entry.status || 200, body, { etag: entry.etag, 'last-modified': entry.lastModified });
  };
}

function response(status, body, headers) {
  const map = new Map(Object.entries(headers).filter(([, v]) => v != null)
    .map(([k, v]) => [k.toLowerCase(), v]));
  return { status, headers: { get: k => map.get(String(k).toLowerCase()) ?? null }, text: async () => body };
}

/* ------------------------------------------------------------------ */
/* Reading one issue                                                   */

/**
 * Open an issue a feed has just announced, and return the entries in it that
 * are worth a person's attention.
 *
 * This is the second request, and it is the whole reason the Gazette is worth
 * watching at all. The feed says "Part II, volume 159, number 17" and the
 * contents page says "Customs Tariff — Order Amending the Schedule to the
 * Customs Tariff, SOR/2026-173". Only the second of those can be matched
 * against a fact base, so relevance is decided here rather than on the feed
 * item, and an issue containing nothing relevant correctly produces nothing.
 *
 * A failure to open the issue is returned rather than thrown, because the
 * caller has to be able to tell it apart from an issue that held nothing.
 */
async function readIssue(client, feed, issue, factBase) {
  const res = await client.get(issue.link);
  if (res.kind === 'unread') return { ok: false, reason: res.reason };
  if (res.kind === 'unchanged') return { ok: true, items: [], dropped: [] };

  const entries = feed.expand(res.body, issue.link);
  // An issue of the Gazette always contains at least one instrument. Opening
  // one and finding none means the contents page no longer has the shape the
  // parser expects, not that the issue was empty.
  if (!entries.length) return { ok: true, items: [], dropped: [], empty: true };

  const items = [];
  const dropped = [];
  for (const entry of entries) {
    if (!isRelevant(entry, factBase, feed)) { dropped.push(entry); continue; }
    items.push({
      feed: feed.key,
      name: feed.name,
      title: entry.title || entry.id,
      link: entry.link,
      date: entry.date || issue.date,
      proposal: feed.weight === 'proposal',
      records: relatedRecords(entry, factBase),
      issue: issue.title
    });
  }
  return { ok: true, items, dropped };
}

/* ------------------------------------------------------------------ */
/* Generic pages                                                       */

/**
 * Forget stored fingerprints that more than one cited address shares.
 *
 * Different documents cannot have the same text, so a shared fingerprint is a
 * bot check or an empty shell that an earlier run mistook for a source. All 23
 * federalregister.gov addresses held one from 15 September to 22 December 2026
 * and were reported as read and unchanged throughout. Dropped whole, etag
 * included, so the next good reading is a fresh baseline and not a move.
 *
 * Since markGeneric no such fingerprint is ever stored, so after the first run
 * this finds nothing.
 */
export function dropSharedBaselines(sources) {
  const count = new Map();
  for (const s of Object.values(sources)) {
    if (s.hash) count.set(s.hash, (count.get(s.hash) || 0) + 1);
  }
  const out = {};
  const cleared = [];
  for (const [url, s] of Object.entries(sources)) {
    if (s.hash && count.get(s.hash) > 1) { cleared.push(url); continue; }
    out[url] = s;
  }
  return { sources: out, cleared };
}

/**
 * Turn readings that share a fingerprint into unread ones, in place.
 *
 * An address answering 304 takes part with its stored fingerprint, because
 * "unchanged since the bot check" is not a reading either. Nothing here knows
 * what any particular wall looks like, so it catches the next one as well. It
 * cannot catch a generic page served to a single address.
 */
export function markGeneric(readings) {
  const byHash = new Map();
  for (const r of readings) {
    if (r.kind === 'unread' || !r.hash) continue;
    if (!byHash.has(r.hash)) byHash.set(r.hash, []);
    byHash.get(r.hash).push(r);
  }
  const found = [];
  for (const [hash, group] of byHash) {
    if (group.length < 2) continue;
    const seen = group.find(r => r.length !== undefined) || {};
    found.push({ hash, count: group.length, length: seen.length, opening: seen.opening });
    for (const r of group) {
      r.kind = 'unread';
      r.generic = true;
      r.reason = `the same page came back for ${group.length} different addresses, `
        + 'probably a bot check or an empty shell';
    }
  }
  return found;
}

/* ------------------------------------------------------------------ */
/* The run                                                             */

export async function run(opts = {}) {
  const root = opts.root || DEFAULT_ROOT;
  const statePath = assertStatePath(root, opts.state || path.join(root, 'watch', 'state.json'));
  const runDate = opts.runDate || today();

  const factBase = loadFactBase(root);
  const state = loadState(statePath);
  const next = { version: STATE_VERSION, lastRun: runDate, feeds: {}, sources: {}, dates: {} };

  const client = opts.client || new Client({
    fetchImpl: opts.fetchImpl,
    delayMs: opts.delayMs ?? 1000,
    checkRobots: opts.checkRobots !== false
  });

  const newItems = [];
  const moved = [];
  const unread = [];
  /**
   * Read cleanly, and produced nothing at all.
   *
   * Its own category rather than a kind of `unread`, because these pages were
   * read: the request was fine and the body arrived. `unread` means the client
   * could not get the page, and folding this into it would repeat one layer up
   * the confusion this project spent a whole round removing one layer down.
   *
   * Counted before relevance, never after. Zero relevant items is an ordinary
   * quiet week and says nothing is wrong. Zero raw items is a parser that has
   * stopped fitting its page, which is what four of these six sources were
   * doing while every run reported everything readable.
   */
  const emptyParse = [];
  /**
   * Read fine, produced items, and produced far fewer than this feed usually
   * does.
   *
   * The gap left open when emptyParse shipped. That one catches a parser that
   * returns nothing; this catches one that returns three notices where the
   * index has held two hundred for months, which until now read as an ordinary
   * run. Its own category for the same reason again: the page was read, so it
   * is not unread, and items came back, so it is not an empty parse.
   *
   * The Gazette is deliberately not covered. Its second request reads one
   * issue, and issue sizes vary honestly, so there is no stable floor to
   * compare against and any threshold would be invented rather than observed.
   */
  const thinParse = [];
  /**
   * Read fine, and nothing it held was judged relevant for four weeks. Not a
   * fault in the page, possibly a fault in the judging; see QUIET_DAYS.
   */
  const quietFeeds = [];
  /**
   * What each feed read and judged not relevant, this run. Never in the issue,
   * which would bury the signal under everything correctly ignored; printed by
   * --show-dropped so that the judging can be inspected on demand.
   */
  const dropped = [];
  /**
   * Ids already reported, by any feed, on this run or an earlier one. Both
   * Federal Register queries return the same proclamation when it names Canada
   * and says "tariff", and it should arrive once.
   */
  const reported = new Set(Object.values(state.feeds)
    .flatMap(f => (Array.isArray(f.seen) ? f.seen : [])));

  /* ---- half one: new material ---- */
  for (const feed of (opts.feeds || FEEDS)) {
    const prev = state.feeds[feed.key] || {};
    const res = feed.method === 'POST'
      ? await client.post(feed.url, feed.body, prev)
      : await client.get(feed.url, prev);

    if (res.kind === 'unread') {
      // Carry the previous state forward untouched. Not knowing what a feed
      // says must never look like the feed having gone quiet.
      next.feeds[feed.key] = prev;
      unread.push({ what: feed.name, url: feed.url, reason: res.reason, ids: [] });
      continue;
    }
    if (res.kind === 'unchanged') { next.feeds[feed.key] = prev; continue; }

    const parsed = feed.parse(res.body, feed.url);
    // Before the relevance filter, deliberately. None of these sources is
    // asked for a date range; every one is a standing list of the most recent
    // items of its kind, so an empty parse is a broken reader rather than a
    // quiet week, and it is worth saying out loud on its own.
    if (!parsed.length) emptyParse.push({ what: feed.name, url: feed.url });

    // The same reading, against this feed's own recent history rather than
    // against zero. Only when it produced something: a count of nothing is
    // already emptyParse's to report, and saying it twice helps nobody.
    const history = Array.isArray(prev.counts) ? prev.counts : [];
    if (parsed.length && history.length >= MIN_COUNT_HISTORY) {
      const usual = Math.min(...history);
      if (parsed.length < usual * THIN_FRACTION) {
        thinParse.push({
          what: feed.name, url: feed.url, count: parsed.length, usual, recent: history
        });
      }
    }
    // An expanding feed lists issues rather than instruments, and an issue's
    // own title can never match a record. Every issue is tracked so it is
    // opened once; whether anything in it matters is decided on its contents.
    let items = parsed;
    const droppedHere = [];
    if (!feed.expand) {
      items = [];
      for (const i of parsed) (isRelevant(i, factBase, feed) ? items : droppedHere).push(i);
    }
    const seen = Array.isArray(prev.seen) ? prev.seen : null;
    const ids = [];

    if (seen) {
      let opened = 0;
      for (const item of items) {
        if (seen.includes(item.id)) { ids.push(item.id); continue; }

        if (feed.expand) {
          if (opened >= MAX_EXPAND_PER_RUN) {
            // Not marked seen, so this is picked up next run rather than lost.
            unread.push({
              what: `${feed.name}, ${item.title || item.id}`,
              url: item.link,
              reason: `more new issues than one run opens (limit ${MAX_EXPAND_PER_RUN})`,
              ids: []
            });
            continue;
          }
          opened++;
          const read = await readIssue(client, feed, item, factBase);
          if (!read.ok) {
            // An issue that could not be opened is not an issue with nothing
            // in it, and it stays unmarked so the next run tries again.
            unread.push({ what: `${feed.name}, ${item.title || item.id}`,
                          url: item.link, reason: read.reason, ids: [] });
            continue;
          }
          if (read.empty) {
            emptyParse.push({ what: `${feed.name}, ${item.title || item.id}`, url: item.link });
          }
          newItems.push(...read.items);
          droppedHere.push(...read.dropped);
        } else if (!reported.has(item.id)) {
          reported.add(item.id);
          newItems.push({
            feed: feed.key,
            name: feed.name,
            title: item.title || item.id,
            link: item.link,
            date: item.date,
            proposal: feed.weight === 'proposal',
            records: relatedRecords(item, factBase)
          });
        }
        ids.push(item.id);
      }
    } else {
      // A first sighting of a feed is a baseline, not a hundred new items.
      ids.push(...items.map(i => i.id));
    }
    if (droppedHere.length) dropped.push({ key: feed.key, what: feed.name, items: droppedHere });

    // Quiet, judged on what the list holds now rather than on what was new:
    // a feed whose relevant items are all old ones is reading fine.
    const watchedSince = prev.watchedSince || runDate;
    let lastRelevant = prev.lastRelevant || null;
    let quietReported = prev.quietReported || null;
    if (!feed.expand) {
      if (items.length) lastRelevant = runDate;
      const since = lastRelevant || watchedSince;
      const quietFor = dayDiff(since, runDate);
      if (!items.length && quietFor >= QUIET_DAYS
          && (!quietReported || dayDiff(quietReported, runDate) >= QUIET_DAYS)) {
        quietFeeds.push({ what: feed.name, url: feed.url, since, days: quietFor, read: parsed.length });
        quietReported = runDate;
      }
    }

    next.feeds[feed.key] = {
      seen: [...new Set([...ids, ...(seen || [])])].slice(0, KEEP_SEEN),
      // Raw, not relevant. What this feed handed over, so the next run can tell
      // a quiet week from a reader that has stopped fitting its page. Recorded
      // only when the feed was actually read: a 304 carries the old state
      // forward and must not add a reading nobody took.
      counts: [parsed.length, ...history].slice(0, KEEP_COUNTS),
      etag: res.etag || prev.etag,
      lastModified: res.lastModified || prev.lastModified,
      lastRead: runDate,
      watchedSince,
      ...(lastRelevant ? { lastRelevant } : {}),
      ...(quietReported ? { quietReported } : {})
    };
  }

  /* ---- half two: drift in sources already cited ---- */
  // Read everything first, judge afterwards. Whether a page is generic can only
  // be seen by looking across the run: one bot check looks like any other page.
  const { sources: known, cleared } = dropSharedBaselines(state.sources);
  const readings = [];
  for (const [url, { label, ids }] of factBase.citedBy) {
    const doc = documentSource(url);
    const via = doc ? doc.via : undefined;
    // A fingerprint taken from the page says nothing about one taken from the
    // API, so a change in how a source is read starts a fresh baseline.
    const prev = known[url] && known[url].via === via ? known[url] : {};
    const res = await client.get(doc ? doc.url : url, prev);
    const reading = { url, label, ids, prev, via, kind: res.kind, reason: res.reason };
    if (res.kind === 'ok' && res.status !== 200) {
      // 202 and its neighbours are how some hosts serve a holding page.
      reading.kind = 'unread';
      reading.reason = `HTTP ${res.status}, an answer that is not the page itself`;
    } else if (res.kind === 'ok' && doc && doc.text(res.body) === null) {
      reading.kind = 'unread';
      reading.reason = 'the answer was not the document asked for';
    } else if (res.kind === 'ok') {
      const content = doc ? doc.text(res.body) : res.body;
      const text = meaningfulText(content);
      Object.assign(reading, {
        hash: contentHash(content), length: text.length, opening: text.slice(0, 80),
        etag: res.etag, lastModified: res.lastModified
      });
    } else if (res.kind === 'unchanged') {
      reading.hash = prev.hash;
    }
    if (doc && reading.kind === 'unread') {
      // An API that is down is down for all its documents: one line, not 23.
      reading.reason = `read through ${doc.name}: ${reading.reason}`;
      reading.group = `${via} ${reading.reason}`;
    }
    readings.push(reading);
  }

  const generic = markGeneric(readings);
  for (const r of readings) {
    const { url, label, ids, prev } = r;
    if (r.kind === 'unread') {
      // No new hash is recorded. The next run compares against the last
      // reading that actually succeeded, which is the only honest baseline.
      // Unless that baseline is itself the generic page, in which case there is
      // none: keeping it would call the real page "moved" when it comes back,
      // and keeping its etag would let a 304 vouch for it.
      next.sources[url] = r.generic && prev.hash === r.hash ? {} : prev;
      unread.push({
        what: label || 'cited source', url, reason: r.reason, ids,
        ...(r.generic ? { group: r.hash } : r.group ? { group: r.group } : {})
      });
      continue;
    }
    if (r.kind === 'unchanged') { next.sources[url] = prev; continue; }

    if (prev.hash && prev.hash !== r.hash) moved.push({ url, label, ids });
    next.sources[url] = {
      hash: r.hash,
      via: r.via,
      // Stored for the quarterly review. No rule reads it yet: a threshold for
      // "far shorter than last time" needs real readings to be set from.
      length: r.length,
      etag: r.etag || undefined,
      lastModified: r.lastModified || undefined,
      lastRead: runDate
    };
  }

  /* ---- the calendar: dates the records themselves state ---- */
  const dates = dateEvents([...factBase.shocks, ...factBase.steps], runDate, state.dates);
  next.dates = dates.next;

  const report = {
    newItems, moved, unread, emptyParse, thinParse, quietFeeds,
    comingUp: dates.comingUp, arrived: dates.arrived, runDate
  };
  const result = {
    report,
    state: next,
    raise: hasSomethingToSay(report),
    // Whether what was found needs a person before the issue may close. See
    // needsAPerson; the body carries the marker the workflow looks for.
    sticky: needsAPerson(report),
    summary: summarise(report),
    body: hasSomethingToSay(report) ? composeBody(report) : '',
    dropped,
    // For the run log only: what the generic pages looked like, and how many
    // stored fingerprints were thrown away for being shared.
    generic,
    cleared,
    counts: { cited: factBase.citedBy.size, feeds: (opts.feeds || FEEDS).length }
  };

  if (!opts.dryRun) writeGuarded(root, statePath, JSON.stringify(next, null, 2) + '\n');
  if (opts.out) writeGuarded(root, opts.out, result.body);
  if (opts.json) writeGuarded(root, opts.json, JSON.stringify(result.report, null, 2) + '\n');

  return result;
}

/* ------------------------------------------------------------------ */
/* CLI                                                                 */

const HELP = `The Plain Trade Desk source watcher.

  node watch/watch.mjs [options]

  --fixtures DIR   read from a fixture manifest instead of the network
  --state PATH     state file (default watch/state.json)
  --out PATH       write the issue body here; empty when there is nothing to say
  --json PATH      write the machine-readable report here
  --dry-run        do not write state
  --show-dropped   also list, feed by feed, what was read and judged not relevant
  --no-robots      skip the robots.txt check (fixtures only)
  --delay MS       pause between requests (default 1000)
  --help

It reads government sources and reports what a person should go and read,
including dates the records themselves state that are coming up or have
arrived. It never writes anything under data/ and never sets a verified date.

To see what the relevance rules are throwing away without changing anything:

  node watch/watch.mjs --dry-run --show-dropped
`;

/** The --show-dropped listing. Plain text for a terminal, never an issue. */
export function formatDropped(dropped) {
  if (!dropped.length) return 'Dropped as not relevant: nothing, on any feed read this run.\n';
  const out = ['Dropped as not relevant, by feed (read this run, judged and set aside):'];
  for (const d of dropped) {
    out.push('', `  ${d.what} (${d.items.length})`);
    for (const i of d.items) out.push(`    - ${i.title || i.id}${i.link ? `\n      ${i.link}` : ''}`);
  }
  return out.join('\n') + '\n';
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => argv[++i];
    if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--fixtures') o.fixtures = val();
    else if (a === '--state') o.state = val();
    else if (a === '--out') o.out = val();
    else if (a === '--json') o.json = val();
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--show-dropped') o.showDropped = true;
    else if (a === '--no-robots') o.checkRobots = false;
    else if (a === '--delay') o.delayMs = Number(val());
    else if (a === '--root') o.root = val();
  }
  return o;
}

const isMain = process.argv[1]
  && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) { process.stdout.write(HELP); process.exit(0); }
  if (o.fixtures) {
    o.fetchImpl = fixtureFetch(o.fixtures);
    o.delayMs = o.delayMs ?? 0;
    if (o.checkRobots === undefined) o.checkRobots = false;
  }
  run(o).then(r => {
    process.stdout.write(`Plain Trade Desk watcher, ${r.report.runDate}\n`);
    process.stdout.write(`  ${r.counts.feeds} feeds, ${r.counts.cited} cited sources\n`);
    process.stdout.write(`  ${r.summary}\n`);
    if (r.cleared.length) {
      process.stdout.write(`  ${r.cleared.length} stored fingerprints were shared between addresses and have been dropped\n`);
    }
    for (const p of r.generic) {
      process.stdout.write(`  generic page ${p.hash.slice(0, 12)} for ${p.count} addresses, `
        + `${p.length ?? 'unknown'} characters: ${JSON.stringify(p.opening ?? '')}\n`);
    }
    if (o.showDropped) process.stdout.write('\n' + formatDropped(r.dropped));
    if (process.env.GITHUB_OUTPUT) {
      // Whether to close a quiet issue is decided from the marker in the issue
      // itself, not from this run, because the items holding it open were
      // reported by an earlier run.
      writeFileSync(process.env.GITHUB_OUTPUT, `raise=${r.raise ? 'yes' : 'no'}\n`, { flag: 'a' });
    }
    process.exit(0);
  }).catch(e => {
    process.stderr.write(`watch failed: ${e.stack || e.message}\n`);
    process.exit(1);
  });
}
