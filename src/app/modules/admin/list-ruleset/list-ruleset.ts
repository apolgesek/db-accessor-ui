import { HttpErrorResponse } from '@angular/common/http';
import { DatePipe, KeyValuePipe } from '@angular/common';
import { Component, DestroyRef, inject, OnInit, TemplateRef, ViewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { accountRegionOptions, accountRegions } from '../../../core/account-regions';
import { finalize, Subscription } from 'rxjs';
import { NzAlertModule } from 'ng-zorro-antd/alert';
import { NzMessageService } from 'ng-zorro-antd/message';
import { NzBreadCrumbModule } from 'ng-zorro-antd/breadcrumb';
import { NzButtonModule } from 'ng-zorro-antd/button';
import { NzDatePickerModule } from 'ng-zorro-antd/date-picker';
import { NzIconModule } from 'ng-zorro-antd/icon';
import { NzModalModule, NzModalService } from 'ng-zorro-antd/modal';
import { NzSelectModule } from 'ng-zorro-antd/select';
import { NzTableModule } from 'ng-zorro-antd/table';
import { NzTypographyModule } from 'ng-zorro-antd/typography';
import {
  ActiveRulesetResponse,
  ActiveRulesetScope,
  AwsAccountsResponse,
  DynamoDbTable,
  isWholeTableScope,
} from '../../../core/models';
import { SpinnerService } from '../../../core/services/spinner.service';
import { AccountsHttp } from '../../my-requests/services/accounts-http';
import { describeScope, RemovalImpact, removalImpact } from '../ruleset-scope';
import { AdminHttp } from '../services/admin-http';

type ScopeRow = {
  scopeKey: string;
  targetPk: string;
  pkOperator?: 'BEGINS_WITH' | 'EQUALS';
  targetSk?: string;
  skOperator?: 'BEGINS_WITH' | 'EQUALS';
  paths: string[];
  updatedAt: string;
};

@Component({
  selector: 'app-list-ruleset',
  imports: [
    FormsModule,
    DatePipe,
    KeyValuePipe,
    RouterLink,
    NzAlertModule,
    NzBreadCrumbModule,
    NzButtonModule,
    NzDatePickerModule,
    NzIconModule,
    NzModalModule,
    NzSelectModule,
    NzTableModule,
    NzTypographyModule,
  ],
  templateUrl: './list-ruleset.html',
})
export class ListRuleset implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly adminHttp = inject(AdminHttp);
  private readonly accountsHttp = inject(AccountsHttp);
  private readonly spinnerService = inject(SpinnerService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly messageService = inject(NzMessageService);
  private readonly modalService = inject(NzModalService);
  private tablesRequest?: Subscription;
  private scopesRequest?: Subscription;

  protected readonly isWholeTableScope = isWholeTableScope;

  accountOptions: { value: string; label: string }[] = [];
  regionOptions: ReturnType<typeof accountRegionOptions> = {};
  tables: DynamoDbTable[] = [];
  tableSelectDisabled = true;

  selectedAccount: string | null = null;
  selectedRegion: string | null = null;
  selectedTable: string | null = null;

  // Null until the rulesets of the selected table are loaded.
  private loadedRulesets: ActiveRulesetResponse | null = null;
  private allScopes: ScopeRow[] = [];
  filteredScopes: ScopeRow[] = [];
  expandSet = new Set<string>();

  // Shown by the confirmation of a removal.
  removal: (RemovalImpact & { scope: string; table: string }) | null = null;
  @ViewChild('removalContent') private removalContent!: TemplateRef<void>;

  ngOnInit(): void {
    const data = this.route.snapshot.data['accounts'] as AwsAccountsResponse;

    this.accountOptions = data.accounts
      .map((a) => ({ value: a.id, label: `${a.name} (${a.id})` }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }

  onAccountChange(value: string | null): void {
    this.selectedAccount = value;
    this.regionOptions = accountRegionOptions(this.route.snapshot.data['accounts'], value);
    this.selectedRegion = null;
    this.onAccountOrRegionChange();
  }

  onRegionChange(value: string | null): void {
    this.selectedRegion = value;
    this.onAccountOrRegionChange();
  }

  onTableChange(value: string | null): void {
    this.scopesRequest?.unsubscribe();
    this.selectedTable = value;
    this.clearScopes();

    if (value && this.selectedAccount && this.selectedRegion) {
      this.spinnerService.setIsLoading(true);
      this.scopesRequest = this.adminHttp
        .getActiveRuleset(this.selectedAccount, this.selectedRegion, value)
        .pipe(
          takeUntilDestroyed(this.destroyRef),
          finalize(() => this.spinnerService.setIsLoading(false)),
        )
        .subscribe((res) => {
          this.loadedRulesets = res;
          this.allScopes = Object.entries(res.activeRulesets).map(
            ([scopeKey, scope]: [string, ActiveRulesetScope]) => ({
              scopeKey,
              targetPk: scope.targetPk,
              pkOperator: scope.pkOperator,
              targetSk: scope.targetSk,
              skOperator: scope.skOperator,
              paths: scope.ruleset.map((r) => r.path),
              updatedAt: scope.updatedAt,
            }),
          );
          this.filteredScopes = this.allScopes;
        });
    }
  }

  private onAccountOrRegionChange(): void {
    this.tablesRequest?.unsubscribe();
    this.scopesRequest?.unsubscribe();
    this.selectedTable = null;
    this.tables = [];
    this.tableSelectDisabled = true;
    this.clearScopes();

    if (
      this.selectedAccount &&
      this.selectedRegion &&
      accountRegions(this.route.snapshot.data['accounts'], this.selectedAccount).some(
        (r) => r.code === this.selectedRegion,
      )
    ) {
      this.spinnerService.setIsLoading(true);
      this.tablesRequest = this.accountsHttp
        .getTables(this.selectedAccount, this.selectedRegion)
        .pipe(
          takeUntilDestroyed(this.destroyRef),
          finalize(() => this.spinnerService.setIsLoading(false)),
        )
        .subscribe({
          next: (tables) => {
            this.tables = tables;
            this.tableSelectDisabled = false;
          },
          error: () => this.messageService.error('Tables could not be loaded'),
        });
    }
  }

  private clearScopes(): void {
    this.loadedRulesets = null;
    this.allScopes = [];
    this.filteredScopes = [];
    this.expandSet.clear();
  }

  onExpandChange(scopeKey: string, checked: boolean): void {
    if (checked) {
      this.expandSet.add(scopeKey);
    } else {
      this.expandSet.delete(scopeKey);
    }
  }

  expandAll(): void {
    this.filteredScopes.forEach((row) => this.expandSet.add(row.scopeKey));
  }

  collapseAll(): void {
    this.expandSet.clear();
  }

  onEdit(row: ScopeRow): void {
    if (!this.selectedAccount || !this.selectedRegion || !this.selectedTable) {
      return;
    }

    const rulesetKey = [
      this.selectedAccount,
      this.selectedRegion,
      this.selectedTable,
      row.scopeKey,
    ].join('#');

    this.router.navigate(['/admin/configuration/update-ruleset', this.toBase64Url(rulesetKey)]);
  }

  onRemove(row: ScopeRow): void {
    const rulesets = this.loadedRulesets;
    if (!rulesets) return;

    const others = this.allScopes.filter(({ scopeKey }) => scopeKey !== row.scopeKey);
    this.removal = { ...removalImpact(row, others), scope: describeScope(row), table: rulesets.table };
    this.modalService.confirm({
      nzTitle: 'Remove this ruleset?',
      nzContent: this.removalContent,
      nzOkText: 'Remove',
      nzOkDanger: true,
      nzOnOk: () => this.remove(row.scopeKey, rulesets),
    });
  }

  private remove(scopeKey: string, rulesets: ActiveRulesetResponse): void {
    this.spinnerService.setIsLoading(true);
    this.adminHttp
      .deleteRuleset(rulesets, scopeKey, rulesets.updatedAt ?? '')
      .pipe(finalize(() => this.spinnerService.setIsLoading(false)))
      .subscribe({
        next: () => {
          this.messageService.success('Ruleset removed');
          this.onTableChange(this.selectedTable);
        },
        error: (error: HttpErrorResponse) => {
          // The confirmation may no longer be true for the current rulesets, so the user decides again.
          if (error.status === 404 || error.status === 409) {
            this.messageService.warning(
              'Nothing was removed, because the rulesets of this table have changed. Check them and try again.',
            );
            this.onTableChange(this.selectedTable);
          } else {
            this.messageService.error('Ruleset could not be removed');
          }
        },
      });
  }

  private toBase64Url(value: string): string {
    const bytes = new TextEncoder().encode(value);
    const binary = Array.from(bytes, (byte) => String.fromCharCode(byte)).join('');

    return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
}
