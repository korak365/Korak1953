// Podcast Guest Lead Gen - Playwright + RSS parsing starter
// Purpose: discover "who's appearing where" (guest appearances) from RSS feeds and episode pages.
// Heuristic guest extraction included; refine with examples for higher precision.

import crypto from 'crypto';
import { Actor } from 'apify';
import { PlaywrightCrawler, Dataset, RequestList } from 'crawlee';
import Parser from 'rss-parser';
import fetch from 'node-fetch';
import he from 'he';

await Actor.init();

const input = (await Actor.getInput()) ?? {};
const {
  startUrls = ['https://podcasts.google.com/'],
  useRss = true,
  rssFeeds = [],
  maxRequestsPerCrawl = 200,
  scrollIterations = 6,
  authMethod = 'none',
  cookieString = '',
  dedupe = true
} = input;

// Proxy configuration (recommended at scale)
const proxyConfiguration = await Actor.createProxyConfiguration();

// Key-Value store for dedupe (store signatures of seen appearances)
const kvStore = await Actor.openKeyValueStore();
let seenSignatures = (await kvStore.getValue('seenAppearances')) || [];
const seenSet = new Set(seenSignatures);

// Utility: compute a stable signature for dedupe
function makeSignature(show, episodeTitle, guestNames) {
  const key = `${show}||${episodeTitle}||${(guestNames || []).join('|')}`.toLowerCase();
  return crypto.createHash('sha256').update(key).digest('hex');
}

// Heuristic guest name extraction from a string (title or description)
function extractGuestNamesFromText(text) {
  if (!text) return [];
  const s = he.decode(text).replace(/\s+/g, ' ').trim();
  const patterns = [
    /(?:with|featuring|feat\.|ft\.|guest:|guest -)\s*([A-Z][A-Za-z0-9\-\s\.'’]+)/ig,
    /(?:interview(?:ed)?\s*(?:with|by)\s*)([A-Z][A-Za-z\-\s\.'’]+)/ig,
    /(?:guest[s]?:)\s*([A-Z][A-Za-z\-\s\.,'’]+)/ig
  ];
  const matches = new Set();
  for (const p of patterns) {
    let m;
    while ((m = p.exec(s)) !== null) {
      const name = m[1].trim().replace(/^[\:\-–—\s]+|[\:\-–—\s]+$/g, '');
      // simple sanity: ignore very long captures
      if (name && name.length < 120) matches.add(name);
    }
  }
  // Also try "Name & Name" or "Name, Name" splits if title begins with names
  // Basic fallback: find " - Guest Name" patterns
  const fallback = s.match(/ - ([A-Z][A-Za-z\-\s\.'’]+)/);
  if (fallback) matches.add(fallback[1].trim());
  return Array.from(matches).map(n => n.replace(/\s{2,}/g, ' ').trim());
}

// Parse RSS feeds and yield episode-like objects
async function parseRssFeeds(feeds = [], log) {
  const parser = new Parser();
  const episodes = [];
  for (const feedUrl of feeds) {
    try {
      log.info('Fetching RSS', { feedUrl });
      const feed = await parser.parseURL(feedUrl);
      const showTitle = feed.title || new URL(feedUrl).hostname;
      for (const item of feed.items || []) {
        const episodeTitle = item.title || null;
        const episodeLink = item.link || item.enclosure?.url || item.guid || null;
        const pubDate = item.pubDate || item.isoDate || null;
        const desc = item.contentSnippet || item.content || item.summary || '';
        const guestNames = extractGuestNamesFromText(`${episodeTitle || ''} ${desc || ''}`);
        episodes.push({
          source: 'rss',
          show: showTitle,
          episodeTitle,
          episodeUrl: episodeLink,
          publishedAt: pubDate,
          showNotes: desc,
          guestNames
        });
      }
    } catch (e) {
      log.warning('Failed to parse RSS feed', { feedUrl, error: e.message });
    }
  }
  return episodes;
}

// Download page and attempt structured extraction of episodes/guest info
async function extractFromEpisodePage(page, url, log) {
  // Wait and scroll to load content
  for (let i = 0; i < 3; i++) {
    await page.evaluate(() => window.scrollBy(0, window.innerHeight));
    await page.waitForTimeout(600);
  }

  // Heuristics to extract episode title, show name, show notes and guest mentions
  const episodeTitle =
    (await page.$eval('meta[property="og:title"]', el => el.getAttribute('content')).catch(() => null)) ||
    (await page.title().catch(() => null)) || null;

  const show =
    (await page.$eval('.podcast-title, .show-title, [data-show-title]', el => el.textContent && el.textContent.trim()).catch(() => null)) ||
    null;

  // Show notes / description
  const showNotes =
    (await page.$eval('meta[name="description"]', el => el.getAttribute('content')).catch(() => null)) ||
    (await page.$eval('.episode-description, .description, [data-episode-description]', el => el.textContent && el.textContent.trim()).catch(() => null)) ||
    null;

  // Try to locate guest links or guest name elements
  const guestCandidates = await page.$$eval('a, p, li, span, h3, h4', els => {
    return els.map(el => (el.textContent || '').trim()).filter(Boolean).slice(0, 200);
  }).catch(() => []);

  // Heuristic guest extraction from the concatenated candidate text
  const concatenated = (guestCandidates || []).slice(0, 60).join(' | ');
  const guestNames = extractGuestNamesFromText(`${episodeTitle || ''} ${showNotes || ''} ${concatenated}`);

  return {
    show,
    episodeTitle,
    episodeUrl: url,
    showNotes,
    guestNames
  };
}

// Create RequestList including startUrls and optionally episode links discovered in RSS
const seedUrls = Array.isArray(startUrls) ? startUrls.map(o => (typeof o === 'string' ? o : (o.url || o))) : [];
const requestList = await RequestList.open('start-urls', seedUrls);

// Parse RSS (if requested) and push discovered episode URLs to requestList
if (useRss && Array.isArray(rssFeeds) && rssFeeds.length) {
  const rssItems = await parseRssFeeds(rssFeeds.map(f => (typeof f === 'string' ? f : (f.url || f))), console);
  // Push dataset items directly for RSS-discovered episodes, and enqueue episodeUrl for deeper scraping
  for (const ep of rssItems) {
    // push the raw rss-discovered item (will still be deduped below if item has guestNames)
    if (ep.guestNames && ep.guestNames.length) {
      const sig = makeSignature(ep.show || '', ep.episodeTitle || '', ep.guestNames);
      if (!dedupe || !seenSet.has(sig)) {
        await Dataset.pushData({
          source: 'rss',
          show: ep.show,
          episodeTitle: ep.episodeTitle,
          episodeUrl: ep.episodeUrl,
          publishedAt: ep.publishedAt,
          showNotes: ep.showNotes,
          guestNames: ep.guestNames,
          crawledAt: new Date().toISOString()
        });
        if (dedupe) {
          seenSet.add(sig);
        }
      }
    }
    if (ep.episodeUrl) {
      // add to request list to fetch the episode page for richer extraction
      await requestList.addRequest({ url: ep.episodeUrl, userData: { seedFrom: 'rss' } }).catch(() => null);
    }
  }
}

// Crawler
const crawler = new PlaywrightCrawler({
  requestList,
  proxyConfiguration,
  maxRequestsPerCrawl,
  launchContext: {
    launchOptions: { headless: true }
  },
  async preNavigationHooks({ page, request, log }) {
    // cookie-based auth placeholder
    if (authMethod === 'cookie' && cookieString) {
      try {
        const cookies = cookieString.split(';').map(c => {
          const [name, ...v] = c.trim().split('=');
          return { name, value: v.join('='), domain: new URL(request.url).hostname, path: '/' };
        });
        await page.context().addCookies(cookies);
        log.info('Applied cookies (heuristic) before navigation', { url: request.url });
      } catch (e) {
        log.warning('Failed to apply cookies', { error: e.message });
      }
    }
    // credentials-based login is intentionally a placeholder (requires site-specific flow)
    if (authMethod === 'credentials') {
      log.warning('Credentials flow requested but not implemented; prefer cookie-based session for Patreon/others.');
    }
  },
  async requestHandler({ page, request, log }) {
    const url = request.url;
    log.info('Visiting', { url });

    // Scroll a bit to load dynamic content
    for (let i = 0; i < scrollIterations; i++) {
      await page.evaluate(() => window.scrollBy(0, window.innerHeight));
      await page.waitForTimeout(600 + Math.random() * 600);
    }

    // Heuristic: if URL looks like an episode page (contains /episode/ or /episodes/ or query param), try detailed extraction
    const isEpisodeLike = /episode|episodes|\/ep\/|\/posts?\/|\/show\//i.test(url) || request.userData?.seedFrom === 'rss';

    if (isEpisodeLike) {
      const data = await extractFromEpisodePage(page, url, log);
      const signature = makeSignature(data.show || '', data.episodeTitle || '', data.guestNames);
      if (dedupe && seenSet.has(signature)) {
        log.debug('Episode+guest signature already seen, skipping push', { signature });
      } else {
        await Dataset.pushData({
          source: request.userData?.seedFrom || 'page',
          show: data.show,
          episodeTitle: data.episodeTitle,
          episodeUrl: data.episodeUrl,
          publishedAt: null,
          showNotes: data.showNotes,
          guestNames: data.guestNames,
          crawledAt: new Date().toISOString()
        });
        if (dedupe) {
          seenSet.add(signature);
        }
        // Persist dedupe state incrementally
        try {
          await kvStore.setValue('seenAppearances', Array.from(seenSet));
        } catch (e) {
          log.warning('Failed to persist dedupe state', { error: e.message });
        }
      }
    } else {
      // Not an episode-like page: try to discover episode links and enqueue them
      const links = await page.$$eval('a[href]', els => els.map(a => a.href).filter(Boolean));
      const episodeLinks = links.filter(h => /episode|episodes|episode-\d+|\/ep\/|\/show\//i.test(h)).slice(0, 40);
      for (const l of episodeLinks) {
        await crawler.requestQueue?.addRequest?.({ url: l }).catch(() => null);
      }
      // Also attempt to extract listing blocks that include episode tiles and parse small metadata inline
      const tiles = await page.$$eval('.episode, .podcast-episode, [data-episode]', nodes => nodes.map(n => {
        const title = (n.querySelector('h3, h4, .title') || {}).textContent;
        const link = (n.querySelector('a[href]') || {}).href;
        const snippet = (n.querySelector('.description, p') || {}).textContent;
        return { title: title ? title.trim() : null, link: link || null, snippet: snippet ? snippet.trim() : null };
      })).catch(() => []);
      for (const t of tiles || []) {
        if (t.link) await crawler.requestQueue?.addRequest?.({ url: t.link }).catch(() => null);
        // Attempt light guest extraction from tile title/snippet and push if found
        const guests = extractGuestNamesFromText(`${t.title || ''} ${t.snippet || ''}`);
        if (guests && guests.length) {
          const sig = makeSignature('', t.title || '', guests);
          if (!dedupe || !seenSet.has(sig)) {
            await Dataset.pushData({
              source: 'listing-tile',
              show: null,
              episodeTitle: t.title,
              episodeUrl: t.link,
              showNotes: t.snippet,
              guestNames: guests,
              crawledAt: new Date().toISOString()
            });
            if (dedupe) seenSet.add(sig);
          }
        }
      }
    }
  },
  failedRequestHandler: async ({ request, log }) => {
    log.error('Request failed', { url: request.url });
  }
});

// Run crawler
await crawler.run();

// Persist dedupe state on exit
if (seenSet.size) {
  await kvStore.setValue('seenAppearances', Array.from(seenSet)).catch(() => null);
}

await Actor.exit();