import { DOCUMENT, inject, Injectable } from '@angular/core';
import { EMPTY, filter, fromEvent, map, Observable } from 'rxjs';
import { SHARED_ENDINGS, SharedEnding, SharedSession } from '../models';
import { SHARED_STORAGE } from '../shared-storage';
import { ConfigService } from './config.service';

// The record through which the tabs of one browser act as one session. It is advisory: writes are not atomic, so
// tabs order what they read by session ID and revision, and the backend still decides whether a session is active.
@Injectable({
  providedIn: 'root',
})
export class SharedSessionService {
  private readonly storage = inject(SHARED_STORAGE);
  private readonly configService = inject(ConfigService);
  private readonly window = inject(DOCUMENT).defaultView;

  // Emits when another tab changed the record; a tab gets no event for its own writes. Read the record instead of
  // the event, which can be older than what is stored by the time it arrives. A null key means a cleared storage.
  readonly changedElsewhere: Observable<void> = this.window
    ? fromEvent<StorageEvent>(this.window, 'storage').pipe(
        filter(({ key }) => key === null || key === this.storageKey()),
        map(() => undefined),
      )
    : EMPTY;

  isAvailable(): boolean {
    if (!this.storage) return false;

    const probeKey = `${this.configService.storagePrefix()}:session-storage-probe`;
    try {
      this.storage.setItem(probeKey, '1');
      this.storage.removeItem(probeKey);
      return true;
    } catch {
      return false;
    }
  }

  // Null when there is no usable record: missing, malformed, or unreadable.
  read(): SharedSession | null {
    try {
      const stored: unknown = JSON.parse(this.storage?.getItem(this.storageKey()) ?? 'null');
      return isSharedSession(stored) ? stored : null;
    } catch {
      return null;
    }
  }

  // Returns whether the other tabs can see the record.
  write(session: SharedSession): boolean {
    if (!this.storage) return false;

    try {
      this.storage.setItem(this.storageKey(), JSON.stringify(session));
      return true;
    } catch {
      return false;
    }
  }

  private storageKey(): string {
    return `${this.configService.storagePrefix()}:session`;
  }
}

function isSharedSession(value: unknown): value is SharedSession {
  if (typeof value !== 'object' || value === null) return false;

  const { sessionId, localDeadline, revision, ended } = value as Record<string, unknown>;
  if (typeof sessionId !== 'string') return false;

  return ended === undefined
    ? Number.isFinite(localDeadline) && Number.isFinite(revision)
    : SHARED_ENDINGS.includes(ended as SharedEnding);
}
