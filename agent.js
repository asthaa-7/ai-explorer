/**
 * AI Exploratory Testing Agent
 * ─────────────────────────────
 * Uses Claude to observe a page, decide what to do next,
 * execute the action via Playwright, then evaluate results.
 *
 * Loop: Observe → Think → Act → Evaluate → Repeat
 */

const { chromium } = require('playwright');
const fs = require('fs').promises;
const fsSync = require('fs');
const path = require('path');
require('dotenv').config();

const CLAUDE_API_KEY = process.env.CLAUDE_API_KEY;
if (!CLAUDE_API_KEY) {
  console.error('❌  CLAUDE_API_KEY not set in .env');
  process.exit(1);
}

// ─── Config ───────────────────────────────────────────────────────────────────

const CONFIG = {
  maxSteps:          parseInt(process.env.MAX_STEPS   || '20'),
  stepDelayMs:       parseInt(process.env.STEP_DELAY  || '1500'),
  headless:          process.env.HEADLESS !== 'false',   // set HEADLESS=false to watch
  screenshotOnEvery: process.env.SCREENSHOT_ALL === 'true',
  viewport:          { width: 1280, height: 800 },
};

const TARGET_URL = process.argv[2];
if (!TARGET_URL) {
  console.error('❌  Usage: node agent.js <url>');
  console.error('   Example: node agent.js https://example.com');
  process.exit(1);
}

// ─── Paths ────────────────────────────────────────────────────────────────────

const RUN_ID    = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const REPORT_DIR = path.join(__dirname, 'reports', RUN_ID);
const SHOTS_DIR  = path.join(REPORT_DIR, 'screenshots');
const LOG_FILE   = path.join(REPORT_DIR, 'session.log');

// ─── Logger ───────────────────────────────────────────────────────────────────

const logLines = [];
function log(level, msg, data = null) {
  const ts   = new Date().toLocaleTimeString();
  const line = `[${ts}] [${level.padEnd(5)}] ${msg}`;
  console.log(line);
  logLines.push({ ts, level, msg, data });
}

// ─── Claude API ───────────────────────────────────────────────────────────────

async function askClaude(systemPrompt, userMessage, imageBase64 = null) {
  const content = [];

  if (imageBase64) {
    content.push({
      type:   'image',
      source: { type: 'base64', media_type: 'image/png', data: imageBase64 },
    });
  }
  content.push({ type: 'text', text: userMessage });

  const response = await fetch('https://api.anthropic.com/v1/messages', {
    method:  'POST',
    headers: {
      'Content-Type':      'application/json',
      'x-api-key':         CLAUDE_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model:      'claude-sonnet-4-20250514',
      max_tokens: 1024,
      system:     systemPrompt,
      messages:   [{ role: 'user', content }],
    }),
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`Claude API error ${response.status}: ${err}`);
  }

  const data = await response.json();
  return data.content[0].text.trim();
}

// ─── Page Observation ─────────────────────────────────────────────────────────

async function observePage(page) {
  // Collect interactive elements
  const elements = await page.evaluate(() => {
    const interactable = [];
    const seen = new Set();

    const selectors = [
      'a[href]', 'button', 'input', 'select', 'textarea',
      '[onclick]', '[role="button"]', '[role="link"]',
      '[role="checkbox"]', '[role="menuitem"]', 'form',
    ];

    selectors.forEach(sel => {
      document.querySelectorAll(sel).forEach(el => {
        if (seen.has(el)) return;
        seen.add(el);
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;  // skip hidden

        interactable.push({
          tag:         el.tagName.toLowerCase(),
          type:        el.type        || null,
          id:          el.id          || null,
          name:        el.name        || null,
          placeholder: el.placeholder || null,
          text:        (el.innerText  || el.value || '').trim().slice(0, 80),
          href:        el.href        || null,
          selector:    el.id ? `#${el.id}` : el.name ? `[name="${el.name}"]` : sel,
          visible:     rect.top >= 0 && rect.top < window.innerHeight,
        });
      });
    });

    return interactable.slice(0, 40);   // cap to avoid token overload
  });

  const pageInfo = await page.evaluate(() => ({
    url:    location.href,
    title:  document.title,
    forms:  document.querySelectorAll('form').length,
    errors: [...document.querySelectorAll('.error,.alert-danger,[role="alert"]')]
              .map(e => e.innerText.trim().slice(0, 100)),
    consoleLogs: [],   // filled via event listener
  }));

  return { ...pageInfo, elements };
}

// ─── Action Execution ─────────────────────────────────────────────────────────

async function executeAction(page, action) {
  const { type, selector, value, url } = action;

  switch (type) {
    case 'click':
      await page.click(selector, { timeout: 5000 });
      break;

    case 'fill':
      await page.fill(selector, value || '', { timeout: 5000 });
      break;

    case 'select':
      await page.selectOption(selector, value, { timeout: 5000 });
      break;

    case 'navigate':
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15000 });
      break;

    case 'scroll':
      await page.evaluate(() => window.scrollBy(0, 400));
      break;

    case 'press':
      await page.keyboard.press(value || 'Tab');
      break;

    case 'hover':
      await page.hover(selector, { timeout: 5000 });
      break;

    case 'done':
      return { done: true };

    default:
      throw new Error(`Unknown action type: ${type}`);
  }

  await page.waitForTimeout(600);
  return { done: false };
}

// ─── AI Decision ──────────────────────────────────────────────────────────────

const SYSTEM_PROMPT = `You are an expert QA exploratory testing agent. 
Your job is to explore a website like a curious user would — clicking links, 
filling forms, navigating pages — while looking for bugs, broken UI, 
crashes, validation gaps, and unexpected behavior.

You will be given a screenshot + page state JSON. Respond ONLY with a JSON object.

Action types available:
- click      → { "type": "click",    "selector": "css_selector", "reason": "..." }
- fill       → { "type": "fill",     "selector": "css_selector", "value": "text", "reason": "..." }
- select     → { "type": "select",   "selector": "css_selector", "value": "option", "reason": "..." }
- navigate   → { "type": "navigate", "url": "https://...",       "reason": "..." }
- scroll     → { "type": "scroll",                               "reason": "..." }
- press      → { "type": "press",    "value": "Enter|Tab|Escape","reason": "..." }
- hover      → { "type": "hover",    "selector": "css_selector", "reason": "..." }
- done       → { "type": "done",                                  "reason": "exploration complete" }

Also include:
- "observation": what you notice about the current page
- "bugs": [] array of any bugs/issues spotted RIGHT NOW (empty array if none)

Each bug object: { "severity": "critical|high|medium|low", "title": "...", "detail": "...", "selector": "..." }

Reply with ONLY the JSON object. No markdown, no explanation outside JSON.`;

async function decideNextAction(observation, screenshot, history) {
  const historyStr = history.slice(-5).map((h, i) =>
    `Step ${i + 1}: ${h.action.type} — ${h.action.reason || ''} → ${h.result}`
  ).join('\n');

  const userMessage = `
Current page state:
${JSON.stringify(observation, null, 2)}

Recent history:
${historyStr || 'None yet — this is the first step.'}

What should I do next? Explore thoroughly. Try forms, links, navigation. Look for bugs.
`;

  const raw = await askClaude(SYSTEM_PROMPT, userMessage, screenshot);

  // Strip any accidental markdown fences
  const clean = raw.replace(/```json|```/g, '').trim();
  return JSON.parse(clean);
}

// ─── Bug Evaluation ───────────────────────────────────────────────────────────

async function evaluateStep(page, actionTaken, beforeURL, consoleErrors) {
  const issues = [];
  const afterURL = page.url();

  // Console errors
  if (consoleErrors.length > 0) {
    issues.push({
      severity: 'high',
      title:    'JavaScript Console Errors',
      detail:   consoleErrors.join('\n').slice(0, 300),
      source:   'console',
    });
  }

  // Unexpected navigation away from domain
  try {
    const before = new URL(beforeURL);
    const after  = new URL(afterURL);
    if (before.hostname !== after.hostname && actionTaken.type !== 'navigate') {
      issues.push({
        severity: 'medium',
        title:    'Unexpected Domain Change',
        detail:   `Navigated from ${before.hostname} to ${after.hostname} without explicit navigate action`,
        source:   'navigation',
      });
    }
  } catch (_) {}

  // Check for crash/error pages
  const pageText = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
  const crashPatterns = [
    /500\s*internal\s*server\s*error/i,
    /502\s*bad\s*gateway/i,
    /503\s*service\s*unavailable/i,
    /this\s*(page|site)\s*(isn'?t|is not)\s*(working|available)/i,
    /application\s*error/i,
    /unhandled\s*(exception|error)/i,
    /stack\s*trace/i,
    /cannot\s*(get|post|read|find)/i,
  ];
  for (const p of crashPatterns) {
    if (p.test(pageText)) {
      issues.push({
        severity: 'critical',
        title:    'Crash / Server Error Detected',
        detail:   `Pattern matched: ${p.toString()} on ${afterURL}`,
        source:   'page-content',
      });
      break;
    }
  }

  return issues;
}

// ─── Report Generator ─────────────────────────────────────────────────────────

async function generateReport(targetUrl, history, allBugs) {
  await fs.mkdir(REPORT_DIR, { recursive: true });

  const summary = {
    target:     targetUrl,
    runId:      RUN_ID,
    startedAt:  history[0]?.timestamp || new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    totalSteps: history.length,
    bugsFound:  allBugs.length,
    bugsBySeverity: {
      critical: allBugs.filter(b => b.severity === 'critical').length,
      high:     allBugs.filter(b => b.severity === 'high').length,
      medium:   allBugs.filter(b => b.severity === 'medium').length,
      low:      allBugs.filter(b => b.severity === 'low').length,
    },
    bugs:    allBugs,
    history: history.map(h => ({
      step:      h.step,
      timestamp: h.timestamp,
      url:       h.url,
      action:    h.action,
      result:    h.result,
      bugsFound: h.bugsFound,
    })),
  };

  // JSON report
  const jsonPath = path.join(REPORT_DIR, 'report.json');
  await fs.writeFile(jsonPath, JSON.stringify(summary, null, 2));

  // Markdown report
  let md = `# 🤖 AI Exploratory Testing Report\n\n`;
  md += `**Target:** ${targetUrl}  \n`;
  md += `**Run ID:** ${RUN_ID}  \n`;
  md += `**Steps:** ${history.length}  \n`;
  md += `**Bugs Found:** ${allBugs.length}\n\n`;

  md += `## Bug Summary\n\n`;
  md += `| Severity | Count |\n|----------|-------|\n`;
  md += `| 🔴 Critical | ${summary.bugsBySeverity.critical} |\n`;
  md += `| 🟠 High     | ${summary.bugsBySeverity.high}     |\n`;
  md += `| 🟡 Medium   | ${summary.bugsBySeverity.medium}   |\n`;
  md += `| 🟢 Low      | ${summary.bugsBySeverity.low}      |\n\n`;

  if (allBugs.length > 0) {
    md += `## Bugs Detected\n\n`;
    allBugs.forEach((bug, i) => {
      const icon = { critical: '🔴', high: '🟠', medium: '🟡', low: '🟢' }[bug.severity] || '⚪';
      md += `### ${i + 1}. ${icon} [${bug.severity.toUpperCase()}] ${bug.title}\n\n`;
      md += `**Detail:** ${bug.detail}  \n`;
      if (bug.selector) md += `**Selector:** \`${bug.selector}\`  \n`;
      if (bug.source)   md += `**Source:** ${bug.source}  \n`;
      md += `\n`;
    });
  } else {
    md += `## ✅ No Bugs Detected\n\n`;
  }

  md += `## Exploration Steps\n\n`;
  md += `| Step | Action | Reason | Result |\n`;
  md += `|------|--------|--------|--------|\n`;
  history.forEach(h => {
    const action = `${h.action.type}${h.action.selector ? ` on \`${h.action.selector}\`` : ''}`;
    md += `| ${h.step} | ${action} | ${(h.action.reason || '').slice(0, 60)} | ${h.result} |\n`;
  });

  md += `\n## Screenshots\n\nSee \`screenshots/\` folder in this report directory.\n`;

  const mdPath = path.join(REPORT_DIR, 'report.md');
  await fs.writeFile(mdPath, md);

  // Session log
  await fs.writeFile(LOG_FILE, logLines.map(l => `[${l.ts}] [${l.level}] ${l.msg}`).join('\n'));

  return { jsonPath, mdPath, summary };
}

// ─── Main Agent Loop ──────────────────────────────────────────────────────────

async function run() {
  await fs.mkdir(SHOTS_DIR, { recursive: true });

  log('INFO', `Starting AI Exploratory Agent`);
  log('INFO', `Target: ${TARGET_URL}`);
  log('INFO', `Max steps: ${CONFIG.maxSteps} | Headless: ${CONFIG.headless}`);
  log('INFO', `Report dir: ${REPORT_DIR}`);
  console.log('');

  const browser = await chromium.launch({ headless: CONFIG.headless });
  const context = await browser.newContext({ viewport: CONFIG.viewport });
  const page    = await context.newPage();

  // Collect console errors
  const consoleErrors = [];
  page.on('console', msg => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', err => consoleErrors.push(err.message));

  const history = [];
  const allBugs = [];
  const visitedURLs = new Set();

  try {
    // Navigate to start URL
    log('INFO', `Navigating to ${TARGET_URL}`);
    await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 20000 });
    await page.waitForTimeout(1000);

    for (let step = 1; step <= CONFIG.maxSteps; step++) {
      console.log('');
      log('STEP', `── Step ${step}/${CONFIG.maxSteps} ──────────────────────────`);

      const currentURL = page.url();
      visitedURLs.add(currentURL);

      // 1. OBSERVE
      log('OBS', `Observing page: ${currentURL}`);
      const observation = await observePage(page).catch(e => {
        log('WARN', `Observation failed: ${e.message}`);
        return { url: currentURL, title: '?', elements: [], errors: [] };
      });

      log('OBS', `Title: "${observation.title}" | Elements: ${observation.elements.length} | Forms: ${observation.forms}`);

      // Take screenshot
      const shotPath = path.join(SHOTS_DIR, `step-${String(step).padStart(3, '0')}.png`);
      const shotBuf  = await page.screenshot({ fullPage: false });
      await fs.writeFile(shotPath, shotBuf);
      const screenshotB64 = shotBuf.toString('base64');

      // 2. THINK
      log('AI', `Asking Claude what to do next...`);
      let decision;
      try {
        decision = await decideNextAction(observation, screenshotB64, history);
      } catch (e) {
        log('WARN', `Claude decision failed: ${e.message} — scrolling as fallback`);
        decision = { type: 'scroll', reason: 'fallback after AI error', observation: '', bugs: [] };
      }

      log('AI', `Decision: ${decision.type.toUpperCase()}${decision.selector ? ` → ${decision.selector}` : ''}${decision.url ? ` → ${decision.url}` : ''}`);
      if (decision.reason) log('AI', `Reason: ${decision.reason}`);
      if (decision.observation) log('OBS', `AI sees: ${decision.observation}`);

      // AI-reported bugs
      if (Array.isArray(decision.bugs) && decision.bugs.length > 0) {
        decision.bugs.forEach(bug => {
          log('BUG', `[${bug.severity?.toUpperCase()}] ${bug.title}`);
          allBugs.push({ ...bug, step, url: currentURL, source: 'ai-observation' });
        });
      }

      // Done?
      if (decision.type === 'done') {
        log('INFO', `Agent decided exploration is complete: ${decision.reason}`);
        history.push({ step, timestamp: new Date().toISOString(), url: currentURL, action: decision, result: 'done', bugsFound: 0 });
        break;
      }

      // 3. ACT
      consoleErrors.length = 0;  // reset before action
      let actionResult = 'ok';

      try {
        const { done } = await executeAction(page, decision);
        if (done) break;
        await page.waitForLoadState('domcontentloaded', { timeout: 8000 }).catch(() => {});
        log('ACT', `Action executed successfully`);
      } catch (e) {
        actionResult = `error: ${e.message.slice(0, 80)}`;
        log('WARN', `Action failed: ${e.message.slice(0, 120)}`);
        allBugs.push({
          severity: 'medium',
          title:    'Action Execution Failed',
          detail:   `${decision.type} on "${decision.selector}" failed: ${e.message.slice(0, 200)}`,
          selector: decision.selector || null,
          step,
          url:      currentURL,
          source:   'action-failure',
        });
      }

      // 4. EVALUATE
      const stepBugs = await evaluateStep(page, decision, currentURL, consoleErrors);
      stepBugs.forEach(bug => {
        log('BUG', `[${bug.severity?.toUpperCase()}] ${bug.title}`);
        allBugs.push({ ...bug, step, url: currentURL });
      });

      history.push({
        step,
        timestamp:  new Date().toISOString(),
        url:        currentURL,
        action:     decision,
        result:     actionResult,
        bugsFound:  stepBugs.length + (decision.bugs?.length || 0),
        screenshot: `screenshots/step-${String(step).padStart(3, '0')}.png`,
      });

      // Delay between steps
      await page.waitForTimeout(CONFIG.stepDelayMs);
    }

  } finally {
    await browser.close();
  }

  // 5. REPORT
  console.log('');
  log('INFO', `Exploration complete. Generating report...`);
  const { jsonPath, mdPath, summary } = await generateReport(TARGET_URL, history, allBugs);

  console.log('');
  console.log('═'.repeat(55));
  console.log('  ✅  Exploration Complete');
  console.log('═'.repeat(55));
  console.log(`  Steps run   : ${history.length}`);
  console.log(`  Bugs found  : ${allBugs.length}`);
  console.log(`    🔴 Critical: ${summary.bugsBySeverity.critical}`);
  console.log(`    🟠 High    : ${summary.bugsBySeverity.high}`);
  console.log(`    🟡 Medium  : ${summary.bugsBySeverity.medium}`);
  console.log(`    🟢 Low     : ${summary.bugsBySeverity.low}`);
  console.log(`  Report      : ${mdPath}`);
  console.log(`  Screenshots : ${SHOTS_DIR}`);
  console.log('═'.repeat(55));
}

run().catch(err => {
  console.error('\n❌  Fatal error:', err.message);
  process.exit(1);
});
