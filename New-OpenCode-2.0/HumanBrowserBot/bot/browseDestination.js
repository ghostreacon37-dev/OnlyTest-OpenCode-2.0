// browseDestination.js - Post-shortener natural browsing module
// Called after the shortener flow's final "Open Link" button has been clicked.
// The bot STOPS hunting for tinyurl links at this point. It simply browses the
// destination website naturally for a random 2-7 minutes:
//   - scrolls in human-like bursts
//   - clicks post/article links and KEEPS GOING DEEPER: after reading a page
//     it clicks another link on the current page and drills down deeper.
//   - if a page has NO usable links, it goes back one page and looks for a
//     fresh unvisited link there, then clicks it and scrolls/reads that page.
//   - it goes back immediately for ads (new tab or suspicious same-tab nav);
//     depth/click caps only stop clicking and keep scrolling the current page.
// Then the module returns and the flow terminates.

const { humanClick, humanScroll, humanMicroActions } = require('./humanActions');
const { sleep, rand } = require('./utils');

// Known ad / popup domain patterns (heuristic)
const AD_PATTERNS = [
  'doubleclick', 'googlesyndication', 'adservice', 'popads', 'adnxs',
  'adsystem', 'tracking', 'redirect', 'clk', 'pop', 'offer', 'promo',
  'deal', 'click', 'out', 'jump', 'ad.', 'ads.', 'banner', 'sponsor',
];

// Max same-tab clicks deep from the destination start before going back a bit
const MAX_DEPTH = 10;
// Max total link clicks during the whole browse session
const MAX_POST_CLICKS = 12;
// Max consecutive no-link fallbacks (go back one page) before staying put
const MAX_NO_LINK_BACKS = 6;

// -----------------------------------------------------------------
// Heuristic: does this URL look like an ad / popup?
// Returns true if the hostname changed completely AND matches an ad
// pattern, or if the URL scheme suggests a popup redirect.
// -----------------------------------------------------------------
function isLikelyAdUrl(newUrl, oldUrl) {
  try {
    const n = new URL(newUrl);
    const o = new URL(oldUrl);
    if (n.hostname === o.hostname) return false;
    const host = n.hostname.toLowerCase();
    return AD_PATTERNS.some((p) => host.includes(p));
  } catch (_) {
    return false;
  }
}

// -----------------------------------------------------------------
// Click a link and capture the new tab it opens (if any).
// Resolves null if the click navigated the same tab instead.
// -----------------------------------------------------------------
async function clickAndCaptureNewPage(browser, page, handle, debug) {
  return await Promise.all([
    new Promise((resolve) => {
      let settled = false;
      async function onTarget(target) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        browser.off('targetcreated', onTarget);
        try {
          resolve(await target.page());
        } catch (e) {
          resolve(null);
        }
      }
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        browser.off('targetcreated', onTarget);
        resolve(null);
      }, 10000);
      browser.on('targetcreated', onTarget);
    }),
    humanClick(page, handle, { debug }),
  ]);
}

// -----------------------------------------------------------------
// Go back exactly one page in the same-tab history. Never throws.
// -----------------------------------------------------------------
async function goBackOnePage(page) {
  console.log('  [BROWSE] Going back one page (fallback)...');
  await page.goBack({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  await sleep(rand(1500, 3500));
}

// -----------------------------------------------------------------
// Pick a random visible post/article-like link on the page.
// Prefers anchors with meaningful text that stay on the SAME host
// (so the bot drills deeper into the destination site). Links whose
// URL has already been visited are avoided when alternatives exist,
// which prevents A->B->A loops.
//   excludeUrls: Set of hrefs already visited this session
// -----------------------------------------------------------------
async function findRandomPostLink(page, { excludeUrls } = {}) {
  try {
    const candidates = await page.evaluate(() => {
      const links = Array.from(document.querySelectorAll('a'));
      const results = [];
      for (const a of links) {
        const href = a.href || '';
        if (!href || href.startsWith('javascript:') || href === '#') continue;
        if (href.startsWith('mailto:') || href.startsWith('tel:')) continue;
        let host;
        try { host = new URL(href).hostname; } catch (_) { continue; }
        const text = (a.textContent || '').trim();
        const rect = a.getBoundingClientRect();
        if (rect.width < 20 || rect.height < 10) continue;
        let score = 0;
        if (text.length > 15) score += 2;
        else if (text.length > 0) score += 1;
        if (host === window.location.hostname) score += 3; // stay on-site, go deeper
        results.push({ href, score });
      }
      return results;
    }).catch(() => []);

    if (!candidates.length) return null;

    let pool = candidates;
    if (excludeUrls && excludeUrls.size) {
      const unvisited = candidates.filter((c) => !excludeUrls.has(c.href));
      if (unvisited.length) pool = unvisited;
    }

    // Prefer the higher-scored half (same-host links with text)
    pool = pool.slice().sort((a, b) => b.score - a.score);
    const top = pool.slice(0, Math.max(1, Math.ceil(pool.length / 2)));
    const pick = top[rand(0, top.length - 1)];

    const anchors = await page.$$('a');
    for (const a of anchors) {
      const href = await a.evaluate((el) => el.href || '').catch(() => '');
      if (href === pick.href) {
        const box = await a.boundingBox().catch(() => null);
        if (box && box.width > 5 && box.height > 5) return a;
      }
    }
  } catch (e) {}
  return null;
}

// -----------------------------------------------------------------
// MAIN ENTRY: browse the destination website for a random 2-7 minutes.
// Behaviour: scroll in bursts, then click a link and KEEP CLICKING
// DEEPER. Never returns to the destination listing after reading a
// page — going back happens only as a fallback.
//   page   : the puppeteer Page currently on the destination site
//   browser: the puppeteer Browser instance (needed to detect ad tabs)
//   cfg    : config object (uses cfg.debug)
// -----------------------------------------------------------------
async function browseDestination(page, browser, cfg) {
  const debug = (cfg && cfg.debug) || false;

  // Random total browse duration: 2 - 7 minutes
  const totalBrowseMs = rand(2 * 60 * 1000, 7 * 60 * 1000);
  const browseStart = Date.now();
  let postClicks = 0;
  let depth = 0; // same-tab navigation depth away from the destination listing
  let noLinkBacks = 0; // consecutive "no links on this page" fallbacks
  const visitedUrls = new Set([page.url()]);

  console.log('');
  console.log('  [BROWSE] ================================================');
  console.log('  [BROWSE] Destination reached: ' + page.url());
  console.log('  [BROWSE] Browsing naturally for ~' + Math.round(totalBrowseMs / 60000) + ' min (random 2-7 min window)');
  console.log('  [BROWSE] Mode: keep clicking deeper, never back to listing unless stuck.');
  console.log('  [BROWSE] ================================================');

  while (Date.now() - browseStart < totalBrowseMs) {
    // ---- Scroll in human-like bursts for a chunk of time ----
    const scrollChunk = rand(20000, 45000); // 20-45s per chunk
    console.log('  [BROWSE] Scrolling for ~' + Math.round(scrollChunk / 1000) + 's... (depth ' + depth + ')');
    const chunkStart = Date.now();
    while (Date.now() - chunkStart < scrollChunk) {
      await humanScroll(page, { maxBursts: rand(2, 4), maxViewports: 1 });
      await humanMicroActions(page, rand(2000, 5000), { debug });
      if (Date.now() - browseStart >= totalBrowseMs) break;
    }
    if (Date.now() - browseStart >= totalBrowseMs) break;

    // ---- Depth / click caps: NEVER go back, just stop clicking and keep
    //      scrolling on the current page ----
    if (depth >= MAX_DEPTH || postClicks >= MAX_POST_CLICKS) {
      console.log('  [BROWSE] Depth/click cap reached. Staying on this page, scrolling only...');
      continue;
    }

    // ---- Find a link to go deeper ----
    let postLink = await findRandomPostLink(page, { excludeUrls: visitedUrls });
    if (!postLink) {
      // No usable links on this page: go back one step and try to find a fresh
      // unvisited link on the previous page. If we cannot go back, or the previous
      // page also has no fresh links, keep scrolling where we are.
      if (noLinkBacks >= MAX_NO_LINK_BACKS) {
        console.log('  [BROWSE] No links here and back-limit reached. Continuing to scroll on this page...');
        continue;
      }
      noLinkBacks++;
      const stuckUrl = page.url();
      console.log('  [BROWSE] No links to follow on this page. Going back to find a fresh link...');
      await goBackOnePage(page);
      if (page.url() === stuckUrl) {
        console.log('  [BROWSE] Could not go back. Continuing to scroll on this page...');
        continue;
      }
      depth = Math.max(0, depth - 1);
      postLink = await findRandomPostLink(page, { excludeUrls: visitedUrls });
      if (!postLink) {
        console.log('  [BROWSE] Previous page has no fresh links either. Scrolling there...');
        continue;
      }
      console.log('  [BROWSE] Found a fresh link after going back: ' + page.url());
    }

    const preClickUrl = page.url();
    postClicks++;
    console.log('  [BROWSE] Clicking link #' + postClicks + ' to go deeper (same tab)... ');

    // Try same-tab click first; if a NEW TAB opens it is almost certainly an ad
    const [possibleAdPage] = await clickAndCaptureNewPage(browser, page, postLink, debug);

    if (possibleAdPage) {
      // Ad opened in a new tab — close it and stay on the current page
      console.log('  [BROWSE] Ad detected (new tab: ' + possibleAdPage.url() + '). Closing ad tab...');
      await possibleAdPage.close().catch(() => {});
      if (page.url() !== preClickUrl) {
        await page.goto(preClickUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      }
      await sleep(rand(1000, 2500));
      continue;
    }

    // Same-tab navigation — check whether we landed on an ad
    await sleep(rand(2000, 4000));
    const newUrl = page.url();

    if (newUrl === preClickUrl) {
      // Click did not navigate anywhere (blocked, anchor, JS) — just keep scrolling
      console.log('  [BROWSE] Click did not navigate. Continuing on current page...');
      continue;
    }

    if (isLikelyAdUrl(newUrl, preClickUrl)) {
      console.log('  [BROWSE] Ad detected (navigated to: ' + newUrl + '). Going back one page...');
      await goBackOnePage(page);
      continue;
    }

    // ---- Landed on a real page deeper into the site: read it, DON'T go back ----
    visitedUrls.add(newUrl);
    depth++;
    noLinkBacks = 0; // successful move; allow future no-link fallbacks again
    console.log('  [BROWSE] Now deeper at (depth ' + depth + '): ' + newUrl);
    // Read the page for a bit, like a human would
    await humanMicroActions(page, rand(8000, 20000), { debug });
    // NO goBack() here — the loop continues and clicks another link on THIS page,
    // drilling deeper instead of returning to the destination listing.
  }

  const browsedSecs = Math.round((Date.now() - browseStart) / 1000);
  console.log('  [BROWSE] Finished browsing after ' + browsedSecs + 's, ' + postClicks + ' link(s) clicked, final depth ' + depth + '.');
  console.log('  [BROWSE] ================================================');
}

module.exports = { browseDestination };
