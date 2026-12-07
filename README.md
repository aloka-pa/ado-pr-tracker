# ADO PR Tracker

A Chrome / Edge extension that keeps track of the **Azure DevOps pull requests you raised**:

- **What's merged**: merged and abandoned PRs from the last N days
- **Comments**: open and resolved thread counts, matching the PR page, plus a **new** count for comments from others in threads that are still open and that you haven't seen or replied to yet
- **Approvals**: who approved, who rejected or is waiting for you, and who you're **still waiting on** (required reviewers are marked `*`)
- **Checks**: each branch policy on open PRs (the PR build, linked work item, comment resolution), with failed, expired and optional checks marked
- **Pipeline**: for merged PRs, the CI build of the merge, then the release stages you choose (default **Dev main** and **QA main**): deployed, deploying, awaiting approval or failed. PRs into release branches show that release's own stages (e.g. Dev 10.4 / QA 10.4)
- **Tickets**: linked work items with their state, plus a **Ticket not moved** reminder when a PR has merged but its ticket is still New or Active
- **Problems**: merge conflicts, blocked merges, drafts, auto-complete, and "ready to complete"

Click a PR title to open that PR in Azure DevOps. Opening it also marks its comments as read.

The toolbar badge counts the PRs that need your attention. Desktop notifications fire when a PR is merged, when a reviewer votes, or when someone comments. Each notification can be switched off in Settings.

## Install (unpacked)

1. Clone this repo.
2. Open `chrome://extensions` (or `edge://extensions`) and turn on **Developer mode**.
3. Click **Load unpacked** and select the repo folder (the one containing `manifest.json`).
4. The Settings page opens. Enter:
   - **Organisation**: `https://dev.azure.com/<your-org>`, or just the org name
   - **Personal access token** with read-only scopes **Code**, **Build**, **Release** and **Work Items**. Create it in Azure DevOps under *User settings → Personal access tokens*. Only Code is required; without the others those sections are just hidden.
   - **Release stages** to track: defaults to `Dev main, QA main`
5. Click **Save**. It tests the connection before saving.

Pin the extension to see the badge. The ⤢ button opens the same view as a full page. Settings has a **Theme** option: System, Light or Dark.

## How it works

| File | Role |
|------|------|
| `src/background.js` | Service worker: polls on a `chrome.alarms` schedule (default every 5 min), stores a snapshot, updates the badge, sends notifications |
| `src/lib/ado.js` | Azure DevOps REST client (`api-version=7.1`, PAT basic auth). Queries PRs org-wide by creator, falls back to per-project queries |
| `src/lib/refresh.js` | One refresh: active, completed and abandoned PRs; threads and policy checks for active PRs; linked work items; for merged PRs, the CI build of the merge commit and the release created from it. Diffs against the last snapshot to find events |
| `src/lib/summarize.js` | Pure logic: reviewer votes, thread counts, "new" comments, attention flags |
| `src/ui/popup.*` | The popup / full-page dashboard |
| `src/ui/options.*` | Settings |

Your PAT and data are stored only in `chrome.storage.local` in your browser profile and are sent only to Azure DevOps.

## Development

```bash
npm test                    # unit tests (Node 20+)
node dev/serve.mjs          # UI preview with mock data → http://localhost:5179/dev/preview.html
node scripts/make-icons.mjs # regenerate icons
```

No build step: the extension is plain ES modules.
