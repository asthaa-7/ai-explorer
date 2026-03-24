#  AI Exploratory Testing Agent

An autonomous QA agent that explores any website like a curious user —
clicking links, filling forms, navigating pages — and logs bugs, crashes,
and unexpected behaviour using the **Observe → Think → Act → Evaluate** loop.

Main Components :  Claude (Anthropic) + Playwright

---

## How It Works

```
┌─────────────┐
│  1. OBSERVE │  Screenshot + scrape interactive elements from the page
└──────┬──────┘
       │
┌──────▼──────┐
│  2. THINK   │  Send screenshot + page state to Claude → get next action as JSON
└──────┬──────┘
       │
┌──────▼──────┐
│   3. ACT    │  Execute: click / fill / navigate / scroll / press / hover
└──────┬──────┘
       │
┌──────▼──────┐
│ 4. EVALUATE │  Check: console errors, crashes, unexpected navigation
└──────┬──────┘
       │
       └──── repeat up to MAX_STEPS times
```

---

## Folder Structure

```
ai-explorer/
├── agent.js          ← the agent
├── package.json
├── .env              ← your API key + config
└── reports/
    └── 2024-01-15T10-30-00/
        ├── report.md         ← human-readable bug report
        ├── report.json       ← full structured data
        ├── session.log       ← step-by-step log
        └── screenshots/
            ├── step-001.png
            ├── step-002.png
            └── ...
```

---

## Setup

**Windows (PowerShell):**
```powershell
npm install
npx playwright install chromium
copy .env.example .env
# Open .env and add your CLAUDE_API_KEY
```

**macOS / Linux:**
```bash
npm install
npx playwright install chromium
cp .env.example .env
# Edit .env and add your CLAUDE_API_KEY
```

> `playwright install chromium` downloads the browser (~150 MB, one-time).

---

## Usage

```powershell
node agent.js https://example.com
node agent.js https://the-internet.herokuapp.com
node agent.js https://demo.playwright.dev/todomvc
```

### Watch it run live (non-headless):
Edit `.env`:
```
HEADLESS=false
```
Then run — a real browser window will open and you can watch the agent explore.

### More steps / faster:
```
MAX_STEPS=30
STEP_DELAY=800
```

---

## What the Agent Detects

| Category | Examples |
|----------|----------|
| **JS Errors** | Uncaught exceptions, undefined references |
| **Server Errors** | 500, 502, 503, application crashes |
| **Broken Actions** | Clicks/fills that throw errors |
| **Unexpected Navigation** | Redirected to wrong domain |
| **UI Bugs** | Spotted by Claude in screenshots |
| **Form Issues** | Missing validation, broken submit |
| **Layout Breaks** | Overlapping elements, missing content |

---

## Output

After each run, open `reports/<run-id>/report.md` for:
- Bug count by severity (🔴 Critical / 🟠 High / 🟡 Medium / 🟢 Low)
- Every bug with detail + selector
- Full step-by-step exploration table
- Linked screenshots per step

---

## Good Test Sites

These are deliberately buggy/feature-rich — great for testing the agent:

| Site | What to expect |
|------|---------------|
| `https://the-internet.herokuapp.com` | Many UI patterns: forms, alerts, drag & drop |
| `https://demo.playwright.dev/todomvc` | Todo app — good form/state testing |
| `https://httpstat.us/500` | Instant 500 error detection |
| `https://juice-shop.herokuapp.com` | Intentionally vulnerable app |
| Your own staging URL | Real-world exploratory testing |
