import { DatePipe } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, inject, OnInit } from '@angular/core';
import { FormsModule, ReactiveFormsModule } from '@angular/forms';
import { ActivatedRoute } from '@angular/router';
import dayjs from 'dayjs';
import { NzButtonModule } from 'ng-zorro-antd/button';
import { NzDatePickerModule } from 'ng-zorro-antd/date-picker';
import { NzFormModule } from 'ng-zorro-antd/form';
import { NzIconModule } from 'ng-zorro-antd/icon';
import { UnredactRequests } from '../../../shared/unredact-requests/unredact-requests';
import { NzInputModule } from 'ng-zorro-antd/input';
import { NzInputNumberModule } from 'ng-zorro-antd/input-number';
import { NzMessageService } from 'ng-zorro-antd/message';
import { NzTableModule } from 'ng-zorro-antd/table';
import { NzTypographyModule } from 'ng-zorro-antd/typography';
import { finalize, Observable } from 'rxjs';
import { REQUESTS_FILTER } from '../../../core';
import {
  EntityRequest,
  EntityRequestViewModel,
  RequestDecisionResponse,
} from '../../../core/models';
import { SpinnerService } from '../../../core/services/spinner.service';
import { AdminHttp } from '../services/admin-http';

type RequestRow = EntityRequestViewModel & {
  isActive: boolean; // only decides whether to offer Revoke; the backend checks the grant itself
  revocationComment?: string;
};

@Component({
  selector: 'app-requests',
  templateUrl: './requests.html',
  imports: [
    ReactiveFormsModule,
    NzFormModule,
    NzInputModule,
    NzInputNumberModule,
    NzButtonModule,
    NzTableModule,
    DatePipe,
    NzTypographyModule,
    FormsModule,
    NzDatePickerModule,
    NzIconModule,
    UnredactRequests,
  ],
})
export class Requests implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly adminHttp = inject(AdminHttp);
  private readonly spinnerService = inject(SpinnerService);
  private readonly messageService = inject(NzMessageService);
  private readonly requestsFilter = inject(REQUESTS_FILTER, { optional: true }) ?? (() => true);
  requests!: RequestRow[];
  expandSet = new Set<string>();
  date: Date[] = [];

  get title() {
    return this.route.snapshot.data['title'];
  }

  get filters() {
    return this.route.snapshot.data['filters'];
  }

  ngOnInit(): void {
    const currentMonth = this.route.snapshot.data['requests'].currentMonth;
    this.requests = this.route.snapshot.data['requests'].items.map(this.mapItem);
    this.date = [new Date(currentMonth), new Date(currentMonth)];
  }

  onExpandChange(id: string, checked: boolean): void {
    if (checked) {
      this.expandSet.add(id);
    } else {
      this.expandSet.delete(id);
      const item = this.requests.find((x) => x.sk === id);
      if (item?.status === 'PENDING' && item?.comment) {
        item.comment = null;
      }

      item?.unredactRequests?.forEach((x) => (x.showDetails = false));
    }
  }

  expandAll() {
    this.requests.forEach((item: EntityRequestViewModel) => this.expandSet.add(item.sk));
  }

  collapseAll() {
    this.requests.forEach((req) => {
      this.onExpandChange(req.sk, false);
    });
  }

  onChange() {
    this.reload();
  }

  private reload(): void {
    this.spinnerService.setIsLoading(true);
    const requests = this.filters?.includes('dateRange')
      ? this.adminHttp.getAllRequests(this.date.map((x) => dayjs(x).format('YYYY-MM')))
      : this.adminHttp.getPendingRequests();
    requests.pipe(finalize(() => this.spinnerService.setIsLoading(false))).subscribe((r) => {
      this.requests = r.items.map(this.mapItem);
    });
  }

  approve(request: EntityRequest) {
    this.decide(request, this.adminHttp.approveRequest(request.pk, request.sk, request.comment));
  }

  reject(request: EntityRequest) {
    this.decide(
      request,
      this.adminHttp.rejectRequest(request.pk, request.sk, request.comment ?? ''),
    );
  }

  revoke(request: RequestRow) {
    const comment = request.revocationComment?.trim() ?? '';
    this.decide(request, this.adminHttp.revokeRequest(request.pk, request.sk, comment));
  }

  private decide(request: EntityRequest, decision: Observable<RequestDecisionResponse>): void {
    this.spinnerService.setIsLoading(true);
    decision.pipe(finalize(() => this.spinnerService.setIsLoading(false))).subscribe({
      next: (item) => {
        const idx = this.requests.findIndex((x) => x.pk === request.pk && x.sk === request.sk);
        if (idx >= 0) {
          this.requests[idx] = this.mapItem(item);
        }
        this.requests = this.requests.filter(this.requestsFilter);
      },
      error: (error: HttpErrorResponse) => {
        // Cancelled, decided, or expired since the list was loaded.
        if (error.status === 409) {
          this.messageService.warning('This request has changed meanwhile, so nothing was done.');
          this.reload();
        } else {
          this.messageService.error('The request could not be updated');
        }
      },
    });
  }

  mapItem(item: EntityRequest): RequestRow {
    const approvedAt = item.approvedBy?.find((x) => x.role === 'ADMIN')?.approvedAt;
    const approvedBy = item.approvedBy?.find((x) => x.role === 'ADMIN')?.username;

    return {
      ...item,
      unredactRequests: item.unredactRequests?.map((x) => ({ ...x, showDetails: false })),
      adminApprovedBy: approvedBy,
      adminApprovedAt: approvedAt,
      isActive:
        item.status === 'APPROVED' &&
        Boolean(approvedAt) &&
        dayjs().isBefore(dayjs(approvedAt).add(item.duration, 'hour')),
    };
  }
}
