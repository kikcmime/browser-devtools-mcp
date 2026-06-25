import CDP from "chrome-remote-interface";

export interface TabInfo {
  id: string;
  title: string;
  url: string;
  active: boolean;
  isLocalhost: boolean;
}

const DEFAULT_PORT = 9222;

export async function listTabs(port = DEFAULT_PORT): Promise<TabInfo[]> {
  const targets = await CDP.List({ port });
  return targets
    .filter((t: any) => t.type === "page")
    .map((t: any) => ({
      id: t.id,
      title: t.title,
      url: t.url,
      active: false,
      isLocalhost: /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)/.test(t.url),
    }));
}

export async function connectToTab(tabId: string, port = DEFAULT_PORT) {
  const client = await CDP({ target: tabId, port });
  const { Runtime, Network, Log, DOM, CSS, Page } = client;

  await Runtime.enable();
  await Network.enable();
  await Log.enable();
  await Page.enable();

  return { client, Runtime, Network, Log, DOM, CSS, Page };
}

export function findBestTab(tabs: TabInfo[]): TabInfo | null {
  const local = tabs.filter((t) => t.isLocalhost);
  if (local.length > 0) return local[0];
  if (tabs.length > 0) return tabs[0];
  return null;
}
