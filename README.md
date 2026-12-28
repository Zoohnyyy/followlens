<p align="center">
  <img src="docs/images/banner.png" alt="FollowLens: see who doesn't follow you back on Instagram, then clean up your account at a careful pace.">
</p>

<p align="center">
  <img alt="Chrome and Edge" src="https://img.shields.io/badge/Chrome_%7C_Edge-extension-8b5cf6?style=flat-square">
  <img alt="Manifest V3" src="https://img.shields.io/badge/Manifest-V3-ec4899?style=flat-square">
  <img alt="No dependencies" src="https://img.shields.io/badge/dependencies-none-f59e0b?style=flat-square">
  <img alt="Data stays on your computer" src="https://img.shields.io/badge/your_data-stays_local-34d399?style=flat-square">
</p>

<p align="center">
  <a href="#install">Install</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#features">Features</a> ·
  <a href="#pacing-and-safety">Pacing and safety</a> ·
  <a href="#privacy">Privacy</a> ·
  <a href="#troubleshooting">Troubleshooting</a>
</p>

FollowLens is a browser extension for your own Instagram account. It compares your followers with the accounts you follow, shows who doesn't follow you back, and lets you unfollow, cancel sent requests and unsave posts in bulk. A slow, randomized queue does the work while you do something else.

> [!WARNING]
> Instagram's Terms of Use don't allow automated activity, and Instagram doesn't publish its limits. The built-in pacing lowers the risk of a restriction but can't remove it. Use FollowLens at your own risk, and start with the **Cautious** or **Safe** profile.

![The FollowLens dashboard with follower lists on the left and the running queue on the right](docs/images/dashboard.png)

<p align="center"><sub>Every account in these screenshots is made up.</sub></p>

## Install

It takes about a minute, and there is nothing to build.

1. **Get the files.** Press **Code → Download ZIP** at the top of this page and unzip it, or clone the repo:
   ```
   git clone https://github.com/Zoohnyyy/followlens.git
   ```
2. Open `chrome://extensions` (in Edge, `edge://extensions`).
3. Turn on **Developer mode**.
4. Press **Load unpacked** and choose the folder that contains `manifest.json`.
5. Pin FollowLens to the toolbar and click its icon. The dashboard opens in its own tab.

Keep the folder where it is, because the browser loads the extension from there. To update, replace the files, then press the reload button on the FollowLens card in `chrome://extensions`.

## Quick start

1. **Log in** at instagram.com in the same browser. FollowLens uses that session and never sees your password.
2. **Wait for your lists.** They load slowly on purpose. A few thousand accounts take a couple of minutes.
3. **Protect the accounts you care about.** Press the shield on a row to put it on your keep list. FollowLens never unfollows kept accounts, even with *Select all*.
4. **Select and go.** Tick accounts, press **Unfollow**, and check the time estimate before you confirm.
5. **Leave two tabs open** while the queue runs: the dashboard and one instagram.com tab. You can pause or stop at any time. If you close the dashboard, the queue is saved, and you can press **Resume** later.

| Shortcut | What it does |
|---|---|
| <kbd>Shift</kbd> + click | Select a range |
| <kbd>/</kbd> | Jump to search |
| <kbd>Esc</kbd> | Clear the selection |

## Features

### Five lists

| List | Who's in it | What you can do |
|---|---|---|
| **Followers** | Everyone who follows you | Search, export |
| **Following** | Everyone you follow | Unfollow, keep, export |
| **Not following you back** | You follow them, they don't follow you | Unfollow, keep, export |
| **You don't follow back** | They follow you, you don't follow them | Search, export |
| **Pending requests** | Requests you sent that nobody has answered | Cancel, export |

You can search and sort every list, hide verified or kept accounts, and export what you see as a CSV file.

### Pending requests

![The pending requests list with Scan and Import buttons](docs/images/pending.png)

Instagram doesn't show a list of the follow requests you've sent, so FollowLens gives you two ways to find them:

- **Scan** checks the accounts you most likely requested: private accounts that follow you but that you don't follow back, and private accounts in your recent searches.
- **Import** reads the full list from your Instagram data download. It accepts the ZIP, the JSON or HTML file inside it, or a pasted list of usernames.

<details>
<summary><b>How to get the data download</b></summary>

1. In Instagram, open **Settings → Accounts Center → Your information and permissions → Download your information**.
2. Choose **Some of your information** and tick **Followers and following**.
3. Choose **Download to device**, date range **All time**, format **JSON**.
4. When it's ready, drop the ZIP into **Pending requests → Import**.

If you have no pending requests, Instagram leaves that file out of the ZIP.

</details>

FollowLens checks each request again before it cancels it. If someone has already accepted, they're skipped, so you don't unfollow them by accident.

### Saved posts and collections

![The Saved page showing collections with Open and Delete buttons](docs/images/saved.png)

- Browse your collections and unsave posts in bulk.
- Delete a collection you made, and either keep its posts saved or unsave them too.
- Got a saved **audio that won't unsave**? Open the Audio collection and press **Fix / remove**. You get links that open the audio under its old ID, where you can unsave it on your phone. FollowLens can also try to remove it for you, which is experimental.

### Reset feed

![The Reset feed page with four steps](docs/images/reset.png)

FollowLens clears your search history, then walks you through Instagram's own **Reset suggested content**. That button only exists in the mobile app, so no extension can press it for you.

## Pacing and safety

Every action goes through one queue with random waits, regular breaks, and hourly and daily limits.

| Profile | Best for | Wait between actions | Break | Per hour | Per 24 h |
|---|---|---|---|---|---|
| **Cautious** | New or recently restricted accounts | 60–120 s | 10–20 min every 8 | 15 | 60 |
| **Safe** (default) | Most accounts | 40–90 s | 8–15 min every 10 | 25 | 120 |
| **Faster** | Older, regularly used accounts | 25–60 s | 5–10 min every 15 | 40 | 180 |

You can set your own numbers, but never below a 20-second wait or above 60 actions an hour or 200 a day.

<details>
<summary><b>See the settings screen</b></summary>

![Safety settings with three profiles and custom fields](docs/images/settings.png)

</details>

When Instagram pushes back, the queue reacts by itself:

| What happens | What FollowLens does |
|---|---|
| 🟡 Instagram asks to slow down | Cools down for 20, then 45, then 90 minutes, and continues by itself |
| 🟠 It asks a fourth time in a row | Locks the queue for 6 hours |
| 🔴 Instagram blocks the action | Stops right away and locks for 24 hours |
| 🔐 Security check, or you're logged out | Pauses until you sort it out in the Instagram tab |
| ⚪ 10 failures in a row | Pauses and suggests what to try |

## Privacy

- **No server, no analytics, no account.** FollowLens only talks to Instagram and its image servers.
- **Your password is never involved.** Requests run inside your own logged-in instagram.com tab.
- **Everything is stored on your computer,** in the extension's local storage: your lists, keep list, queue, settings and activity log. Removing the extension deletes it.
- **Data downloads are read in the browser** and never uploaded.

| Permission | Why it's needed |
|---|---|
| `scripting` | Runs the requests inside your Instagram tab |
| `cookies` | Checks whether you're logged in, and to which account |
| `storage`, `unlimitedStorage` | Saves your lists, queue and settings locally |
| `instagram.com` | Reads your lists and performs the actions you queue |
| `cdninstagram.com`, `fbcdn.net` | Loads profile pictures and thumbnails |

Reporting a problem? Remove usernames from screenshots, and never share cookies or a `.har` file. Either one can give someone access to your account.

## Troubleshooting

<details>
<summary><b>Instagram keeps refusing unfollows or cancels</b></summary>

Instagram changes its internal requests from time to time. Press **Teach unfollow** or **Teach cancel** in the Automation panel, then do that action once yourself in the Instagram tab. FollowLens learns the request and repeats it for the rest of the queue.

The learned request is stored only on your computer. It contains session tokens that expire, so you may need to teach it again after a day or so.

</details>

<details>
<summary><b>"Couldn't confirm it's still pending, so it was left alone"</b></summary>

FollowLens couldn't tell whether that person had already accepted, so it didn't risk unfollowing them. The message includes Instagram's exact answer. Pause the queue, press **Refresh lists**, then **Retry skipped** and **Resume**.

</details>

<details>
<summary><b>The queue says "Locked"</b></summary>

Instagram limited your account, so FollowLens stopped. Use Instagram normally until the lock ends. Unlocking early often makes the restriction last longer.

</details>

<details>
<summary><b>The numbers don't match my profile</b></summary>

Lists are a snapshot from the last time they loaded. Press **Refresh lists**. A small difference can remain, because Instagram may still count deactivated accounts that it no longer lists.

</details>

<details>
<summary><b>An update didn't change anything</b></summary>

Press the reload button on the FollowLens card in `chrome://extensions`, then close the dashboard tab and open it again.

</details>

## For developers

FollowLens is plain JavaScript modules, HTML and CSS. There's no build step and there are no packages: edit a file, reload the extension, reopen the dashboard.

```
followlens/
├── manifest.json         Extension setup and permissions
├── background.js         Opens the dashboard from the toolbar icon
├── dashboard.html/css/js The dashboard
├── js/
│   ├── ig.js             Instagram requests, run inside your Instagram tab
│   ├── automation.js     The paced queue, limits and back-off
│   ├── importer.js       Reads the data-download ZIP, JSON or HTML
│   ├── saved.js          Saved posts, audio and collections
│   ├── saved-ui.js       The Saved page
│   ├── reset-ui.js       The Reset feed page
│   └── icons.js          Inline icons
├── icons/                Extension icons
└── docs/images/          Images for this page
```

## License

[MIT](LICENSE). You can use, change and share FollowLens freely, as long as you keep the copyright notice.

---

<p align="center"><sub>FollowLens is an unofficial project. It isn't affiliated with, endorsed by or connected to Instagram or Meta.</sub></p>
