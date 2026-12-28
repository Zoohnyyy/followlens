// Clicking the toolbar icon opens the dashboard (or focuses it if it's already open).
chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL('dashboard.html');
  try {
    const contexts = await chrome.runtime.getContexts({ contextTypes: ['TAB'], documentUrls: [url] });
    const existing = contexts.find(c => c.tabId >= 0);
    if (existing) {
      const tab = await chrome.tabs.update(existing.tabId, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      return;
    }
  } catch {
    // getContexts unavailable (older browser) — just open a new tab.
  }
  await chrome.tabs.create({ url });
});
