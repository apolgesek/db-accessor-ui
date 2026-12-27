import { inject } from '@angular/core';
import { LocalStorageService } from './local-storage.service';

// The OIDC library's Web Lock for token renewals. The rest of the name is the key of its storage entry.
const LOCK_PREFIX = 'angular-auth-oidc-client-refresh-token-';
const ANNOUNCEMENT_PREFIX = 'token-renewal:';
// Only for a renewal that never arrives, as when another tab overwrote it. The tab then renews once more.
const DELIVERY_LIMIT_MS = 5_000;

// Identifies the stored tokens without revealing them.
interface TokenVersion {
  tokenId: string;
  expiresAt: number;
}

interface Announcement {
  key: string;
  from: TokenVersion;
  to: TokenVersion;
}

let withdrawAnnouncement: (() => void) | undefined;

// The browser can pass a lock to the next tab before it delivers what this tab stored. The library stores a renewal in
// several writes, so that tab could find the old tokens, or the new ones with the old expiry, and renew once more.
// Held locks, unlike storage, look the same to every tab at once. So a tab that renewed announces the renewal in the
// name of a second lock before it frees the first, and the next tab waits until that renewal has arrived. The library
// offers no hook for this, so its lock requests are wrapped.
export function awaitRenewalsOfOtherTabs(): void {
  const locks = navigator.locks;
  if (!locks) return;

  const storage = inject(LocalStorageService);
  const request = LockManager.prototype.request as (
    this: LockManager,
    name: string,
    ...rest: unknown[]
  ) => Promise<unknown>;

  // Held until this tab announces its next renewal, or closes. Shared, as two tabs can announce the same renewal: one
  // whose own renewal failed can find that of the other tab in storage by then.
  const announce = (announcement: Announcement) =>
    new Promise<void>((resolve, reject) => {
      const hold = () =>
        new Promise<void>((release) => {
          withdrawAnnouncement?.();
          withdrawAnnouncement = release;
          resolve();
        });
      const name = ANNOUNCEMENT_PREFIX + JSON.stringify(announcement);
      request.call(locks, name, { mode: 'shared' }, hold).catch(reject);
    });

  locks.request = ((name: string, ...rest: unknown[]) => {
    const [callback] = rest;
    if (!name.startsWith(LOCK_PREFIX) || typeof callback !== 'function') {
      return request.call(locks, name, ...rest);
    }

    const key = name.slice(LOCK_PREFIX.length);
    const storedVersion = () => versionOf(storage.read(key));
    return request.call(locks, name, async (lock: Lock | null) => {
      const announcements = await readAnnouncements(locks, key);
      await waitForStorage(key, () => !announcements.some((renewal) => isOnItsWay(renewal, storedVersion())));

      const from = storedVersion();
      try {
        return await callback(lock);
      } finally {
        const to = storedVersion();
        // Without the announcement the next tab can only renew once more.
        if (from && to && from.tokenId !== to.tokenId) await announce({ key, from, to }).catch(() => undefined);
      }
    });
  }) as LockManager['request'];
}

async function readAnnouncements(locks: LockManager, key: string): Promise<Announcement[]> {
  try {
    const { held = [] } = await locks.query();
    return held
      .filter(({ name }) => name?.startsWith(ANNOUNCEMENT_PREFIX))
      .map(({ name }): Announcement => JSON.parse(name!.slice(ANNOUNCEMENT_PREFIX.length)))
      .filter((announcement) => announcement.key === key);
  } catch {
    return [];
  }
}

// Any other version is a later renewal, a newer login, or a logout.
function isOnItsWay({ from, to }: Announcement, stored: TokenVersion | null): boolean {
  if (!stored) return false;
  return stored.tokenId === from.tokenId || (stored.tokenId === to.tokenId && stored.expiresAt !== to.expiresAt);
}

function waitForStorage(key: string, condition: () => boolean): Promise<void> {
  if (condition()) return Promise.resolve();

  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(limit);
      window.removeEventListener('storage', check);
      resolve();
    };
    const check = (event: StorageEvent) => {
      if ((event.key === key || event.key === null) && condition()) finish();
    };
    const limit = setTimeout(finish, DELIVERY_LIMIT_MS);
    window.addEventListener('storage', check);
  });
}

function versionOf(entry: string | null): TokenVersion | null {
  try {
    const { authzData, access_token_expires_at: expiresAt } = JSON.parse(entry ?? '{}');
    const payload = authzData.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    return { tokenId: JSON.parse(atob(payload)).jti, expiresAt };
  } catch {
    return null;
  }
}
