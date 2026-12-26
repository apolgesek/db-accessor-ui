import { HttpBackend, HttpClient } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { defer, map, Observable } from 'rxjs';
import { BASE_URL } from '../base-url';
import { ConfirmedSession, SessionSnapshot } from '../models';

// The longest an answer can be under way without having been held up, by a computer that slept for example.
const LONGEST_TRANSIT_MS = 10_000;

@Injectable({
  providedIn: 'root',
})
export class SessionHttp {
  private readonly http = inject(HttpClient);
  // Skips the interceptors, which would replace the given token with the one in shared storage.
  private readonly httpWithOwnToken = new HttpClient(inject(HttpBackend));
  private readonly baseUrl = inject(BASE_URL);

  // Establishes the browser login session for the current login, or returns it unchanged.
  establish(): Observable<ConfirmedSession> {
    return this.http
      .post<SessionSnapshot>(`${this.baseUrl}/session`, null)
      .pipe(withLocalDeadline());
  }

  // Reads the session without extending it.
  getStatus(): Observable<ConfirmedSession> {
    return this.http.get<SessionSnapshot>(`${this.baseUrl}/session`).pipe(withLocalDeadline());
  }

  // Reports qualifying activity; the backend extends the session only while it is still active.
  recordActivity(): Observable<ConfirmedSession> {
    return this.http
      .post<SessionSnapshot>(`${this.baseUrl}/session/activity`, null)
      .pipe(withLocalDeadline());
  }

  // Ends the session the access token belongs to, whatever login the browser holds by now.
  invalidate(accessToken: string): Observable<unknown> {
    return this.httpWithOwnToken.delete(`${this.baseUrl}/session`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
  }
}

// Only the difference between the two server times is used, so an offset between the server's clock and this browser's
// cancels out. It counts from the arrival of the answer, or from the request when the answer was held up: the time it
// waited is not time left.
function withLocalDeadline(): (request: Observable<SessionSnapshot>) => Observable<ConfirmedSession> {
  return (request) =>
    defer(() => {
      const sentAt = Date.now();
      return request.pipe(
        map((snapshot) => {
          const arrivedAt = Date.now();
          const countedFrom = arrivedAt - sentAt > LONGEST_TRANSIT_MS ? sentAt : arrivedAt;
          return { ...snapshot, localDeadline: countedFrom + (snapshot.idleExpiresAt - snapshot.serverNow) };
        }),
      );
    });
}
