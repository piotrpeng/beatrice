const STORAGE_KEY = 'cc-agent.workdirBrowse.gitChangesOnly.v1';

type Bag = Record<string, boolean>;

function loadBag(): Bag {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Bag;
    }
    return {};
  } catch {
    return {};
  }
}

export function loadGitChangesOnly(workdir: string): boolean {
  return loadBag()[workdir] === true;
}

export function saveGitChangesOnly(workdir: string, value: boolean): void {
  try {
    const bag = loadBag();
    if (value) bag[workdir] = true;
    else delete bag[workdir];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(bag));
  } catch {
    // localStorage full / disabled — in-memory toggle still works this session.
  }
}
