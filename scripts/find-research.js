#!/usr/bin/env node
/**
 * Weekly research finder: searches the web for new AIxBio work that isn't in
 * the library yet, and writes a reading list for a human to review.
 *
 * THIS SCRIPT NEVER WRITES TO ZOTERO OR AIRTABLE. It produces a list; you add
 * the items you want to Zotero by hand, and the existing Zotero → Airtable →
 * site pipeline takes it from there.
 *
 * How it works:
 *   1. Research. Claude (with web search + web fetch) hunts for items published
 *      in the lookback window. It is shown every title already in the library
 *      and every item suggested in earlier weeks, so it can skip them.
 *   2. Extract. A second, tool-free call turns the research notes into strict
 *      JSON via structured outputs. Two calls rather than one because web
 *      search answers carry citations, and citations can't be combined with
 *      structured outputs in the same request.
 *   3. Check. Every candidate is de-duplicated against the library and past
 *      reports by DOI / URL / title, and each URL is fetched once to catch
 *      dead or invented links.
 *   4. Write. research-finds/YYYY-MM-DD.json (machine-readable; also the memory
 *      that stops the same item being suggested two weeks running) and
 *      research-finds/YYYY-MM-DD.md (the human reading list, also used as the
 *      body of the weekly GitHub issue).
 *
 * Env:
 *   ANTHROPIC_API_KEY  (required)
 *   FIND_MODEL         (optional) defaults to claude-sonnet-5-5. If you switch
 *                      model, update the PRICE_* constants below to match.
 *   FIND_EFFORT        (optional) research-step effort, defaults to high
 *
 * Flags:
 *   --days N           lookback window in days (default 10: a week plus overlap,
 *                      so a slow-to-index item isn't missed between runs)
 *   --max-searches N   cap on web searches (default 30)
 *   --max-fetches N    cap on page fetches (default 20)
 *   --date YYYY-MM-DD  override "today" (for re-running a missed week)
 *   --out-dir PATH     override the output directory
 *   --skip-url-check   don't fetch candidate URLs
 */

'use strict';

const fs = require('fs');
const path = require('path');
const Anthropic = require('@anthropic-ai/sdk');

const ROOT = path.join(__dirname, '..');
const LIBRARY_FILE = path.join(ROOT, 'data', 'library.json');
const VOCAB_FILE = path.join(__dirname, 'tag-vocabulary.json');
const DEFAULT_OUT_DIR = path.join(ROOT, 'research-finds');

const MODEL = process.env.FIND_MODEL || 'claude-sonnet-5-5';
const EFFORT = process.env.FIND_EFFORT || 'high';

// Claude Sonnet 5.5 list prices, for the cost line in the report. Web search is
// billed separately at $10 per 1,000 searches.
const PRICE_IN_PER_MTOK = 2.0;
const PRICE_OUT_PER_MTOK = 10.0;
const PRICE_CACHE_READ_PER_MTOK = 0.1;
const PRICE_CACHE_WRITE_PER_MTOK = 2.5;
const PRICE_PER_SEARCH = 0.01;

// pause_turn resumptions allowed in the research step before we give up and
// extract whatever was found. Each one is a further server-side tool loop.
const MAX_CONTINUATIONS = 8;

const ITEM_TYPES = [
  'Journal article',
  'Preprint',
  'Report',
  'Blog post',
  'Webpage',
  'Magazine article',
  'Newspaper article',
  'Book',
  'Book section',
];

/* ------------------------------------------------------------------ *
 * CLI
 * ------------------------------------------------------------------ */

function parseArgs(argv) {
  const opts = {
    days: 10,
    maxSearches: 30,
    maxFetches: 20,
    date: null,
    outDir: DEFAULT_OUT_DIR,
    urlCheck: true,
  };
  const num = (v, flag) => {
    const n = Number(v);
    if (!Number.isInteger(n) || n <= 0) throw new Error(`${flag} needs a positive whole number`);
    return n;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--days') opts.days = num(argv[++i], arg);
    else if (arg === '--max-searches') opts.maxSearches = num(argv[++i], arg);
    else if (arg === '--max-fetches') opts.maxFetches = num(argv[++i], arg);
    else if (arg === '--date') opts.date = argv[++i];
    else if (arg === '--out-dir') opts.outDir = path.resolve(argv[++i]);
    else if (arg === '--skip-url-check') opts.urlCheck = false;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }

  if (opts.date && !/^\d{4}-\d{2}-\d{2}$/.test(opts.date)) {
    throw new Error('--date must be YYYY-MM-DD');
  }
  return opts;
}

/* ------------------------------------------------------------------ *
 * What we already have
 * ------------------------------------------------------------------ */

function normTitle(t) {
  return String(t || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function normUrl(u) {
  if (!u) return '';
  try {
    const url = new URL(String(u).trim());
    const host = url.hostname.replace(/^www\./, '').toLowerCase();
    let p = url.pathname.replace(/\/+$/, '');
    // arXiv versions and abs/pdf forms all point at the same paper.
    if (host === 'arxiv.org') p = p.replace(/^\/(pdf|html)\//, '/abs/').replace(/v\d+(\.pdf)?$/, '').replace(/\.pdf$/, '');
    // bioRxiv/medRxiv: drop version suffixes and .full / .abstract
    if (/(bio|med)rxiv\.org$/.test(host)) p = p.replace(/(v\d+)?(\.full(\.pdf)?|\.abstract)?$/, '');
    return `${host}${p}`.toLowerCase();
  } catch {
    return String(u).trim().toLowerCase();
  }
}

function normDoi(d) {
  const m = String(d || '').match(/10\.\d{4,9}\/[^\s"<>]+/i);
  return m ? m[0].replace(/[.,;)]+$/, '').toLowerCase() : '';
}

function loadKnown(outDir) {
  const library = JSON.parse(fs.readFileSync(LIBRARY_FILE, 'utf8'));
  const research = library.research || [];

  const known = { urls: new Set(), dois: new Set(), titles: new Set() };
  const add = (item, source) => {
    if (item.url) known.urls.add(normUrl(item.url));
    const doi = normDoi(item.doi) || normDoi(item.url);
    if (doi) known.dois.add(doi);
    if (item.title) known.titles.add(normTitle(item.title));
    return { title: item.title, source };
  };

  const libraryTitles = research.filter((r) => r.title).map((r) => add(r, 'library').title);

  // Earlier weeks' suggestions — whether or not you added them. Without this,
  // anything you chose to skip would be re-suggested every week.
  const pastTitles = [];
  if (fs.existsSync(outDir)) {
    for (const f of fs.readdirSync(outDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort()) {
      try {
        const past = JSON.parse(fs.readFileSync(path.join(outDir, f), 'utf8'));
        for (const c of past.candidates || []) pastTitles.push(add(c, f).title);
      } catch (err) {
        console.warn(`  (ignoring unreadable ${f}: ${err.message})`);
      }
    }
  }

  const institutions = countTop(research.flatMap((r) => r.institutions || []), 25);
  const publications = countTop(research.map((r) => r.publication).filter(Boolean), 25);

  return { known, libraryTitles, pastTitles, institutions, publications, total: research.length };
}

function countTop(values, n) {
  const c = new Map();
  values.forEach((v) => c.set(v, (c.get(v) || 0) + 1));
  return [...c.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([v]) => v);
}

function isKnown(c, known) {
  const doi = normDoi(c.doi) || normDoi(c.url);
  if (doi && known.dois.has(doi)) return 'DOI already in library or a past report';
  if (c.url && known.urls.has(normUrl(c.url))) return 'URL already in library or a past report';
  if (c.title && known.titles.has(normTitle(c.title))) return 'title already in library or a past report';
  return null;
}

/* ------------------------------------------------------------------ *
 * Prompts
 * ------------------------------------------------------------------ */

function loadTopics() {
  const vocab = JSON.parse(fs.readFileSync(VOCAB_FILE, 'utf8'));
  const topics = [];
  for (const facet of vocab.facets || []) for (const t of facet.tags) topics.push(t);
  return topics;
}

function buildResearchSystem(ctx) {
  return [
    'You are the research scout for the AIxBio Research Hub (aixbiohub.com), a curated',
    'library of research, reports, and commentary on the intersection of artificial',
    'intelligence and biosecurity. Readers are biosecurity researchers, AI safety',
    'staff at frontier labs, and policymakers.',
    '',
    'Your job each week is to find NEW items worth adding to the library. A human',
    'editor reviews everything you return, so precision matters more than volume:',
    'eight strong finds beat thirty marginal ones.',
    '',
    '# What belongs in the library',
    '',
    'Items whose main subject is where AI and biology/biosecurity meet. For example:',
    '- Evaluations and benchmarks of AI models\' biological capabilities; uplift studies.',
    '- Biosecurity risk and threat assessments that centre on AI or AI-enabled tools.',
    '- Safeguards and mitigations for bio misuse of AI: refusal training, unlearning,',
    '  data filtering, access controls, red-teaming, safeguards on open-weight models.',
    '- Governance of biological AI models (protein design tools, genome language models,',
    '  bio foundation models) and of AI-enabled lab automation, cloud labs, AI agents.',
    '- Nucleic acid synthesis screening where AI is part of the problem or solution.',
    '- Policy analysis, government frameworks, legislation, international governance',
    '  (BWC, summits, AISI work) on AI-enabled biological risk.',
    '- Frontier lab system cards / safety frameworks ONLY for their biology sections, and',
    '  only when they are substantive (e.g. a new bio eval or threshold), not routine.',
    '- Serious commentary and explainers from credible outlets (Bulletin of the Atomic',
    '  Scientists, TIME, Science, Nature news, think-tank blogs).',
    '',
    'Does NOT belong: general AI-for-drug-discovery or AI-in-healthcare work with no',
    'biosecurity angle; general AI safety with no biology angle; general biosecurity with',
    'no AI angle; press releases that just repost a paper already found; product',
    'launches; event announcements; job postings; paywalled abstracts with no substance.',
    '',
    'The library\'s topic vocabulary, for calibration:',
    ctx.topics.map((t) => `- ${t.name}`).join('\n'),
    '',
    '# Where to look',
    '',
    'Cover several kinds of source, not just preprint servers:',
    '- arXiv (cs.AI, cs.CL, cs.CY, q-bio), bioRxiv, SSRN.',
    '- Journals: Nature, Science, Nature Biotechnology, Applied Biosafety, Health',
    '  Security, Frontiers in Bioengineering and Biotechnology.',
    '- Think tanks and institutes, e.g.: ' + ctx.institutions.join(', ') + ',',
    '  Johns Hopkins Center for Health Security, SecureBio, IBBIS, Epoch AI, IFP, FAS,',
    '  Frontier Model Forum, CSIS, Brookings.',
    '- Frontier AI labs\' safety and research blogs (Anthropic, OpenAI, Google DeepMind,',
    '  Meta) and government bodies (UK AISI, US CAISI, OSTP, EU AI Office).',
    '- Commentary outlets: ' + ctx.publications.slice(0, 15).join(', ') + '.',
    '',
    '# Method',
    '',
    '1. Run varied searches; vary the vocabulary ("biosecurity", "biological weapons",',
    '   "dual-use", "pathogen", "biorisk", "CBRN", "protein design", "synthesis screening").',
    '2. Check the publication date of every candidate. Only include items first published',
    '   within the window you are given. An item updated in the window but first published',
    '   earlier does not count, unless it is a substantially new version.',
    '3. Before including an item, check it against the "already have" lists in the',
    '   request. Skip it if it is there, even under a slightly different title or as a',
    '   different version (preprint vs journal version of the same paper count as the same).',
    '4. Fetch the page when you need to confirm the date, authors, or that it really is',
    '   about AI and biosecurity. Never invent a URL; only report URLs you saw in search',
    '   results or fetched.',
    '',
    '# Final answer',
    '',
    'When done, write a plain list. For each item give: title; canonical URL (prefer the',
    'publisher or DOI landing page over a PDF or a news story about it); DOI if any;',
    'authors; publishing institution or outlet; publication date (YYYY-MM-DD); item type;',
    'a 2–3 sentence factual summary; one sentence on why it fits the library; and whether',
    'its relevance is high or medium (leave out anything lower). Then a short paragraph',
    'on what you searched and any notable item you excluded and why.',
  ].join('\n');
}

function buildResearchRequest(ctx) {
  return [
    `Today is ${ctx.today}. Find items first published between ${ctx.since} and ${ctx.today} inclusive.`,
    '',
    `## Already in the library (${ctx.libraryTitles.length} items) — do not suggest these`,
    ctx.libraryTitles.map((t) => `- ${t}`).join('\n'),
    '',
    `## Already suggested in earlier weeks (${ctx.pastTitles.length} items) — do not suggest these either`,
    ctx.pastTitles.length ? ctx.pastTitles.map((t) => `- ${t}`).join('\n') : '(none yet)',
  ].join('\n');
}

function buildExtractSchema(topicNames) {
  return {
    type: 'object',
    properties: {
      candidates: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            url: { type: 'string' },
            doi: { type: 'string', description: 'Bare DOI like 10.1234/abc, or empty string.' },
            authors: { type: 'string', description: 'Semicolon-separated, or empty string.' },
            source: { type: 'string', description: 'Publishing institution, journal, or outlet.' },
            publicationDate: { type: 'string', description: 'YYYY-MM-DD, or YYYY-MM if the day is unknown.' },
            type: { type: 'string', enum: ITEM_TYPES },
            summary: { type: 'string' },
            whyRelevant: { type: 'string' },
            relevance: { type: 'string', enum: ['high', 'medium'] },
            suggestedTags: {
              type: 'array',
              description: 'Up to four topic tags from the library vocabulary.',
              items: { type: 'string', enum: topicNames },
            },
          },
          required: [
            'title', 'url', 'doi', 'authors', 'source', 'publicationDate',
            'type', 'summary', 'whyRelevant', 'relevance', 'suggestedTags',
          ],
          additionalProperties: false,
        },
      },
      searchNotes: {
        type: 'string',
        description: 'What was searched and notable exclusions, from the research notes.',
      },
    },
    required: ['candidates', 'searchNotes'],
    additionalProperties: false,
  };
}

/* ------------------------------------------------------------------ *
 * Model calls
 * ------------------------------------------------------------------ */

function newUsage() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, searches: 0, fetches: 0 };
}

function addUsage(acc, u) {
  acc.input += u.input_tokens || 0;
  acc.output += u.output_tokens || 0;
  acc.cacheRead += u.cache_read_input_tokens || 0;
  acc.cacheWrite += u.cache_creation_input_tokens || 0;
  const stu = u.server_tool_use || {};
  acc.searches += stu.web_search_requests || 0;
  acc.fetches += stu.web_fetch_requests || 0;
}

function checkRefusal(message, step) {
  if (message.stop_reason === 'refusal') {
    const d = message.stop_details || {};
    throw new Error(
      `${step} was declined by a safety classifier (category: ${d.category || 'unknown'}) ` +
        'and no fallback model accepted it. Re-run; if it persists, narrow the prompt or try ' +
        'another model via FIND_MODEL.'
    );
  }
}

/**
 * The research loop. Server tools run on Anthropic's side, so the only reason
 * to loop is pause_turn: the server's own tool loop hit its iteration cap and
 * wants us to send the conversation back so it can keep going.
 */
async function research(client, ctx, opts, usage) {
  const system = buildResearchSystem(ctx);
  const messages = [{ role: 'user', content: buildResearchRequest(ctx) }];
  const tools = [
    { type: 'web_search_20260209', name: 'web_search', max_uses: opts.maxSearches },
    { type: 'web_fetch_20260209', name: 'web_fetch', max_uses: opts.maxFetches },
  ];

  for (let turn = 0; ; turn++) {
    const stream = client.beta.messages.stream({
      model: MODEL,
      max_tokens: 64000,
      // On a safety-classifier decline, retry on Anthropic's recommended fallback
      // model where one exists for that category. Note that on Sonnet 5.5 the
      // default routing does not retry "bio" declines; those fail the run with a
      // clear message (see checkRefusal) and a re-run usually succeeds.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      thinking: { type: 'adaptive' },
      output_config: { effort: EFFORT },
      // Auto-caching: each continuation re-sends the whole conversation, and the
      // long "already have" list makes the prefix worth caching.
      cache_control: { type: 'ephemeral' },
      system,
      tools,
      messages,
    });

    stream.on('contentBlock', (block) => {
      if (block.type === 'server_tool_use' && block.name === 'web_search') {
        console.log(`  search: ${block.input && block.input.query}`);
      } else if (block.type === 'server_tool_use' && block.name === 'web_fetch') {
        console.log(`  fetch:  ${block.input && block.input.url}`);
      }
    });

    const message = await stream.finalMessage();
    addUsage(usage, message.usage || {});
    checkRefusal(message, 'The research step');

    if (message.stop_reason === 'pause_turn' && turn < MAX_CONTINUATIONS) {
      messages.push({ role: 'assistant', content: message.content });
      continue;
    }

    const notes = message.content
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('');

    if (message.stop_reason === 'pause_turn') {
      console.warn(`  research still paused after ${MAX_CONTINUATIONS} continuations — using what was found`);
    }
    if (message.stop_reason === 'max_tokens') {
      console.warn('  research hit max_tokens — the list may be cut short');
    }
    if (!notes.trim()) throw new Error(`research step produced no text (stop_reason: ${message.stop_reason})`);
    return notes;
  }
}

async function extract(client, notes, ctx, usage) {
  const message = await client.beta.messages
    .stream({
      model: MODEL,
      max_tokens: 32000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: {
        effort: 'low',
        format: { type: 'json_schema', schema: buildExtractSchema(ctx.topics.map((t) => t.name)) },
      },
      system:
        'Convert research notes into the given JSON schema. Copy facts exactly as stated in ' +
        'the notes; do not add items, invent URLs, or fill gaps from memory. Use an empty ' +
        'string for anything the notes do not state. Pick suggestedTags from the enum only ' +
        'where the summary clearly supports them.',
      messages: [{ role: 'user', content: `Research notes:\n\n${notes}` }],
    })
    .finalMessage();

  addUsage(usage, message.usage || {});
  checkRefusal(message, 'The extraction step');
  if (message.stop_reason === 'max_tokens') throw new Error('extraction truncated at max_tokens');

  const text = message.content.find((b) => b.type === 'text');
  if (!text) throw new Error('extraction returned no text block');
  return JSON.parse(text.text);
}

/* ------------------------------------------------------------------ *
 * Link check
 * ------------------------------------------------------------------ */

async function checkUrl(url) {
  try {
    const res = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: AbortSignal.timeout(20000),
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; research-link-check/1.0)' },
    });
    // Don't download the body; the status is all we want.
    res.body && res.body.cancel().catch(() => {});
    if (res.ok) return { status: 'ok', finalUrl: res.url };
    // Publishers (Wiley, ScienceDirect, Cloudflare-fronted sites) routinely 403
    // bots. That says nothing about whether the page exists, so don't drop it.
    if ([401, 403, 405, 429].includes(res.status)) return { status: `blocked (${res.status})` };
    return { status: `broken (${res.status})` };
  } catch (err) {
    return { status: `unreachable (${err.name === 'TimeoutError' ? 'timeout' : err.cause?.code || err.message})` };
  }
}

/* ------------------------------------------------------------------ *
 * Output
 * ------------------------------------------------------------------ */

function renderMarkdown(report) {
  const lines = [];
  const { candidates, window: w } = report;
  lines.push(`# New AIxBio research: ${w.since} to ${w.until}`);
  lines.push('');
  lines.push(
    `${candidates.length} candidate${candidates.length === 1 ? '' : 's'} not yet in the library ` +
      `(${report.libraryCount} items checked). Nothing has been added anywhere: add the ones you ` +
      'want to Zotero and the usual sync will carry them to the site.'
  );
  lines.push('');

  const groups = [
    ['high', 'High relevance'],
    ['medium', 'Medium relevance'],
  ];
  for (const [level, heading] of groups) {
    const items = candidates.filter((c) => c.relevance === level);
    if (!items.length) continue;
    lines.push(`## ${heading}`);
    lines.push('');
    for (const c of items) {
      lines.push(`- [ ] **[${c.title.replace(/[[\]]/g, '')}](${c.url})**`);
      const meta = [c.type, c.source, c.publicationDate].filter(Boolean).join(' · ');
      lines.push(`  ${meta}${c.authors ? `  \n  ${c.authors}` : ''}`);
      if (c.doi) lines.push(`  DOI: \`${c.doi}\``);
      lines.push(`  ${c.summary}`);
      lines.push(`  *Why:* ${c.whyRelevant}`);
      if (c.suggestedTags.length) lines.push(`  *Tags:* ${c.suggestedTags.join(', ')}`);
      if (c.linkCheck && c.linkCheck !== 'ok') lines.push(`  ⚠️ Link check: ${c.linkCheck}, so open it before trusting this entry.`);
      if (c.dateWarning) lines.push(`  ⚠️ ${c.dateWarning}`);
      lines.push('');
    }
  }

  if (!candidates.length) {
    lines.push('_Nothing new this week that cleared the bar._');
    lines.push('');
  }

  if (report.dropped.length) {
    lines.push('<details><summary>Dropped automatically (' + report.dropped.length + ')</summary>');
    lines.push('');
    for (const d of report.dropped) lines.push(`- ${d.title}: ${d.reason}`);
    lines.push('');
    lines.push('</details>');
    lines.push('');
  }

  lines.push('<details><summary>Search notes</summary>');
  lines.push('');
  lines.push(report.searchNotes || '(none)');
  lines.push('');
  lines.push('</details>');
  lines.push('');
  const u = report.usage;
  lines.push(
    `<sub>${report.model} · ${u.searches} searches, ${u.fetches} fetches · ` +
      `~$${u.estimatedCostUSD.toFixed(2)} · generated ${report.generatedAt}</sub>`
  );
  return lines.join('\n') + '\n';
}

/* ------------------------------------------------------------------ *
 * Main
 * ------------------------------------------------------------------ */

function isoDate(d) {
  return d.toISOString().slice(0, 10);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0]);
    return;
  }
  if (!process.env.ANTHROPIC_API_KEY) {
    console.error(
      'Missing ANTHROPIC_API_KEY.\n' +
        '  Get a key at https://console.anthropic.com/settings/keys\n' +
        '  Then: $env:ANTHROPIC_API_KEY = "sk-ant-..."   (PowerShell)'
    );
    process.exit(1);
  }

  const today = opts.date ? new Date(`${opts.date}T12:00:00Z`) : new Date();
  const since = new Date(today.getTime() - opts.days * 86400000);
  const { known, libraryTitles, pastTitles, institutions, publications, total } = loadKnown(opts.outDir);

  const ctx = {
    today: isoDate(today),
    since: isoDate(since),
    libraryTitles,
    pastTitles,
    institutions,
    publications,
    topics: loadTopics(),
  };

  console.log(`Model:    ${MODEL} (effort ${EFFORT})`);
  console.log(`Window:   ${ctx.since} → ${ctx.today}`);
  console.log(`Known:    ${total} library items, ${pastTitles.length} past suggestions`);
  console.log(`Budget:   ${opts.maxSearches} searches, ${opts.maxFetches} fetches\n`);

  const client = new Anthropic({ maxRetries: 4, timeout: 20 * 60 * 1000 });
  const usage = newUsage();

  console.log('Researching…');
  const notes = await research(client, ctx, opts, usage);

  console.log('\nExtracting…');
  const extracted = await extract(client, notes, ctx, usage);

  // De-duplicate: against what we know, and within this batch.
  const dropped = [];
  const candidates = [];
  const batch = { urls: new Set(), dois: new Set(), titles: new Set() };
  for (const c of extracted.candidates || []) {
    if (!c.title || !/^https?:\/\//i.test(c.url)) {
      dropped.push({ title: c.title || '(untitled)', reason: 'no usable URL' });
      continue;
    }
    const why = isKnown(c, known) || (isKnown(c, batch) && 'duplicate within this week');
    if (why) {
      dropped.push({ title: c.title, reason: why });
      continue;
    }
    batch.urls.add(normUrl(c.url));
    if (normDoi(c.doi)) batch.dois.add(normDoi(c.doi));
    batch.titles.add(normTitle(c.title));

    c.doi = normDoi(c.doi);
    c.suggestedTags = [...new Set(c.suggestedTags)].slice(0, 4);
    // A date before the window means the model misread it or the item is
    // old news resurfacing; flag rather than drop so a human makes the call.
    const pub = String(c.publicationDate || '').slice(0, 10);
    if (pub && pub < ctx.since.slice(0, pub.length)) {
      c.dateWarning = `Publication date ${c.publicationDate} is before the ${ctx.since} window start.`;
    }
    candidates.push(c);
  }

  if (opts.urlCheck && candidates.length) {
    console.log(`\nChecking ${candidates.length} links…`);
    await Promise.all(
      candidates.map(async (c) => {
        const r = await checkUrl(c.url);
        c.linkCheck = r.status;
        console.log(`  ${r.status.padEnd(16)} ${c.url}`);
      })
    );
    // A 404, or a domain that doesn't resolve, is the signature of an invented link.
    for (let i = candidates.length - 1; i >= 0; i--) {
      if (/^broken \(40[4]|^broken \(410|ENOTFOUND/.test(candidates[i].linkCheck)) {
        dropped.push({ title: candidates[i].title, reason: `link ${candidates[i].linkCheck}: ${candidates[i].url}` });
        candidates.splice(i, 1);
      }
    }
  }

  candidates.sort(
    (a, b) =>
      (a.relevance === b.relevance ? 0 : a.relevance === 'high' ? -1 : 1) ||
      String(b.publicationDate).localeCompare(String(a.publicationDate))
  );

  const cost =
    (usage.input / 1e6) * PRICE_IN_PER_MTOK +
    (usage.output / 1e6) * PRICE_OUT_PER_MTOK +
    (usage.cacheRead / 1e6) * PRICE_CACHE_READ_PER_MTOK +
    (usage.cacheWrite / 1e6) * PRICE_CACHE_WRITE_PER_MTOK +
    usage.searches * PRICE_PER_SEARCH;

  const report = {
    generatedAt: new Date().toISOString(),
    model: MODEL,
    window: { since: ctx.since, until: ctx.today },
    libraryCount: total,
    usage: { ...usage, estimatedCostUSD: Number(cost.toFixed(4)) },
    candidates,
    dropped,
    searchNotes: extracted.searchNotes,
  };

  fs.mkdirSync(opts.outDir, { recursive: true });
  const base = path.join(opts.outDir, ctx.today);
  fs.writeFileSync(`${base}.json`, JSON.stringify(report, null, 2) + '\n', 'utf8');
  fs.writeFileSync(`${base}.md`, renderMarkdown(report), 'utf8');

  console.log(`\nWrote ${path.relative(ROOT, base)}.json and .md`);
  console.log(`  candidates: ${candidates.length} (${candidates.filter((c) => c.relevance === 'high').length} high)`);
  console.log(`  dropped:    ${dropped.length}`);
  console.log(`  usage:      ${usage.searches} searches, ${usage.fetches} fetches, ` +
    `${usage.input + usage.cacheRead + usage.cacheWrite} in / ${usage.output} out tokens (~$${cost.toFixed(2)})`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(`\nFailed: ${err.message}`);
    process.exit(1);
  });
}

module.exports = { normUrl, normDoi, normTitle, isKnown, loadKnown, checkUrl, renderMarkdown, buildResearchSystem, buildResearchRequest, buildExtractSchema, loadTopics };
