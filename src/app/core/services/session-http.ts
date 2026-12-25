import { HttpClient } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { map, Observable } from 'rxjs';
import { BASE_URL } from '../base-url';
import { ConfirmedSession, SessionSnapshot } from '../models';

@Injectable({
  providedIn: 'root',
})
export class SessionHttp {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = inject(BASE_URL);

  // Establishes the browser login session for the current login, or returns it unchanged.
  establish(): Observable<ConfirmedSession> {
    return this.http
      .post<SessionSnapshot>(`${this.baseUrl}/session`, null)
      .pipe(map(withLocalDeadline));
  }

  // Reads the session without extending it.
  getStatus(): Observable<ConfirmedSession> {
    return this.http.get<SessionSnapshot>(`${this.baseUrl}/session`).pipe(map(withLocalDeadline));
  }

  // Reports qualifying activity; the backend extends the session only while it is still active.
  recordActivity(): Observable<ConfirmedSession> {
    return this.http
      .post<SessionSnapshot>(`${this.baseUrl}/session/activity`, null)
      .pipe(map(withLocalDeadline));
  }
}

// Runs when the response arrives. Only the difference between the two server times is used, so an offset
// between the server's clock and this browser's cancels out.
function withLocalDeadline(snapshot: SessionSnapshot): ConfirmedSession {
  return { ...snapshot, localDeadline: Date.now() + (snapshot.idleExpiresAt - snapshot.serverNow) };
}
