import { DatePipe, KeyValuePipe } from '@angular/common';
import { Component, DestroyRef, inject, OnInit } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute } from '@angular/router';
import dayjs from 'dayjs';
import { NzAlertModule } from 'ng-zorro-antd/alert';
import { NzButtonModule } from 'ng-zorro-antd/button';
import { NzDatePickerModule } from 'ng-zorro-antd/date-picker';
import { NzIconModule } from 'ng-zorro-antd/icon';
import { NzInputModule } from 'ng-zorro-antd/input';
import { NzMessageService } from 'ng-zorro-antd/message';
import { NzSelectModule } from 'ng-zorro-antd/select';
import { NzTableModule } from 'ng-zorro-antd/table';
import { NzTypographyModule } from 'ng-zorro-antd/typography';
import { EMPTY, expand, finalize, map, Observable, of, reduce, Subscription, throwIfEmpty } from 'rxjs';
import { accountRegionOptions } from '../../../core/account-regions';
import {
  AuditEntry,
  AuditLogFilter,
  AuditLogPage,
  AwsAccountsResponse,
  DynamoDbTable,
} from '../../../core/models';
import { AccountsHttp } from '../../my-requests/services/accounts-http';
import { AdminHttp } from '../services/admin-http';
import { describeRecordFound, NOT_RECORDED, toAuditLogCsv } from './audit-log-csv';

const DEFAULT_DAYS = 30;
const MAX_DAYS = 366;
const PAGE_SIZE = 50;
const EXPORT_PAGE_SIZE = 100;
const MAX_EXPORTED_ENTRIES = 10_000;

@Component({
  selector: 'app-audit-log',
  imports: [
    FormsModule,
    DatePipe,
    KeyValuePipe,
    NzAlertModule,
    NzButtonModule,
    NzDatePickerModule,
    NzIconModule,
    NzInputModule,
    NzSelectModule,
    NzTableModule,
    NzTypographyModule,
  ],
  templateUrl: './audit-log.html',
  styleUrl: './audit-log.scss',
})
export class AuditLog implements OnInit {
  private readonly accounts = inject(ActivatedRoute).snapshot.data['accounts'] as AwsAccountsResponse;
  private readonly adminHttp = inject(AdminHttp);
  private readonly accountsHttp = inject(AccountsHttp);
  private readonly messageService = inject(NzMessageService);
  private readonly destroyRef = inject(DestroyRef);
  private entriesRequest?: Subscription;
  private tablesRequest?: Subscription;

  protected readonly NOT_RECORDED = NOT_RECORDED;
  protected readonly MAX_DAYS = MAX_DAYS;
  protected readonly describeRecordFound = describeRecordFound;

  accountOptions: { value: string; label: string }[] = [];
  regionOptions: ReturnType<typeof accountRegionOptions> = {};
  tables: DynamoDbTable[] = [];
  isLoadingTables = false;

  // The picked calendar days are sent as they are and mean days in UTC.
  dates: Date[] = lastDaysInUtc(DEFAULT_DAYS);
  selectedUser = '';
  selectedAccount: string | null = null;
  selectedRegion: string | null = null;
  selectedTable: string | null = null;

  entries: AuditEntry[] = [];
  nextCursor?: string;
  isLoading = false;
  isExporting = false;
  hasFailed = false;
  expandSet = new Set<string>();

  get isPeriodTooLong(): boolean {
    return dayjs(this.dates[1]).startOf('day').diff(dayjs(this.dates[0]).startOf('day'), 'day') >= MAX_DAYS;
  }

  ngOnInit(): void {
    this.accountOptions = this.accounts.accounts
      .map((a) => ({ value: a.id, label: `${a.name} (${a.id})` }))
      .sort((a, b) => a.label.localeCompare(b.label));
    this.reload();
  }

  onUserChange(value: string): void {
    this.selectedUser = value.trim();
    this.reload();
  }

  onAccountChange(value: string | null): void {
    this.selectedAccount = value;
    this.regionOptions = accountRegionOptions(this.accounts, value);
    this.onRegionChange(null);
  }

  onRegionChange(value: string | null): void {
    this.selectedRegion = value;
    this.selectedTable = null;
    this.loadTables();
    this.reload();
  }

  reload(): void {
    this.entriesRequest?.unsubscribe();
    this.entries = [];
    this.nextCursor = undefined;
    this.hasFailed = false;
    this.expandSet.clear();

    if (!this.isPeriodTooLong) this.loadMore();
  }

  loadMore(): void {
    this.isLoading = true;
    this.hasFailed = false;
    this.entriesRequest = this.adminHttp
      .getAuditLog(this.getFilter(), PAGE_SIZE, this.nextCursor)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => (this.isLoading = false)),
      )
      .subscribe({
        next: ({ items, nextCursor }) => {
          this.entries = [...this.entries, ...items];
          this.nextCursor = nextCursor;
        },
        error: () => (this.hasFailed = true),
      });
  }

  exportCsv(): void {
    const filter = this.getFilter();
    this.isExporting = true;
    this.loadRemaining({ items: this.entries, nextCursor: this.nextCursor }, filter)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => (this.isExporting = false)),
      )
      .subscribe({
        next: ({ items, nextCursor }) => {
          const exported = items.slice(0, MAX_EXPORTED_ENTRIES);
          download(toAuditLogCsv(exported), `audit-log_${filter.startDate}_${filter.endDate}.csv`);
          if (nextCursor || items.length > exported.length) {
            this.messageService.warning(
              `The file has only the newest ${MAX_EXPORTED_ENTRIES.toLocaleString('en')} entries. Export shorter periods to get the others.`,
              { nzDuration: 10_000 },
            );
          }
        },
        error: () =>
          this.messageService.error('The audit log could not be exported, so no file was saved. Try again.'),
      });
  }

  getKey(entry: AuditEntry): string {
    return `${entry.createdAt}#${entry.userId}`;
  }

  onExpandChange(entry: AuditEntry, checked: boolean): void {
    if (checked) {
      this.expandSet.add(this.getKey(entry));
    } else {
      this.expandSet.delete(this.getKey(entry));
    }
  }

  expandAll(): void {
    this.entries.forEach((entry) => this.expandSet.add(this.getKey(entry)));
  }

  collapseAll(): void {
    this.expandSet.clear();
  }

  // Emits the given page together with all that follow it, up to the limit of an export.
  private loadRemaining(loaded: AuditLogPage, filter: AuditLogFilter): Observable<AuditLogPage> {
    let count = loaded.items.length;
    return of(loaded).pipe(
      expand(({ nextCursor }) => {
        if (!nextCursor || count >= MAX_EXPORTED_ENTRIES) return EMPTY;

        return this.adminHttp.getAuditLog(filter, EXPORT_PAGE_SIZE, nextCursor).pipe(
          throwIfEmpty(), // a request ends without an answer when the session ends, and the file would be incomplete
          map((page) => {
            count += page.items.length;
            return page;
          }),
        );
      }),
      reduce((all, page) => ({ items: all.items.concat(page.items), nextCursor: page.nextCursor })),
    );
  }

  private loadTables(): void {
    this.tablesRequest?.unsubscribe();
    this.tables = [];
    if (!this.selectedAccount || !this.selectedRegion) return;

    this.isLoadingTables = true;
    this.tablesRequest = this.accountsHttp
      .getTables(this.selectedAccount, this.selectedRegion)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => (this.isLoadingTables = false)),
      )
      .subscribe({
        next: (tables) => (this.tables = tables),
        error: () => this.messageService.error('Tables could not be loaded'),
      });
  }

  private getFilter(): AuditLogFilter {
    const [startDate, endDate] = this.dates.map((date) => dayjs(date).format('YYYY-MM-DD'));
    return {
      startDate,
      endDate,
      userId: this.selectedUser || undefined,
      accountId: this.selectedAccount ?? undefined,
      region: this.selectedRegion ?? undefined,
      table: this.selectedTable ?? undefined,
    };
  }
}

// Local dates with the calendar days of UTC, because the picker shows local dates.
function lastDaysInUtc(days: number): Date[] {
  const today = dayjs(new Date().toISOString().slice(0, 10));
  return [today.subtract(days - 1, 'day').toDate(), today.toDate()];
}

function download(csv: string, fileName: string): void {
  const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
}
