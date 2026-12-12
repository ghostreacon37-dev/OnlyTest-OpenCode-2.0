// flows.js - Step orchestration for HumanBrowserBot
// MODIFIED:
//  - Step 0: opens the user-provided post URL (x.com or any site) and clicks a tinyurl link
//  - Chain clicking: scans the resulting page for another tinyurl link and clicks it
//  - Shortener flow: Open -> Next/Scroll -> Open -> Continue -> Go to Link -> Open Link
//  - The scan -> click -> shortener flow cycle repeats (up to MAX_CHAIN_DEPTH times)
//    until no more tinyurl links are found on the resulting pages.
const { humanClick, humanScroll, humanMicroActions, humanHover, humanTextSelection } = require('./humanActions');
const { sleep, rand } = require('./utils');
const cfg = require('../config');

// Links we always hunt for and click
const LINK_TARGET = 'tinyurl.com';
// Safety cap so we never loop forever
const MAX_CHAIN_DEPTH = 10;

// -----------------------------------------------------------------
// Click a link in the SAME tab (no new-tab capture). Waits for the
// same-tab navigation to settle. Used for non-tinyurl links.
// -----------------------------------------------------------------
async function clickAndNavigateSameTab(page, handle, debug) {
  try {
    await humanClick(page, handle, { debug });
    // Wait for same-tab navigation to start & settle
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
// Puppeteer replacement for Playwright's page.waitForLoadState().
// A fresh tab obtained from 'targetcreated' may still be mid-navigation,
// so we race waitForNavigation against a short fixed wait instead of
// hanging. Never throws.
// -----------------------------------------------------------------
async function waitForPageReady(page, timeout = 30000) {
  try {
    await Promise.race([
      page.waitForNavigation({ waitUntil: 'domcontentloaded', timeout }),
      sleep(4000),
    ]);
  } catch (_) {}
  try {
    await page.waitForSelector('body', { timeout: 5000 });
  } catch (_) {}
}

// -----------------------------------------------------------------
// Click a link and capture the new tab it opens (if any).
// Cleans up its 'targetcreated' listener so retries don't leak
// listeners or steal each other's popups. Resolves null if the click
// navigated the same tab instead of opening a new one.
//
// FIX: Puppeteer v22+ Browser uses a mitt-based emitter with .off(),
//      not Node's EventEmitter .removeListener(). Using removeListener
//      throws "browser.removeListener is not a function" and kills the run.
// -----------------------------------------------------------------
async function clickAndCaptureNewPage(browser, page, handle, debug) {
  return await Promise.all([
    new Promise((resolve) => {
      let settled = false;
      async function onTarget(target) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        // FIX: use .off() instead of .removeListener()
        browser.off('targetcreated', onTarget);
        try {
          const p = await target.page();
          resolve(p);
        } catch (e) {
          resolve(null);
        }
      }
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        // FIX: use .off() instead of .removeListener()
        browser.off('targetcreated', onTarget);
        resolve(null);
      }, 10000);
      browser.on('targetcreated', onTarget);
    }),
    humanClick(page, handle, { debug }),
  ]);
}

async function runTabFlow({ page, cfg: passedCfg, run, tabIndex, browser, postUrl }) {
  const started = Date.now();
  const cfg = passedCfg || require('../config');

  // ---------------------------------------------------------------
  // STEP 0: Open the provided post URL and click the tinyurl link
  // ---------------------------------------------------------------
  let shortenerPage = null;
  try {
    console.log('  [STEP 0] Opening post: ' + postUrl);
    await page.goto(postUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch((err) => {
      if (cfg.debug) console.log('tab[' + tabIndex + '] post goto failed: ' + (err && err.message));
    });
    // X-specific wait, harmless on other sites
    await page.waitForSelector("article[data-testid='tweet']", { timeout: 15000 }).catch(() => {});
    await sleep(4000); // let JS finish rendering

    console.log('  [STEP 0] Looking for tinyurl link...');
    let linkFound = false;
    for (let attempt = 1; attempt <= 3 && !linkFound; attempt++) {
      try {
        // On X the link is inside the tweet; on other sites just search the whole page
        let linkHandle = null;
        const tweet = await page.$("article[data-testid='tweet']").catch(() => null);
        if (tweet) {
          linkHandle = await findLinkByHrefOrText(tweet, LINK_TARGET);
        }
        if (!linkHandle) {
          linkHandle = await findLinkByHrefOrText(page, LINK_TARGET);
        }

        if (linkHandle) {
          console.log('  [STEP 0] Found tinyurl link! Clicking...');
          const [newPage] = await clickAndCaptureNewPage(browser, page, linkHandle, cfg.debug);

          if (newPage) {
            shortenerPage = newPage;
            await waitForPageReady(shortenerPage);
            console.log('  [STEP 0] Link clicked! New tab opened: ' + shortenerPage.url());
            linkFound = true;
          } else {
            console.log('  [STEP 0] New tab did not open, navigating directly...');
            const href = await linkHandle.evaluate((el) => el.href).catch(() => null);
            if (href) {
              shortenerPage = await browser.newPage();
              await shortenerPage.goto(href, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
              console.log('  [STEP 0] Navigated to: ' + shortenerPage.url());
              linkFound = true;
            }
          }
        } else {
          console.log('  [STEP 0] Link not found (attempt ' + attempt + '), page may show login wall. Waiting...');
          await sleep(5000);
        }
      } catch (e) {
        if (cfg.debug) console.log('  step-0 error:', e && (e.message || e));
        await sleep(3000);
      }
    }

    if (!linkFound || !shortenerPage) {
      console.log('  [STEP 0] Could not click tinyurl link.');
      await page.screenshot({ path: 'screenshot_step0_' + Date.now() + '.png' }).catch(() => {});
      return { tab: tabIndex, success: false, step: 0 };
    }

    page = shortenerPage;
    await sleep(3000);
    // Reduced gap between Step 0 and Step 1: 3-6 seconds
    await sleep(rand(3000, 6000));
  } catch (e) {
    if (cfg.debug) console.log('  step-0 fatal error:', e && (e.message || e));
    return { tab: tabIndex, success: false, step: 0, error: e && e.message };
  }

  // ---------------------------------------------------------------
  // MAIN LOOP (chain clicking):
  //   1. Scan the current page for a tinyurl link -> click it
  //   2. Run the shortener flow (Open -> Next/Scroll -> Open ->
  //      Continue -> Go to Link -> Open Link) on the resulting page
  //   3. Repeat until no more tinyurl links are found
  //
  // Note: the FIRST tinyurl link was already clicked in STEP 0, so
  // the first iteration here scans the page that link led to.
  // ---------------------------------------------------------------
  let chainDepth = 0;
  let finalUrl = '';

  while (chainDepth < MAX_CHAIN_DEPTH) {
    // ---- Scan current page for the next link (prefer tinyurl) ----
    console.log('  [CHAIN] Scanning page for a link... (' + page.url() + ')');
    let nextLink = await findLinkByHrefOrText(page, LINK_TARGET);
    let isTinyurl = !!nextLink;

    if (!nextLink) {
      // No tinyurl link — look for any other clickable link on the page
      nextLink = await findAnyLink(page);
      isTinyurl = false;
    }

    if (!nextLink) {
      if (chainDepth === 0) {
        console.log('  [CHAIN] No link found on the page the first link led to.');
        console.log('  [CHAIN] Running shortener flow on current page anyway...');
      } else {
        console.log('  [CHAIN] No more links found. Chain complete after ' + chainDepth + ' flow(s).');
        break;
      }
    } else {
      chainDepth++;
      if (isTinyurl) {
        // tinyurl links open in a NEW tab
        console.log('  [CHAIN] Found tinyurl link #' + chainDepth + '! Clicking (new tab)...');
        const [nextPage] = await clickAndCaptureNewPage(browser, page, nextLink, cfg.debug);

        if (nextPage) {
          page = nextPage;
          await waitForPageReady(page);
          console.log('  [CHAIN] New tab opened: ' + page.url());
        } else {
          const href = await nextLink.evaluate((el) => el.href).catch(() => null);
          if (href) {
            await page.goto(href, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
            console.log('  [CHAIN] Navigated to: ' + page.url());
          } else {
            console.log('  [CHAIN] Could not follow link. Ending chain.');
            break;
          }
        }
      } else {
        // Non-tinyurl links open in the SAME tab
        console.log('  [CHAIN] Found non-tinyurl link #' + chainDepth + '! Clicking (same tab)...');
        await clickAndNavigateSameTab(page, nextLink, cfg.debug);
        console.log('  [CHAIN] Same-tab navigation to: ' + page.url());
      }
      await sleep(1500);
    }

    // ---- Run the shortener flow on the resulting page ----
    console.log('\n  ===== Shortener flow #' + Math.max(chainDepth, 1) + ' on: ' + page.url() + ' =====');
    const flowResult = await runShortenerFlow(page, cfg, tabIndex);
    if (!flowResult.success) {
      console.log('  [CHAIN] Shortener flow did not complete cleanly (step ' + flowResult.step + ').');
    }
    finalUrl = page.url();
    console.log('  [CHAIN] Flow ended at: ' + finalUrl);

    // Brief human-like pause before scanning for the next link
    await humanMicroActions(page, cfg.randMinMax(4000, 9000), { debug: cfg.debug });
  }

  finalUrl = page.url();
  console.log('  [DONE] Final URL after ' + chainDepth + ' chained flow(s): ' + finalUrl);

  // ---------------------------------------------------------------
  // DESTINATION REACHED — no more tinyurl links.
  // Browse the website naturally for 2-5 minutes: randomly open
  // other posts, keep scrolling. If an ad opens on clicking a post,
  // go back to the page before the ad and continue scrolling.
  // Then terminate.
  // ---------------------------------------------------------------
  console.log('  [BROWSE] No tinyurl links left. Browsing destination for 2-5 minutes...');
  await browseDestination(page, browser, cfg, tabIndex);

  return { tab: tabIndex, success: true, step: 6, finalUrl: finalUrl, chainDepth: chainDepth };
}

// -----------------------------------------------------------------
// Natural browsing after reaching the destination:
//   - Randomly open other posts on the site (same tab)
//   - Scroll randomly for a total of 2-5 minutes
//   - If an ad opens when clicking a post, go back to the pre-ad
//     page and keep scrolling
//   - Then terminate (return to caller)
// -----------------------------------------------------------------
async function browseDestination(page, browser, cfg, tabIndex) {
  const totalBrowseMs = rand(2 * 60 * 1000, 5 * 60 * 1000); // 2-5 minutes
  const browseStart = Date.now();
  let postClicks = 0;
  const MAX_POST_CLICKS = 8;

  console.log('  [BROWSE] Total browse time: ~' + Math.round(totalBrowseMs / 60000) + ' min');

  while (Date.now() - browseStart < totalBrowseMs) {
    // --- Scroll randomly for a chunk of time ---
    const scrollChunk = rand(20000, 45000); // 20-45s of scrolling per chunk
    console.log('  [BROWSE] Scrolling for ~' + Math.round(scrollChunk / 1000) + 's...');
    const chunkStart = Date.now();
    while (Date.now() - chunkStart < scrollChunk) {
      await humanScroll(page, { maxBursts: rand(2, 4), maxViewports: 1 });
      await humanMicroActions(page, rand(2000, 5000), { debug: cfg.debug });
      if (Date.now() - browseStart >= totalBrowseMs) break;
    }
    if (Date.now() - browseStart >= totalBrowseMs) break;

    // --- Try to randomly open another post on the site ---
    if (postClicks >= MAX_POST_CLICKS) {
      console.log('  [BROWSE] Max post clicks reached, just scrolling...');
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

    // Detect ad: if a NEW TAB opens, it's likely an ad — close it and go back
    const [possibleAdPage] = await clickAndCaptureNewPage(browser, page, postLink, cfg.debug);
    if (possibleAdPage) {
      // Ad opened in a new tab — close it and return to the pre-ad page
      console.log('  [BROWSE] Ad detected (new tab: ' + possibleAdPage.url() + '). Closing ad and going back...');
      await possibleAdPage.close().catch(() => {});
      // Make sure we're still on the pre-ad page
      if (page.url() !== preClickUrl) {
        await page.goto(preClickUrl, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      }
      await sleep(rand(1000, 2500));
      continue;
    }

    // Same-tab navigation happened — check if we landed on an ad
    await sleep(rand(2000, 4000));
    const newUrl = page.url();
    if (isLikelyAdUrl(newUrl, preClickUrl)) {
      console.log('  [BROWSE] Ad detected (navigated to: ' + newUrl + '). Going back...');
      await page.goBack({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await sleep(rand(1000, 2500));
      continue;
    }

    console.log('  [BROWSE] Now on post: ' + newUrl);
    // Read the post a bit
    await humanMicroActions(page, rand(8000, 20000), { debug: cfg.debug });
    // Go back to the main listing to continue browsing
    await page.goBack({ waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await sleep(rand(1500, 3500));
  }

  const browsedSecs = Math.round((Date.now() - browseStart) / 1000);
  console.log('  [BROWSE] Finished browsing after ' + browsedSecs + 's, ' + postClicks + ' post(s) visited. Terminating.');
}

// Heuristic: URL looks like an ad if the domain changed completely
// and the new domain is a known ad network / popup pattern
function isLikelyAdUrl(newUrl, oldUrl) {
  try {
    const n = new URL(newUrl);
    const o = new URL(oldUrl);
    if (n.hostname === o.hostname) return false;
    const adPatterns = [
      'doubleclick', 'googlesyndication', 'adservice', 'popads',
      'adnxs', 'adsystem', 'tracking', 'redirect', 'clk', 'pop',
      'offer', 'promo', 'deal', 'click', 'out', 'jump',
    ];
    const host = n.hostname.toLowerCase();
    return adPatterns.some((p) => host.includes(p));
  } catch (_) {
    return false;
  }
}

// Find a random clickable post/article link on the current page.
// Prefers links that look like posts (inside articles, with text content).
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
        if (rect.width < 20 || rect.height < 10) continue; // not visible/clickable
        // Prefer links with some text (likely post titles) over bare icons
        const score = text.length > 15 ? 2 : text.length > 0 ? 1 : 0;
        results.push({ href, score, text: text.slice(0, 60) });
      }
      return results;
    }).catch(() => []);

    if (!candidates.length) return null;

    // Pick randomly among the better-scoring links
    const good = candidates.filter((c) => c.score >= 1);
    const pool = good.length ? good : candidates;
    const pick = pool[rand(0, pool.length - 1)];

    // Find the matching element handle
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
// The full shortener flow: Open -> Next/Scroll -> Open -> Continue
// -> Go to Link -> Open Link, with human-like pauses throughout.
// -----------------------------------------------------------------
async function runShortenerFlow(page, cfg, tabIndex) {
  // STEP 1: Wait and click Open
  try {
    console.log('  [STEP 1] On shortener page. Waiting before scanning for Open button...');
    await sleep(1500);
    const wait1 = cfg.randMinMax(cfg.step1WaitBeforeOpen.min, cfg.step1WaitBeforeOpen.max);
    if (cfg.debug) console.log('  step-1 wait ~' + Math.round(wait1 / 1000) + 's before Open');
    await humanMicroActions(page, wait1, { debug: cfg.debug });
    console.log('  [STEP 1] Scanning page for Open button...');
    const openButton = await findOpenButton(page, cfg.debug);
    if (!openButton) {
      console.log('  [STEP 1] No Open button found');
      try {
        await page.screenshot({ path: 'screenshot_step1_' + Date.now() + '.png' });
      } catch (e) {}
      return { success: false, step: 1 };
    }
    console.log('  [STEP 1] Found Open button! Clicking...');
    const clicked = await humanClick(page, openButton, { debug: cfg.debug });
    if (!clicked) {
      console.log('  [STEP 1] Failed to click Open button');
      return { success: false, step: 1 };
    }
    console.log('  [STEP 1] Open button CLICKED!');

    const wait2 = cfg.randMinMax(cfg.step2WaitAfterOpen.min, cfg.step2WaitAfterOpen.max);
    await humanMicroActions(page, wait2, { debug: cfg.debug });
    await sleep(1000);

    const nextButton = await findNextButton(page, cfg.debug);
    if (nextButton) {
      console.log('  [STEP 2] Found Next button! Clicking...');
      await humanClick(page, nextButton, { debug: cfg.debug });
      console.log('  [STEP 2] Next button CLICKED!');
    }

    const scrollDownAppears = await checkScrollDown(page, cfg.debug);
    if (scrollDownAppears) {
      console.log('  [STEP 2] Scroll Down appeared! Scrolling...');
      await humanScroll(page, { maxBursts: 3, maxViewports: 1 });
      console.log('  [STEP 2] Scrolled down!');
    }

    const wait3 = cfg.randMinMax(cfg.step2ScrollWait.min, cfg.step2ScrollWait.max);
    await sleep(wait3);
  } catch (e) {
    if (cfg.debug) console.log('  step-1/2 error:', e && (e.message || e));
    return { success: false, step: 1, error: e && e.message };
  }

  console.log('  [PAUSE] Resting between Step 2 and Step 3...');
  await humanMicroActions(page, cfg.randMinMax(5000, 10000), { debug: cfg.debug });

  // STEP 3: Click Open, reload, probability check
  try {
    const openButton2 = await findOpenButton(page, cfg.debug);
    if (openButton2) {
      console.log('  [STEP 3] Found Open button again! Clicking...');
      await humanClick(page, openButton2, { debug: cfg.debug });
      console.log('  [STEP 3] Open button CLICKED!');
    }
    console.log('  [STEP 3] Reloading page...');
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await sleep(5000);
    const probCheck = cfg.checkProbability(cfg.step3Probability);
    console.log('  [STEP 3] Probability check: ' + cfg.step3Probability + '% -> ' + (probCheck ? 'PASSED' : 'FAILED'));
    if (probCheck) {
      await humanScroll(page, { maxBursts: rand(2, 5), maxViewports: 2 });
      console.log('  [STEP 3] Scrolled for humanize!');
    }
    const wait4 = cfg.randMinMax(cfg.step3WaitAfterClick.min, cfg.step3WaitAfterClick.max);
    await sleep(wait4);
  } catch (e) {
    if (cfg.debug) console.log('  step-3 error:', e && (e.message || e));
  }

  console.log('  [PAUSE] Resting between Step 3 and Step 4...');
  await humanMicroActions(page, cfg.randMinMax(3000, 8000), { debug: cfg.debug });

  // STEP 4: Click Continue
  try {
    await sleep(2000);
    const continueButton = await findContinueButton(page, cfg.debug);
    if (continueButton) {
      console.log('  [STEP 4] Found Continue button! Clicking...');
      await humanClick(page, continueButton, { debug: cfg.debug });
      console.log('  [STEP 4] Continue button CLICKED!');
    }
    const wait5 = cfg.randMinMax(cfg.step4WaitAfterContinue.min, cfg.step4WaitAfterContinue.max);
    await sleep(wait5);
  } catch (e) {
    if (cfg.debug) console.log('  step-4 error:', e && (e.message || e));
  }

  console.log('  [PAUSE] Resting between Step 4 and Step 5...');
  await humanMicroActions(page, cfg.randMinMax(3000, 7000), { debug: cfg.debug });

  // STEP 5: Click Go to Link
  try {
    await sleep(2000);
    const goToLinkButton = await findGoToLinkButton(page, cfg.debug);
    if (goToLinkButton) {
      console.log('  [STEP 5] Found Go to Link button! Clicking...');
      await humanClick(page, goToLinkButton, { debug: cfg.debug });
      console.log('  [STEP 5] Go to Link button CLICKED!');
    }
    const wait6 = cfg.randMinMax(cfg.step5WaitAfterGoToLink.min, cfg.step5WaitAfterGoToLink.max);
    await sleep(wait6);
  } catch (e) {
    if (cfg.debug) console.log('  step-5 error:', e && (e.message || e));
  }

  console.log('  [PAUSE] Resting between Step 5 and Step 6...');
  await humanMicroActions(page, cfg.randMinMax(3000, 8000), { debug: cfg.debug });

  // STEP 6: Click Open Link + browse
  try {
    await sleep(2000);
    const openLinkButton = await findOpenLinkButton(page, cfg.debug);
    if (openLinkButton) {
      console.log('  [STEP 6] Found Open Link button! Clicking...');
      await humanClick(page, openLinkButton, { debug: cfg.debug });
      console.log('  [STEP 6] Open Link button CLICKED!');
    }
    const browseDuration = cfg.randMinMax(3000, 15000);
    await humanMicroActions(page, browseDuration, { debug: cfg.debug });
  } catch (e) {
    if (cfg.debug) console.log('  step-6 error:', e && (e.message || e));
  }

  return { success: true, step: 6 };
}

// Find any clickable anchor on the page (first visible one with a valid href)
async function findAnyLink(root) {
  try {
    const anchors = await root.$$('a').catch(() => []);
    for (const a of anchors) {
      const href = await a.evaluate((el) => el.href || '').catch(() => '');
      if (!href || href === 'about:blank' || href.startsWith('javascript:')) continue;
      const box = await a.boundingBox().catch(() => null);
      if (box && box.width > 5 && box.height > 5) return a;
    }
  } catch (e) {}
  return null;
}

// Find an anchor whose href OR visible text contains the needle
// (needed because X wraps links as t.co redirects — href won't contain 'tinyurl.com',
//  only the displayed text does)
async function findLinkByHrefOrText(root, needle) {
  try {
    const anchors = await root.$$('a').catch(() => []);
    for (const a of anchors) {
      const href = await a.evaluate((el) => el.href || '').catch(() => '');
      const text = await a.evaluate((el) => el.textContent || '').catch(() => '');
      if (href.includes(needle) || text.includes(needle)) {
        const box = await a.boundingBox().catch(() => null);
        if (box && box.width > 5 && box.height > 5) return a;
      }
    }
  } catch (e) {}
  return null;
}

async function findOpenButton(page, debug) {
  try {
    const buttonHandle = await page.evaluateHandle(() => {
      const allButtons = document.querySelectorAll('button');
      const openButtons = [...allButtons].filter((button) =>
        button.textContent.trim().toLowerCase() === 'open'
      );
      return openButtons.length > 0 ? openButtons[0] : null;
    }).catch(() => null);

    if (!buttonHandle) {
      const buttons = await page.$$('button').catch(() => []);
      for (const btn of buttons) {
        try {
          const text = await btn.evaluate((node) => node.innerText || node.textContent || '').catch(() => '');
          const lowerText = text.toLowerCase().trim();
          if (lowerText === 'open' || lowerText.includes('open')) {
            const box = await btn.boundingBox();
            if (box && box.width > 10 && box.height > 5) { return btn; }
          }
        } catch (_) {}
      }
      return null;
    }
    const element = buttonHandle.asElement();
    if (!element) return null;
    const box = await element.boundingBox().catch(() => null);
    if (!box || box.width < 10 || box.height < 5) return null;
    return element;
  } catch (e) {
    return null;
  }
}

async function findNextButton(page, debug) {
  try {
    const buttons = await page.$$('button').catch(() => []);
    for (const btn of buttons) {
      try {
        const text = await btn.evaluate((node) => node.innerText || node.textContent || '').catch(() => '');
        if (text.toLowerCase().trim().includes('next')) {
          const box = await btn.boundingBox();
          if (box && box.width > 10 && box.height > 5) return btn;
        }
      } catch (_) {}
    }
    const links = await page.$$('a').catch(() => []);
    for (const link of links) {
      try {
        const text = await link.evaluate((node) => node.innerText || node.textContent || '').catch(() => '');
        if (text.toLowerCase().trim().includes('next')) {
          const box = await link.boundingBox();
          if (box && box.width > 10 && box.height > 5) return link;
        }
      } catch (_) {}
    }
    return null;
  } catch (e) { return null; }
}

async function checkScrollDown(page, debug) {
  try {
    const elements = await page.$$('div, span, p, a, button').catch(() => []);
    for (const el of elements) {
      try {
        const text = await el.evaluate((node) => node.innerText || node.textContent || '').catch(() => '');
        if (text.toLowerCase().includes('scroll')) {
          const box = await el.boundingBox();
          if (box && box.width > 50 && box.height > 5) return true;
        }
      } catch (_) {}
    }
    return false;
  } catch (e) { return false; }
}

async function findContinueButton(page, debug) {
  try {
    const buttons = await page.$$('button').catch(() => []);
    for (const btn of buttons) {
      try {
        const text = await btn.evaluate((node) => node.innerText || node.textContent || '').catch(() => '');
        if (text.toLowerCase().trim().includes('continue')) {
          const box = await btn.boundingBox();
          if (box && box.width > 10 && box.height > 5) return btn;
        }
      } catch (_) {}
    }
    const links = await page.$$('a').catch(() => []);
    for (const link of links) {
      try {
        const text = await link.evaluate((node) => node.innerText || node.textContent || '').catch(() => '');
        if (text.toLowerCase().trim().includes('continue')) {
          const box = await link.boundingBox();
          if (box && box.width > 10 && box.height > 5) return link;
        }
      } catch (_) {}
    }
    return null;
  } catch (e) { return null; }
}

async function findGoToLinkButton(page, debug) {
  try {
    const buttons = await page.$$('button').catch(() => []);
    for (const btn of buttons) {
      try {
        const text = await btn.evaluate((node) => node.innerText || node.textContent || '').catch(() => '');
        const lower = text.toLowerCase().trim();
        if (lower.includes('go to link') || lower.includes('goto') || lower.includes('visit')) {
          const box = await btn.boundingBox();
          if (box && box.width > 10 && box.height > 5) return btn;
        }
      } catch (_) {}
    }
    const links = await page.$$('a').catch(() => []);
    for (const link of links) {
      try {
        const text = await link.evaluate((node) => node.innerText || node.textContent || '').catch(() => '');
        const lower = text.toLowerCase().trim();
        if (lower.includes('go to link') || lower.includes('goto') || lower.includes('visit')) {
          const box = await link.boundingBox();
          if (box && box.width > 10 && box.height > 5) return link;
        }
      } catch (_) {}
    }
    return null;
  } catch (e) { return null; }
}

async function findOpenLinkButton(page, debug) {
  try {
    const buttons = await page.$$('button').catch(() => []);
    for (const btn of buttons) {
      try {
        const text = await btn.evaluate((node) => node.innerText || node.textContent || '').catch(() => '');
        const lower = text.toLowerCase().trim();
        if (lower.includes('open link') || lower === 'open') {
          const box = await btn.boundingBox();
          if (box && box.width > 10 && box.height > 5) return btn;
        }
      } catch (_) {}
    }
    const links = await page.$$('a').catch(() => []);
    for (const link of links) {
      try {
        const text = await link.evaluate((node) => node.innerText || node.textContent || '').catch(() => '');
        const lower = text.toLowerCase().trim();
        if (lower.includes('open link') || lower === 'open') {
          const box = await link.boundingBox();
          if (box && box.width > 10 && box.height > 5) return link;
        }
      } catch (_) {}
    }
    return null;
  } catch (e) { return null; }
}

module.exports = { runTabFlow };
