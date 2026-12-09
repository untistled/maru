export interface SnapshotStamp {
  at: string;
  device: string;
}

const STORAGE_KEY = 'maru.snapshot.stamps';

/**
 * Promotion/restore snapshots are replacements. Stamping them keeps two
 * offline devices from swapping snapshots forever: both converge on the
 * newest (at, device) pair.
 */
export function isNewerStamp(candidate: SnapshotStamp, current?: SnapshotStamp): boolean {
  if (!current) {
    return true;
  }

  if (candidate.at !== current.at) {
    return candidate.at > current.at;
  }

  return candidate.device > current.device;
}

export function loadSnapshotStamps(): Map<string, SnapshotStamp> {
  const stamps = new Map<string, SnapshotStamp>();

  if (typeof localStorage === 'undefined') {
    return stamps;
  }

  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') as Record<
      string,
      SnapshotStamp
    >;

    for (const [doc, stamp] of Object.entries(parsed)) {
      if (stamp && typeof stamp.at === 'string' && typeof stamp.device === 'string') {
        stamps.set(doc, stamp);
      }
    }
  } catch {
    // Corrupted stamps only affect replacement ordering; start fresh.
  }

  return stamps;
}

export function saveSnapshotStamps(stamps: Map<string, SnapshotStamp>): void {
  if (typeof localStorage === 'undefined') {
    return;
  }

  const value: Record<string, SnapshotStamp> = {};

  for (const [doc, stamp] of stamps) {
    value[doc] = stamp;
  }

  localStorage.setItem(STORAGE_KEY, JSON.stringify(value));
}
