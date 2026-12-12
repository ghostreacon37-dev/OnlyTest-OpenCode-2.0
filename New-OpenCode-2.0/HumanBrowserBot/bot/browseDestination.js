// browseDestination.js - Post-shortener natural browsing module
// Called after the shortener flow's final "Open Link" button has been clicked.
// The bot STOPS hunting for tinyurl links at this point. It simply browses the
// destination website naturally for a random 2-7 minutes:
//   - scrolls in human-like bursts
//   - occasionally opens another post/page on the same site
//   - if an ad opens (new tab or suspicious same-tab navigation), it closes /
//     goes back to the destination site and keeps scrolling
// Then the module returns and the flow terminates.

const { humanClick, humanScroll, humanMicroActions } = require('./humanActions');
const { sleep, rand } = require('./utils');

// Known ad / popup domain patterns (heuristic)
const AD_PATTERNS = [
  'doubleclick', 'googlesyndication', 'adservice', 'popads', 'adnxs',
  'adsystem', 'tracking', 'redirect', 'clk', 'pop', 'offer', 'promo',
  'deal', 'click', 'out', 'jump', 'ad.', 'ads.', 'banner', 'sponsor',
];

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
// Same-tab click + wait for navigation to settle.
// -----------------------------------------------------------------
async function clickAndNavigateSameTab(page, handle, debug) {
  try {
    await humanClick(page, handle, { debug });
    try {
      await Promise.race([
        page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout: 15000 }),
        sleep(3000),
      ]);
    } catch (_) {}
  } catch (e) {
    if (debug) console.log('  same-tab click error:', e && e.message);
  }
}

// -----------------------------------------------------------------
// Pick a random visible post/article-like link on the page.
// Prefers anchors with meaningful text (likely post titles).
// -----------------------------------------------------------------
async function findRandomPostLink(page) {
  try {
    const candidates = await page.evaluate(() => {
      const links = Array.from(document.querySelectorAll('a'));
      const results = [];
      for (const a of links) {
        const href = a.href || '';
        if (!href || href.startsWith('javascript:') || href === '#') continue;
        const text = (a.textContent || '').trim();
        const rect = a.getBoundingClientRect();
        if (rect.width < 20 || rect.height < 10) continue;
        const score = text.length > 15 ? 2 : text.length > 0 ? 1 : 0;
        results.push({ href, score });
      }
      return results;
    }).catch(() => []);

    if (!candidates.length) return null;

    const good = candidates.filter((c) => c.score >= 1);
    const pool = good.length ? good : candidates;
    const pick = pool[rand(0, pool.length - 1)];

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
  const MAX_POST_CLICKS = 8;

  console.log('');
  console.log('  [BROWSE] ================================================');
  console.log('  [BROWSE] Destination reached: ' + page.url());
  console.log('  [BROWSE] Browsing naturally for ~' + Math.round(totalBrowseMs / 60000) + ' min (random 2-7 min window)');
  console.log('  [BROWSE] ================================================');

  while (Date.now() - browseStart < totalBrowseMs) {
    // ---- Scroll in human-like bursts for a chunk of time ----
    const scrollChunk = rand(20000, 45000); // 20-45s per chunk
    console.log('  [BROWSE] Scrolling for ~' + Math.round(scrollChunk / 1000) + 's...');
    const chunkStart = Date.now();
    while (Date.now() - chunkStart < scrollChunk) {
      await humanScroll(page, { maxBursts: rand(2, 4), maxViewports: 1 });
      await humanMicroActions(page, rand(2000, 5000), { debug });
      if (Date.now() - browseStart >= totalBrowseMs) break;
    }
    if (Date.now() - browseStart >= totalBrowseMs) break;

    // ---- Occasionally open another post on the site ----
    if (postClicks >= MAX_POST_CLICKS) {
      console.log('  [BROWSE] Max post clicks reached, continuing to scroll...');
      continue;
    }

    const postLink = await findRandomPostLink(page);
    if (!postLink) {
      console.log('  [BROWSE] No post links found, continuing to scroll...');
      continue;
    }

    postClicks++;
    const preClickUrl = page.url();
    console.log('  [BROWSE] Opening random post #' + postClicks + ' (same tab)...');

    // Try same-tab click first; if a NEW TAB opens it is almost certainly an ad
    const [possibleAdPage] = await clickAndCaptureNewPage(browser, page, postLink, debug);

    if (possibleAdPage) {
      // Ad opened in a new tab — close it and return to the destination page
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
    if (isLikelyAdUrl(newUrl, preClickUrl)) {
      console.log('  [BROWSE] Ad detected (navigated to: ' + newUrl + '). Going back to destination...');
      await page.goBack({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await sleep(rand(1000, 2500));
      continue;
    }

    console.log('  [BROWSE] Now reading post: ' + newUrl);
    // Read the post for a bit, like a human would
    await humanMicroActions(page, rand(8000, 20000), { debug });
    // Go back to the main listing and keep browsing
    await page.goBack({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await sleep(rand(1500, 3500));
  }

  const browsedSecs = Math.round((Date.now() - browseStart) / 1000);
  console.log('  [BROWSE] Finished browsing after ' + browsedSecs + 's, ' + postClicks + ' post(s) visited.');
  console.log('  [BROWSE] ================================================');
}

module.exports = { browseDestination };
