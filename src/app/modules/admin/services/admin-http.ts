import { inject, Injectable } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable } from 'rxjs';
import { BASE_URL } from '../../../core';
import {
  ActiveRulesetResponse,
  AuditLogFilter,
  AuditLogPage,
  ConfiguredDynamoDbTable,
  CreateConfiguredDynamoDbTablePayload,
  CreateRulesetRequestPayload,
  EntityRequest,
  EntityRequestsResponse,
  RequestDecisionResponse,
  PiiSuggestionsResponse,
  UpdatePiiDetectionPayload,
  UpdatePiiDetectionResponse,
} from '../../../core/models';

@Injectable({
  providedIn: 'root',
})
export class AdminHttp {
  private readonly http = inject(HttpClient);
  private readonly baseUrl = inject(BASE_URL);

  createRulesetRequest(request: CreateRulesetRequestPayload): Observable<{ id: string }> {
    return this.http.post<{ id: string }>(`${this.baseUrl}/admin/create-ruleset`, request);
  }

  getAllRequests(dates?: string[]): Observable<EntityRequestsResponse> {
    const options = dates
      ? { params: new HttpParams().set('startDate', dates[0]).set('endDate', dates[1]) }
      : {};

    return this.http.get<EntityRequestsResponse>(`${this.baseUrl}/admin/request`, options);
  }

  getPendingRequests(): Observable<EntityRequestsResponse> {
    const options = { params: new HttpParams().set('status', 'PENDING') };
    return this.http.get<EntityRequestsResponse>(`${this.baseUrl}/admin/request`, options);
  }

  approveRequest(
    pk: EntityRequest['pk'],
    sk: EntityRequest['sk'],
    comment?: string | null,
  ): Observable<RequestDecisionResponse> {
    return this.http.put<RequestDecisionResponse>(`${this.baseUrl}/admin/approve-request`, {
      pk,
      sk,
      comment,
    });
  }

  rejectRequest(
    pk: EntityRequest['pk'],
    sk: EntityRequest['sk'],
    comment: string,
  ): Observable<RequestDecisionResponse> {
    return this.http.put<RequestDecisionResponse>(`${this.baseUrl}/admin/reject-request`, {
      pk,
      sk,
      comment,
    });
  }

  revokeRequest(
    pk: EntityRequest['pk'],
    sk: EntityRequest['sk'],
    comment: string,
  ): Observable<RequestDecisionResponse> {
    return this.http.put<RequestDecisionResponse>(`${this.baseUrl}/admin/revoke-request`, {
      pk,
      sk,
      comment,
    });
  }

  getAuditLog(filter: AuditLogFilter, limit: number, cursor?: string): Observable<AuditLogPage> {
    let params = new HttpParams().set('limit', limit);
    for (const [name, value] of Object.entries({ ...filter, cursor })) {
      if (value !== undefined) params = params.set(name, value);
    }
    return this.http.get<AuditLogPage>(`${this.baseUrl}/admin/audit-log`, { params });
  }

  getActiveRuleset(
    accountId: string,
    region: string,
    table: string,
  ): Observable<ActiveRulesetResponse> {
    const params = new HttpParams()
      .set('accountId', accountId)
      .set('region', region)
      .set('table', table);
    return this.http.get<ActiveRulesetResponse>(`${this.baseUrl}/admin/ruleset`, { params });
  }

  // `updatedAt` is that of the rulesets on which the decision was made. The backend refuses with 409 if any ruleset of
  // the table changed since then.
  deleteRuleset(
    { accountId, region, table }: Pick<ActiveRulesetResponse, 'accountId' | 'region' | 'table'>,
    scopeKey: string,
    updatedAt: string,
  ): Observable<{ deleted: boolean }> {
    const params = new HttpParams()
      .set('accountId', accountId)
      .set('region', region)
      .set('table', table)
      .set('scopeKey', scopeKey)
      .set('updatedAt', updatedAt);
    return this.http.delete<{ deleted: boolean }>(`${this.baseUrl}/admin/ruleset`, { params });
  }

  createConfiguredTable(
    payload: CreateConfiguredDynamoDbTablePayload,
  ): Observable<ConfiguredDynamoDbTable> {
    return this.http.post<ConfiguredDynamoDbTable>(
      `${this.baseUrl}/admin/configured-tables`,
      payload,
    );
  }

  deleteConfiguredTable(accountId: string, region: string, table: string): Observable<{ deleted: boolean }> {
    const params = new HttpParams().set('accountId', accountId).set('region', region).set('table', table);
    return this.http.delete<{ deleted: boolean }>(`${this.baseUrl}/admin/configured-tables`, {
      params,
    });
  }

  updatePiiDetection(payload: UpdatePiiDetectionPayload): Observable<UpdatePiiDetectionResponse> {
    return this.http.put<UpdatePiiDetectionResponse>(
      `${this.baseUrl}/admin/configured-tables/pii-detection`,
      payload,
    );
  }

  getPiiSuggestions(accountId: string, region: string, table: string): Observable<PiiSuggestionsResponse> {
    const params = new HttpParams().set('accountId', accountId).set('region', region).set('table', table);
    return this.http.get<PiiSuggestionsResponse>(
      `${this.baseUrl}/admin/configured-tables/pii-suggestions`,
      { params },
    );
  }
}
