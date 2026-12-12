// testbot.js - Main entry point for HumanBrowserBot
// Usage: node testbot.js <post_url> [options]
//
// <post_url>  : an x.com post URL or ANY website URL that contains a tinyurl link.
//               The bot will always hunt for and click tinyurl links on that page,
//               then follow the shortener flow (Open -> Continue -> etc.), and keep
//               chaining through any further tinyurl links it finds on each
//               resulting page.

const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
puppeteer.use(StealthPlugin());

const { runTabFlow } = require('./bot/flows');
const { sleep, rand } = require('./bot/utils');
const cfg = require('./config');

function parseArgs() {
  const args = process.argv.slice(2);
  const result = { postUrl: null, confirmOwned: false };
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) {
      const [key, value] = args[i].slice(2).split('=');
      if (key === 'confirm-owned') result.confirmOwned = true;
      else if (key === 'debug') result.debug = true;
      else if (key === 'headless') result.headless = (value !== 'false');
      else if (key === 'forever') result.forever = true;
      else if (key === 'proxy') result.proxyMode = true;
      else if (key === 'proxy-file') result.proxyFile = value;
      else if (key === 'ua-file') result.uaFile = value;
      else if (key === 'runs') result.runs = parseInt(value);
      else if (key === 'interval') result.interval = parseInt(value);
      else if (key === 'fixedInstances') result.fixedInstances = parseInt(value);
      else if (key === 'minTabs') result.minTabs = parseInt(value);
      else if (key === 'maxTabs') result.maxTabs = parseInt(value);
      else if (key === 'browse-min') result.browseMin = parseFloat(value);
      else if (key === 'browse-max') result.browseMax = parseFloat(value);
    } else if (!result.postUrl) {
      result.postUrl = args[i];
    }
  }
  result.runs = result.runs || 1;
  result.interval = result.interval || 30000;
  result.minTabs = 1;  // PATIENT TESTING: Only 1 tab
  result.maxTabs = 1;  // PATIENT TESTING: Only 1 tab
  result.headless = (result.headless === undefined) ? true : result.headless;
  return result;
}

function usage() {
  return `Usage: node testbot.js <post_url> [options]

  post_url        an x.com post URL or any website URL containing a tinyurl link.
                  The bot always targets tinyurl links for clicking.

Options: --confirm-owned (required), --debug, --runs=N, --interval=ms, --forever,
         --proxy, --proxy-file=F, --ua-file=F, --fixedInstances=N, --headless=false,
         --browse-min=MIN --browse-max=MIN (destination browse time in minutes, default 2-5)`;
}

async function main() {
  const cfg_parsed = parseArgs();
  if (!cfg_parsed.postUrl) {
    console.error(usage());
    process.exit(1);
  }
  if (!cfg_parsed.confirmOwned) {
    console.error('ERROR: This script requires --confirm-owned. Only run on domains you own or have permission to test.');
    process.exit(1);
  }

  const config = cfg;
  config.postUrl = cfg_parsed.postUrl;
  config.debug = cfg_parsed.debug || false;
  if (cfg_parsed.browseMin) config.browseTimeMin = cfg_parsed.browseMin;
  if (cfg_parsed.browseMax) config.browseTimeMax = cfg_parsed.browseMax;

  console.log('Starting HumanBrowserBot - post: ' + config.postUrl);
  console.log('Target link type: tinyurl (always)');
  console.log('Chain clicking: enabled - will follow tinyurl -> shortener flow -> next tinyurl, repeatedly');
  console.log('Runs: ' + cfg_parsed.runs + (cfg_parsed.forever ? ' (forever)' : '') + ', interval=' + cfg_parsed.interval + 'ms');
  console.log('Proxy mode: ' + (cfg_parsed.proxyMode ? 'enabled' : 'disabled'));
  console.log('Tabs: 1 (testing mode - patient)');
  console.log('');
  console.log('Bot will be PATIENT - all waits are longer for more human-like behavior');
  console.log('');

  let run = 0;
  let stop = false;
  process.on('SIGINT', () => { console.log('\nSIGINT received - stopping after current run'); stop = true; });
  process.on('SIGTERM', () => { console.log('\nSIGTERM received - stopping after current run'); stop = true; });

  while (!stop && (cfg_parsed.forever || run < cfg_parsed.runs)) {
    run++;
    console.log('\n=== Run ' + run + ' ===');
    const tabCount = cfg_parsed.fixedInstances ? cfg_parsed.fixedInstances : rand(cfg_parsed.minTabs, cfg_parsed.maxTabs);
    const flows = [];
    for (let t = 0; t < tabCount; t++) {
      const browser = await puppeteer.launch({
        headless: cfg_parsed.headless !== false,
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-notifications'],
      });
      const page = await browser.newPage();
      await page.setViewport({ width: 1366, height: 768 });
      flows.push(runTabFlow({ page, cfg: config, run, tabIndex: t + 1, browser, postUrl: cfg_parsed.postUrl }));
      await sleep(rand(300, 1200));
    }
    const results = await Promise.allSettled(flows);
    results.forEach((r) => {
      if (r.status === 'fulfilled') {
        const v = r.value;
        console.log(' - tab' + v.tab + ': success=' + v.success + ' step=' + v.step + ' chainDepth=' + (v.chainDepth || 0) + ' url=' + (v.finalUrl || 'N/A'));
      } else {
        console.log(' - tab failed:', r.reason);
      }
    });
    if (cfg_parsed.forever || run < cfg_parsed.runs) {
      if (stop) break;
      console.log('Waiting ' + cfg_parsed.interval + 'ms before next run...');
      await sleep(cfg_parsed.interval);
    }
  }
  console.log('All runs complete.');
  process.exit(0);
}

main().catch((e) => {
  console.error('Fatal error:', e && e.message ? e.message : e);
  process.exit(1);
});
