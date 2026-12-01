export interface LibraryItem {
  id: string;
  title: string;
  webPath: string;
  filePath: string;
  audioOnly: boolean;
  createdAt: number;
  /** Optional thumbnail if the plugin ever provides one. */
  thumbnail?: string;
  /** Optional duration in seconds. */
  duration?: number;
  /** File container/format, e.g. "MP4", "M4A", "WEBM". */
  format?: string;
  /** Video height in pixels (e.g. 1080), when known. */
  height?: number;
  /** Video width in pixels (e.g. 1920), when known. */
  width?: number;
}

const STORAGE_KEY = 'musicai.library.v1';

export function loadLibrary(): LibraryItem[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is LibraryItem =>
        item && typeof item.webPath === 'string' && typeof item.title === 'string'
    );
  } catch {
    return [];
  }
}

export function saveLibrary(items: LibraryItem[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  } catch {
    /* storage may be unavailable; ignore */
  }
}

export function addToLibrary(item: LibraryItem): LibraryItem[] {
  const items = loadLibrary();
  // De-dupe by webPath so re-downloading the same file doesn't duplicate.
  const next = [item, ...items.filter((i) => i.webPath !== item.webPath)];
  saveLibrary(next);
  return next;
}

export function removeFromLibrary(id: string): LibraryItem[] {
  const next = loadLibrary().filter((i) => i.id !== id);
  saveLibrary(next);
  return next;
}

export function makeId(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
