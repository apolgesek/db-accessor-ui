import { showValidationErrors } from '../../../core/form-validation';
import { Component, DestroyRef, ElementRef, inject, OnInit, ViewChild } from '@angular/core';
import {
  FormBuilder,
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import { NzFormModule } from 'ng-zorro-antd/form';
import { NzInputModule } from 'ng-zorro-antd/input';
import { NzInputNumberModule } from 'ng-zorro-antd/input-number';
import { catchError, distinctUntilChanged, finalize, map, merge, of, switchMap } from 'rxjs';
import { NzButtonModule } from 'ng-zorro-antd/button';
import { RequestHttp } from '../services/request-http';
import { SpinnerService } from '../../../core/services/spinner.service';
import { ActivatedRoute, Router } from '@angular/router';
import { NzTypographyModule } from 'ng-zorro-antd/typography';
import { NzSelectModule } from 'ng-zorro-antd/select';
import { accountRegionOptions, accountRegions } from '../../../core/account-regions';
import { KeyValuePipe, Location } from '@angular/common';
import { NzAlertModule } from 'ng-zorro-antd/alert';
import { AccountsHttp } from '../services/accounts-http';
import { invalidKeyMessage } from '../../../core/invalid-key';
import { isRulesetRequired, RULESET_REQUIRED_MESSAGE } from '../../../core/ruleset-required';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  AwsAccountsResponse,
  CreateEntityRequestPayload,
  DynamoDbTable,
} from '../../../core/models';

type RequestFormType = {
  duration: FormControl<number | null>;
  table: FormControl<string | null>;
  targetPk: FormControl<string | null>;
  targetSk: FormControl<string | null>;
  reason: FormControl<string | null>;
  issueKey: FormControl<string | null>;
  accountId: FormControl<string | null>;
  region: FormControl<string | null>;
};

// Navigation state with which another page opens the form filled in.
export type NewRequestState = { renewedRequest?: CreateEntityRequestPayload };

@Component({
  selector: 'app-new-request',
  imports: [
    ReactiveFormsModule,
    NzFormModule,
    NzInputModule,
    NzInputNumberModule,
    NzButtonModule,
    NzTypographyModule,
    NzSelectModule,
    KeyValuePipe,
    NzAlertModule,
  ],
  templateUrl: './new-request.html',
})
export class NewRequest implements OnInit {
  private readonly fb = inject(FormBuilder);
  private readonly requestHttp = inject(RequestHttp);
  private readonly accountsHttp = inject(AccountsHttp);
  private readonly spinnerService = inject(SpinnerService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly location = inject(Location);
  // Kept until its table can be selected, which takes the tables of its account and region.
  private renewedRequest: CreateEntityRequestPayload | null = null;
  form!: FormGroup<RequestFormType>;
  accountOptions: { value: string; label: string }[] = [];
  regionOptions: ReturnType<typeof accountRegionOptions> = {};
  tableLoadFailed = false;
  tables: DynamoDbTable[] = [];

  @ViewChild('ref') formElement!: ElementRef;

  get selectedTableHasSortKey(): boolean {
    const tableName = this.form?.controls.table.value;
    return !!this.tables.find((table) => table.name === tableName)?.sk;
  }

  ngOnInit(): void {
    this.form = this.fb.group<RequestFormType>({
      duration: this.fb.control<number | null>(null, {
        validators: [Validators.required, Validators.min(1), Validators.max(24)],
      }),
      table: this.fb.control({ value: '', disabled: true }, { validators: [Validators.required] }),
      targetPk: this.fb.control('', { validators: [Validators.required] }),
      targetSk: this.fb.control({ value: '', disabled: true }),
      reason: this.fb.control('', {
        validators: [Validators.required, Validators.maxLength(1024)],
      }),
      issueKey: this.fb.control('', {
        validators: [Validators.required, Validators.pattern(/^[A-Z][A-Z0-9_]*-\d+$/i)],
      }),
      accountId: this.fb.control('', {
        validators: [Validators.required, Validators.pattern(/^\d{12}$/)],
      }),
      region: this.fb.control('', { validators: [Validators.required] }),
    });

    const accountsData = (this.route.snapshot.data['accounts'] as AwsAccountsResponse).accounts;
    this.accountOptions = accountsData
      .map((account) => ({
        value: account.id,
        label: `${account.name} (${account.id})`,
      }))
      .sort((a, b) => a.label.localeCompare(b.label));

    const accountIdChanges = this.form.controls.accountId.valueChanges.pipe(distinctUntilChanged());
    const regionChanges = this.form.controls.region.valueChanges;

    accountIdChanges.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((accountId) => {
      this.regionOptions = accountRegionOptions(this.route.snapshot.data['accounts'], accountId);
      this.form.controls.region.setValue(null, { emitEvent: false });
    });

    merge(accountIdChanges, regionChanges)
      .pipe(
        map(() => [this.form.controls.accountId.value, this.form.controls.region.value] as const),
        distinctUntilChanged(([a, r], [nextA, nextR]) => a === nextA && r === nextR),
        switchMap(([account, region]) => {
          this.tableLoadFailed = false;
          this.form.controls.table.setValue(null);
          this.form.controls.table.disable();
          this.form.controls.targetPk.setValue(null);
          this.form.controls.targetSk.setValue(null);
          this.tables = [];

          if (
            account &&
            region &&
            accountRegions(this.route.snapshot.data['accounts'], account).some(
              (r) => r.code === region,
            )
          ) {
            this.spinnerService.setIsLoading(true);
            return this.accountsHttp.getConfiguredTables(account, region).pipe(
              finalize(() => {
                this.spinnerService.setIsLoading(false);
              }),
              catchError(() => {
                this.tableLoadFailed = true;
                return of(null);
              }),
            );
          }
          return of(null);
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((tables) => {
        if (tables) {
          this.tables = tables;
          this.form.controls.table.enable();
          this.fillInRenewedRecord();
        }
      });

    this.form.controls.table.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((v) => {
        const info = this.tables.find((t) => t.name === v);
        if (info?.sk) {
          this.form.controls.targetSk.enable();
          this.form.controls.targetSk.setValidators([Validators.required]);
        } else {
          this.form.controls.targetSk.setValue(null);
          this.form.controls.targetSk.clearValidators();
          this.form.controls.targetSk.disable();
        }
        this.form.controls.targetSk.updateValueAndValidity();
      });

    this.fillInRenewedRequest();
  }

  submit() {
    // Drops the refusal of the last attempt, so that the same request can be sent again once a ruleset exists.
    this.form.updateValueAndValidity({ emitEvent: false });
    if (this.form.invalid) {
      showValidationErrors(this.form);
      return;
    }

    this.spinnerService.setIsLoading(true);
    this.requestHttp
      .createRequest(this.createPayload())
      .pipe(
        finalize(() => {
          this.spinnerService.setIsLoading(false);
        }),
      )
      .subscribe({
        next: () => {
          this.router.navigate(['/my-requests/all']);
        },
        error: (err) => {
          const invalidKey = invalidKeyMessage(err);
          if (invalidKey) {
            this.form.setErrors({ invalidKey });
          } else if (err.status === 404) {
            this.form.setErrors({ notFound: 'Target entity not found' });
          } else if (isRulesetRequired(err)) {
            this.form.setErrors({ rulesetRequired: RULESET_REQUIRED_MESSAGE });
          }
        },
      });
  }

  private fillInRenewedRequest(): void {
    const renewed = (this.location.getState() as NewRequestState | null)?.renewedRequest;
    if (!renewed) return;

    this.renewedRequest = renewed;
    const { accountId, region, duration, reason, issueKey } = renewed;
    this.form.patchValue({ duration, reason, issueKey });
    // What is no longer available stays empty for the user to choose.
    if (!this.accountOptions.some((account) => account.value === accountId)) return;
    this.form.controls.accountId.setValue(accountId);
    if (!accountRegions(this.route.snapshot.data['accounts'], accountId).some((r) => r.code === region)) return;
    this.form.controls.region.setValue(region);
  }

  private fillInRenewedRecord(): void {
    const renewed = this.renewedRequest;
    const { accountId, region, table, targetPk, targetSk } = this.form.controls;
    if (!renewed || accountId.value !== renewed.accountId || region.value !== renewed.region) return;

    this.renewedRequest = null;
    if (!this.tables.some(({ name }) => name === renewed.table)) return;
    table.setValue(renewed.table);
    targetPk.setValue(renewed.targetPk);
    if (this.selectedTableHasSortKey) targetSk.setValue(renewed.targetSk ?? null);
  }

  private createPayload(): CreateEntityRequestPayload {
    const value = this.form.getRawValue();
    const payload: CreateEntityRequestPayload = {
      duration: value.duration ?? 0,
      table: value.table ?? '',
      targetPk: value.targetPk?.trim() ?? '',
      reason: value.reason?.trim() ?? '',
      issueKey: value.issueKey?.trim().toUpperCase() ?? '',
      accountId: value.accountId ?? '',
      region: value.region ?? '',
    };

    const targetSk = value.targetSk?.trim();
    if (targetSk) {
      payload.targetSk = targetSk;
    }

    return payload;
  }
}
