// flows.js - Step orchestration for HumanBrowserBot
// MODIFIED:
//  - Step 0: opens the user-provided post URL (x.com or any site) and clicks a tinyurl link
//  - CHAIN CLICKING: after each tinyurl click, the resulting page is scanned for
//    ANOTHER tinyurl link. If found it is clicked (new tab). This repeats until no
//    more tinyurl links are found (up to MAX_CHAIN_DEPTH times).
//    The shortener flow then runs ONCE on the final page.
//  - Shortener flow: Open -> Next/Scroll -> Open -> Continue -> Go to Link -> Open Link
//  - RECOVERY: if any button is not found, the page is reloaded and the flow
//    restarts from the correct group of steps:
//      * failed at Open / Next / Scroll      -> restart from Step 1 (Open)
//      * failed at Continue / Go to Link     -> restart from Step 4 (Continue)
//      * failed at Open Link                 -> restart from Step 5 (Go to Link)
//  - TERMINATION: after the final "Open Link" button is clicked the bot STOPS
//    hunting for tinyurl links, terminates the shortener flow, and hands the
//    page over to browseDestination.js which browses the destination website
//    for a random 2-7 minutes (going back if an ad opens).
const { humanClick, humanScroll, humanMicroActions, humanHover, humanTextSelection } = require('./humanActions');
const { browseDestination } = require('./browseDestination');
const { sleep, rand } = require('./utils');
const cfg = require('../config');

// Links we always hunt for and click
const LINK_TARGET = 'tinyurl.com';
// Safety cap so we never loop forever while chaining tinyurl links
const MAX_CHAIN_DEPTH = 10;
// Max reload/restart attempts per recovery group before giving up
const MAX_RECOVERY_ATTEMPTS = 3;

// -----------------------------------------------------------------
// Click a link in the SAME tab (no new-tab capture). Waits for the
// same-tab navigation to settle. Used for non-tinyurl links.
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
          const p = await target.page();
          resolve(p);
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
// Reload the page and wait for it to settle. Never throws.
// -----------------------------------------------------------------
async function reloadPage(page) {
  console.log('  [RECOVERY] Reloading page...');
  await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  await sleep(5000);
  try {
    await page.waitForSelector('body', { timeout: 5000 });
  } catch (_) {}
}

async function runTabFlow({ page, cfg: passedCfg, run, tabIndex, browser, postUrl }) {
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
    await sleep(rand(3000, 6000));
  } catch (e) {
    if (cfg.debug) console.log('  step-0 fatal error:', e && (e.message || e));
    return { tab: tabIndex, success: false, step: 0, error: e && e.message };
  }

  // ---------------------------------------------------------------
  // CHAIN CLICKING: keep scanning the current page for another
  // tinyurl link and clicking it (new tab) until no more tinyurl
  // links are found. The shortener flow then runs ONCE on the final
  // page. The FIRST tinyurl was already clicked in STEP 0, so the
  // first iteration here scans the page that link led to.
  // ---------------------------------------------------------------
  let chainDepth = 0;

  while (chainDepth < MAX_CHAIN_DEPTH) {
    console.log('  [CHAIN] Scanning page for another tinyurl... (' + page.url() + ')');
    const nextTinyurl = await findLinkByHrefOrText(page, LINK_TARGET);

    if (!nextTinyurl) {
      console.log('  [CHAIN] No more tinyurl links found. Chain complete after ' + chainDepth + ' extra click(s).');
      break;
    }

    chainDepth++;
    console.log('  [CHAIN] Found tinyurl link #' + chainDepth + '! Clicking (new tab)...');
    const [nextPage] = await clickAndCaptureNewPage(browser, page, nextTinyurl, cfg.debug);

    if (nextPage) {
      page = nextPage;
      await waitForPageReady(page);
      console.log('  [CHAIN] New tab opened: ' + page.url());
    } else {
      const href = await nextTinyurl.evaluate((el) => el.href).catch(() => null);
      if (href) {
        await page.goto(href, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
        console.log('  [CHAIN] Navigated to: ' + page.url());
      } else {
        console.log('  [CHAIN] Could not follow link. Ending chain.');
        break;
      }
    }
    await sleep(1500);
  }

  // ---------------------------------------------------------------
  // SHORTENER FLOW (single pass, with reload/restart recovery):
  //   Open -> Next/Scroll -> Open -> Continue -> Go to Link -> Open Link
  //
  // Recovery rule:
  //   - Button not found between Open -> Next/Scroll -> Open
  //       => reload page, restart from Step 1 (Open)
  //   - Button not found between Continue -> Go to Link
  //       => reload page, restart from Step 4 (Continue)
  //   - Button not found at Open Link
  //       => reload page, restart from Step 5 (Go to Link)
  // ---------------------------------------------------------------
  console.log('\n  ===== Shortener flow on: ' + page.url() + ' =====');
  const flowResult = await runShortenerFlow(page, cfg, tabIndex);
  const finalUrl = page.url();

  if (!flowResult.success) {
    console.log('  [FLOW] Shortener flow did not complete cleanly (step ' + flowResult.step + ').');
  }

  // ---------------------------------------------------------------
  // DESTINATION REACHED — the "Open Link" button was clicked.
  // STOP finding tinyurl links, terminate the shortener flow, and
  // hand the page over to the destination browsing module which
  // browses the site for a random 2-7 minutes (going back if an
  // ad opens), then the whole flow terminates.
  // ---------------------------------------------------------------
  console.log('  [FLOW] Open Link clicked. Terminating shortener flow and tinyurl hunt.');
  console.log('  [FLOW] Handing over to destination browser...');
  await browseDestination(page, browser, cfg);

  console.log('  [DONE] Final URL: ' + finalUrl);
  return { tab: tabIndex, success: true, step: 6, finalUrl: finalUrl, chainDepth: chainDepth };
}

// -----------------------------------------------------------------
// The full shortener flow: Open -> Next/Scroll -> Open -> Continue
// -> Go to Link -> Open Link, with human-like pauses throughout.
//
// RECOVERY BEHAVIOUR:
//   If a required button is not found, the page is reloaded and the
//   flow restarts from the correct group of steps (see diagram in
//   runTabFlow). Each group is retried up to MAX_RECOVERY_ATTEMPTS
//   times before the flow gives up and returns.
// -----------------------------------------------------------------
async function runShortenerFlow(page, cfg, tabIndex) {

  // ===================== GROUP A: Steps 1-3 =====================
  // Open -> (Next / Scroll Down) -> Open -> reload -> probability scroll
  // If ANY of these fail => reload page and restart from Step 1.
  let groupAOk = false;
  for (let attempt = 1; attempt <= MAX_RECOVERY_ATTEMPTS && !groupAOk; attempt++) {
    if (attempt > 1) {
      console.log('  [RECOVERY] Restarting Shortener flow from Step 1 (Open) — attempt ' + attempt + '/' + MAX_RECOVERY_ATTEMPTS);
      await reloadPage(page);
    }

    // STEP 1: Wait and click Open
    try {
      console.log('  [STEP 1] Waiting before scanning for Open button...');
      await sleep(1500);
      const wait1 = cfg.randMinMax(cfg.step1WaitBeforeOpen.min, cfg.step1WaitBeforeOpen.max);
      if (cfg.debug) console.log('  step-1 wait ~' + Math.round(wait1 / 1000) + 's before Open');
      await humanMicroActions(page, wait1, { debug: cfg.debug });
      console.log('  [STEP 1] Scanning page for Open button...');
      const openButton = await findOpenButton(page, cfg.debug);
      if (!openButton) {
        console.log('  [STEP 1] No Open button found');
        await page.screenshot({ path: 'screenshot_step1_' + Date.now() + '.png' }).catch(() => {});
        continue; // -> recovery: reload & restart from Step 1
      }
      console.log('  [STEP 1] Found Open button! Clicking...');
      const clicked = await humanClick(page, openButton, { debug: cfg.debug });
      if (!clicked) {
        console.log('  [STEP 1] Failed to click Open button');
        continue; // -> recovery: reload & restart from Step 1
      }
      console.log('  [STEP 1] Open button CLICKED!');

      const wait2 = cfg.randMinMax(cfg.step2WaitAfterOpen.min, cfg.step2WaitAfterOpen.max);
      await humanMicroActions(page, wait2, { debug: cfg.debug });
      await sleep(1000);

      // STEP 2: Next button and/or Scroll Down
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

      // STEP 3: Open again, reload, probability check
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

      groupAOk = true; // Steps 1-3 completed
    } catch (e) {
      if (cfg.debug) console.log('  step-1/2/3 error:', e && (e.message || e));
      continue; // -> recovery: reload & restart from Step 1
    }
  }

  if (!groupAOk) {
    console.log('  [FLOW] Steps 1-3 failed after ' + MAX_RECOVERY_ATTEMPTS + ' attempts. Aborting flow.');
    return { success: false, step: 1 };
  }

  console.log('  [PAUSE] Resting between Step 3 and Step 4...');
  await humanMicroActions(page, cfg.randMinMax(3000, 8000), { debug: cfg.debug });

  // ===================== GROUP B: Steps 4-5 =====================
  // Continue -> Go to Link
  // If ANY of these fail => reload page and restart from Step 4.
  let groupBOk = false;
  for (let attempt = 1; attempt <= MAX_RECOVERY_ATTEMPTS && !groupBOk; attempt++) {
    if (attempt > 1) {
      console.log('  [RECOVERY] Restarting Shortener flow from Step 4 (Continue) — attempt ' + attempt + '/' + MAX_RECOVERY_ATTEMPTS);
      await reloadPage(page);
    }

    try {
      // STEP 4: Click Continue
      await sleep(2000);
      const continueButton = await findContinueButton(page, cfg.debug);
      if (!continueButton) {
        console.log('  [STEP 4] No Continue button found');
        continue; // -> recovery: reload & restart from Step 4
      }
      console.log('  [STEP 4] Found Continue button! Clicking...');
      await humanClick(page, continueButton, { debug: cfg.debug });
      console.log('  [STEP 4] Continue button CLICKED!');
      const wait5 = cfg.randMinMax(cfg.step4WaitAfterContinue.min, cfg.step4WaitAfterContinue.max);
      await sleep(wait5);

      // STEP 5: Click Go to Link
      await sleep(2000);
      const goToLinkButton = await findGoToLinkButton(page, cfg.debug);
      if (!goToLinkButton) {
        console.log('  [STEP 5] No Go to Link button found');
        continue; // -> recovery: reload & restart from Step 4
      }
      console.log('  [STEP 5] Found Go to Link button! Clicking...');
      await humanClick(page, goToLinkButton, { debug: cfg.debug });
      console.log('  [STEP 5] Go to Link button CLICKED!');
      const wait6 = cfg.randMinMax(cfg.step5WaitAfterGoToLink.min, cfg.step5WaitAfterGoToLink.max);
      await sleep(wait6);

      groupBOk = true; // Steps 4-5 completed
    } catch (e) {
      if (cfg.debug) console.log('  step-4/5 error:', e && (e.message || e));
      continue; // -> recovery: reload & restart from Step 4
    }
  }

  if (!groupBOk) {
    console.log('  [FLOW] Steps 4-5 failed after ' + MAX_RECOVERY_ATTEMPTS + ' attempts. Aborting flow.');
    return { success: false, step: 4 };
  }

  console.log('  [PAUSE] Resting between Step 5 and Step 6...');
  await humanMicroActions(page, cfg.randMinMax(3000, 8000), { debug: cfg.debug });

  // ===================== STEP 6: Open Link =====================
  // If Open Link is not found => reload page and restart from Step 5
  // (Go to Link). Once Open Link is clicked the flow is DONE: we stop
  // hunting tinyurl links and hand over to the destination browser.
  let step6Ok = false;
  for (let attempt = 1; attempt <= MAX_RECOVERY_ATTEMPTS && !step6Ok; attempt++) {
    if (attempt > 1) {
      console.log('  [RECOVERY] Restarting Shortener flow from Step 5 (Go to Link) — attempt ' + attempt + '/' + MAX_RECOVERY_ATTEMPTS);
      await reloadPage(page);
      // Re-click Go to Link after the reload before looking for Open Link again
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
        if (cfg.debug) console.log('  step-5 recovery error:', e && (e.message || e));
        continue;
      }
    }

    try {
      await sleep(2000);
      const openLinkButton = await findOpenLinkButton(page, cfg.debug);
      if (!openLinkButton) {
        console.log('  [STEP 6] No Open Link button found');
        continue; // -> recovery: reload & restart from Step 5
      }
      console.log('  [STEP 6] Found Open Link button! Clicking...');
      await humanClick(page, openLinkButton, { debug: cfg.debug });
      console.log('  [STEP 6] Open Link button CLICKED!');
      step6Ok = true;
    } catch (e) {
      if (cfg.debug) console.log('  step-6 error:', e && (e.message || e));
      continue; // -> recovery: reload & restart from Step 5
    }
  }

  if (!step6Ok) {
    console.log('  [FLOW] Step 6 failed after ' + MAX_RECOVERY_ATTEMPTS + ' attempts. Aborting flow.');
    return { success: false, step: 6 };
  }

  // Short pause after the final click, then the caller terminates the
  // flow and hands the page to browseDestination.js
  const browseDuration = cfg.randMinMax(3000, 15000);
  await humanMicroActions(page, browseDuration, { debug: cfg.debug });

  return { success: true, step: 6 };
}

// Find an anchor whose href OR visible text contains the needle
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
