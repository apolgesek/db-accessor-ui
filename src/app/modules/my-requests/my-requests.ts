import { DatePipe } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { Component, inject, OnInit } from '@angular/core';
import { ReactiveFormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import dayjs from 'dayjs';
import relativeTime from 'dayjs/plugin/relativeTime';
import { finalize } from 'rxjs';
import { NzButtonModule } from 'ng-zorro-antd/button';
import { NzFormModule } from 'ng-zorro-antd/form';
import { NzGridModule } from 'ng-zorro-antd/grid';
import { NzIconDirective } from 'ng-zorro-antd/icon';
import { NzInputModule } from 'ng-zorro-antd/input';
import { NzInputNumberModule } from 'ng-zorro-antd/input-number';
import { NzMessageService } from 'ng-zorro-antd/message';
import { NzPopconfirmModule } from 'ng-zorro-antd/popconfirm';
import { NzTableModule } from 'ng-zorro-antd/table';
import { NzTypographyModule } from 'ng-zorro-antd/typography';
import { EntityRequestViewModel, UserEntityRequestsResponse } from '../../core/models';
import { SpinnerService } from '../../core/services/spinner.service';
import { UnredactRequests } from '../../shared/unredact-requests/unredact-requests';
import { NewRequestState } from './new-request/new-request';
import { RequestHttp } from './services/request-http';

dayjs.extend(relativeTime);

function base64urlEncode(str: string): string {
  const bytes = new TextEncoder().encode(str);

  let text = '';
  for (const b of bytes) text += String.fromCharCode(b);

  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

@Component({
  selector: 'app-my-requests',
  imports: [
    ReactiveFormsModule,
    NzFormModule,
    NzInputModule,
    NzInputNumberModule,
    NzButtonModule,
    NzPopconfirmModule,
    NzTableModule,
    DatePipe,
    NzTypographyModule,
    NzIconDirective,
    UnredactRequests,
    NzGridModule,
    RouterLink,
  ],
  templateUrl: './my-requests.html',
  styleUrls: ['./my-requests.scss'],
})
export class MyRequests implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly requestHttp = inject(RequestHttp);
  private readonly spinnerService = inject(SpinnerService);
  private readonly messageService = inject(NzMessageService);
  requests: {
    items: (EntityRequestViewModel & {
      isAvailable: boolean;
      urlId: string;
      progressPercent?: number;
      progressLabel?: string;
      isExpired?: boolean;
    })[];
  } = { items: [] };
  expandSet = new Set<string>();

  ngOnInit(): void {
    this.show(this.route.snapshot.data['requests']);
  }

  private show(response: UserEntityRequestsResponse): void {
    const items = response.items.map((item) => {
      const adminApprovedAt = item.approvedBy?.find((x) => x.role === 'ADMIN')?.approvedAt;
      const adminApprovedBy = item.approvedBy?.find((x) => x.role === 'ADMIN')?.username;
      // A revoked grant has an approval too, but no time left.
      const progress = this.buildProgress(
        item.duration,
        item.status === 'APPROVED' ? adminApprovedAt : undefined,
      );

      return {
        ...item,
        adminApprovedBy: adminApprovedBy,
        adminApprovedAt: adminApprovedAt,
        progressPercent: progress.percent,
        progressLabel: progress.label,
        isExpired: progress.isExpired,
        urlId: base64urlEncode(item.sk),
      };
    });
    this.requests = { items };
  }

  onExpandChange(id: string, checked: boolean): void {
    if (checked) {
      this.expandSet.add(id);
    } else {
      this.expandSet.delete(id);
      const item = this.requests.items.find((x) => x.sk === id);
      item?.unredactRequests?.forEach((x) => (x.showDetails = false));
    }
  }

  // An expired grant cannot be extended, so this starts a new request for the same record. Its details travel in the
  // navigation state, because record keys can be personal data and do not belong in a URL.
  renew(request: EntityRequestViewModel): void {
    const { duration, table, targetPk, targetSk, reason, issueKey, accountId, region } = request;
    const state: NewRequestState = {
      renewedRequest: { duration, table, targetPk, targetSk, reason, issueKey, accountId, region },
    };
    this.router.navigate(['/my-requests/new'], { state });
  }

  cancel(urlId: string): void {
    this.spinnerService.setIsLoading(true);
    this.requestHttp
      .cancel(urlId)
      .pipe(finalize(() => this.spinnerService.setIsLoading(false)))
      .subscribe({
        next: () => {
          this.messageService.success('Request cancelled');
          this.reload();
        },
        error: (error: HttpErrorResponse) => {
          if (error.status === 409) {
            this.messageService.warning(
              'This request is no longer pending, so it was not cancelled.',
            );
            this.reload();
          } else {
            this.messageService.error('Request could not be cancelled');
          }
        },
      });
  }

  private reload(): void {
    this.spinnerService.setIsLoading(true);
    this.requestHttp
      .getRequests()
      .pipe(finalize(() => this.spinnerService.setIsLoading(false)))
      .subscribe({
        next: (response) => this.show(response),
        error: () => this.messageService.error('Requests could not be loaded'),
      });
  }

  expandAll() {
    this.requests.items.forEach((item) => this.expandSet.add(item.sk));
  }

  collapseAll() {
    this.requests.items.forEach((item) => {
      this.onExpandChange(item.sk, false);
    });
  }

  private buildProgress(
    durationHours: number,
    approvedAt?: string,
  ): { percent: number; label: string; isExpired: boolean } {
    if (!approvedAt || !durationHours || durationHours <= 0) {
      return { percent: 0, label: 'N/A', isExpired: false };
    }

    const start = dayjs(approvedAt);
    const end = start.add(durationHours, 'hour');
    const totalMs = end.diff(start);
    const remainingMs = end.diff(dayjs());

    if (remainingMs <= 0) {
      return { percent: 100, label: 'Expired', isExpired: true };
    }

    const elapsedPercent = Math.min(100, Math.max(0, ((totalMs - remainingMs) / totalMs) * 100));

    const hours = Math.floor(remainingMs / (1000 * 60 * 60));
    const minutes = Math.floor((remainingMs % (1000 * 60 * 60)) / (1000 * 60));
    const pad = (n: number) => String(n).padStart(2, '0');
    const label = `${pad(hours)}h:${pad(minutes)}m`;

    return {
      percent: Math.round(elapsedPercent),
      label: label,
      isExpired: false,
    };
  }
}
