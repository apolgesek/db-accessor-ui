import { showValidationErrors } from '../../../core/form-validation';
import { KeyValuePipe } from '@angular/common';
import { Component, DestroyRef, inject, OnInit } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  FormArray,
  FormBuilder,
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { catchError, distinctUntilChanged, finalize, map, merge, of, switchMap } from 'rxjs';
import { invalidKeyMessage } from '../../../core/invalid-key';
import { accountRegionOptions, accountRegions } from '../../../core/account-regions';
import { NzAlertModule } from 'ng-zorro-antd/alert';
import { NzBreadCrumbModule } from 'ng-zorro-antd/breadcrumb';
import { NzButtonModule } from 'ng-zorro-antd/button';
import { NzCheckboxModule } from 'ng-zorro-antd/checkbox';
import { NzFormModule } from 'ng-zorro-antd/form';
import { NzInputModule } from 'ng-zorro-antd/input';
import { NzModalModule, NzModalService } from 'ng-zorro-antd/modal';
import { NzSelectModule } from 'ng-zorro-antd/select';
import { NzTypographyModule } from 'ng-zorro-antd/typography';
import {
  ActiveRulesetResponse,
  ActiveRulesetScope,
  AwsAccountsResponse,
  CreateRulesetRequestPayload,
  DynamoDbTable,
  isWholeTableScope,
  RulesetOperator,
} from '../../../core/models';
import { SpinnerService } from '../../../core/services/spinner.service';
import { AccountsHttp } from '../../my-requests/services/accounts-http';
import { describeScope, ScopeKeys } from '../ruleset-scope';
import { AdminHttp } from '../services/admin-http';
import { NzIconDirective } from 'ng-zorro-antd/icon';
import { PiiSuggestions } from './pii-suggestions';

type RulesetRuleFormType = {
  path: FormControl<string | null>;
};

type RulesetFormType = {
  table: FormControl<string | null>;
  wholeTable: FormControl<boolean | null>;
  targetPk: FormControl<string | null>;
  pkOperator: FormControl<RulesetOperator | null>;
  targetSk: FormControl<string | null>;
  skOperator: FormControl<RulesetOperator | null>;
  accountId: FormControl<string | null>;
  region: FormControl<string | null>;
  noSensitiveFields: FormControl<boolean | null>;
  ruleset: FormArray<FormGroup<RulesetRuleFormType>>; // empty while `noSensitiveFields` is checked
  version: FormControl<number | null>;
};

type DecodedRulesetId = {
  accountId: string;
  region: string;
  table: string;
  scopeKey: string;
};

@Component({
  selector: 'app-new-ruleset',
  imports: [
    ReactiveFormsModule,
    NzFormModule,
    NzInputModule,
    NzButtonModule,
    NzCheckboxModule,
    NzModalModule,
    NzTypographyModule,
    NzSelectModule,
    KeyValuePipe,
    NzAlertModule,
    NzIconDirective,
    NzBreadCrumbModule,
    RouterLink,
    PiiSuggestions,
  ],
  templateUrl: './new-ruleset.html',
})
export class NewRuleset implements OnInit {
  private readonly fb = inject(FormBuilder);
  private readonly adminHttp = inject(AdminHttp);
  private readonly accountsHttp = inject(AccountsHttp);
  private readonly spinnerService = inject(SpinnerService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly modalService = inject(NzModalService);
  form!: FormGroup<RulesetFormType>;
  accountOptions: { value: string; label: string }[] = [];
  regionOptions: ReturnType<typeof accountRegionOptions> = {};
  tableLoadFailed = false;
  tables: DynamoDbTable[] = [];
  operatorOptions: { label: string; value: RulesetOperator }[] = [
    { label: 'Begins with', value: 'BEGINS_WITH' },
    { label: 'Equals', value: 'EQUALS' },
  ];
  activeRuleset: ActiveRulesetResponse | null = null;
  matchingScope: ActiveRulesetScope | null = null;
  isEditMode = false;
  saveError: string | null = null;
  // The paths to bring back when `noSensitiveFields` is unchecked.
  private replacedPaths: string[] = [];

  get rulesetControls() {
    return this.form.controls.ruleset.controls;
  }

  get rulePaths(): string[] {
    return this.form.controls.ruleset.getRawValue().map((rule) => rule.path ?? '');
  }

  addSuggestedPaths(paths: string[]): void {
    const ruleset = this.form.controls.ruleset;
    if (ruleset.disabled) return;
    const existing = new Set(this.rulePaths.map((path) => path.trim()));
    const additions = [...new Set(paths)].filter((path) => !existing.has(path));
    if (!additions.length) return;

    if (ruleset.length === 1 && ruleset.at(0).pristine && !this.rulePaths[0].trim()) {
      ruleset.removeAt(0);
    }
    this.pushRules(additions);
    ruleset.markAsDirty();
  }

  get pageTitle(): string {
    return this.isEditMode ? 'Update ruleset' : 'Add ruleset';
  }

  get submitLabel(): string {
    return this.isEditMode ? 'Update' : 'Submit';
  }

  ngOnInit(): void {
    this.isEditMode = this.route.snapshot.paramMap.has('id');

    this.form = this.fb.group<RulesetFormType>({
      table: this.fb.control({ value: '', disabled: true }, { validators: [Validators.required] }),
      wholeTable: this.fb.control(false),
      targetPk: this.fb.control('', { validators: [Validators.required] }),
      pkOperator: this.fb.control<RulesetOperator | null>(null, {
        validators: [Validators.required],
      }),
      targetSk: this.fb.control({ value: '', disabled: true }),
      skOperator: this.fb.control<RulesetOperator | null>({ value: null, disabled: true }),
      accountId: this.fb.control('', {
        validators: [Validators.required, Validators.pattern(/^\d{12}$/)],
      }),
      region: this.fb.control('', { validators: [Validators.required] }),
      noSensitiveFields: this.fb.control(false),
      ruleset: this.fb.array([this.createRuleForm()]),
      version: this.fb.control(null),
    });

    if (this.isEditMode) {
      this.lockRules(true);
    }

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
      if (!this.isEditMode) this.form.controls.region.setValue(null, { emitEvent: false });
    });

    merge(accountIdChanges, regionChanges)
      .pipe(
        map(() => [this.form.controls.accountId.value, this.form.controls.region.value] as const),
        distinctUntilChanged(([a, r], [nextA, nextR]) => a === nextA && r === nextR),
        switchMap(([account, region]) => {
          if (this.isEditMode) return of(null);

          this.tableLoadFailed = false;
          this.tables = [];
          this.form.controls.table.setValue(null);
          this.form.controls.table.disable();
          this.form.controls.targetPk.setValue(null);
          this.form.controls.pkOperator.setValue(null);
          this.form.controls.targetSk.setValue(null);
          this.form.controls.skOperator.setValue(null);
          this.form.controls.wholeTable.setValue(false);

          if (
            account &&
            region &&
            accountRegions(this.route.snapshot.data['accounts'], account).some(
              (r) => r.code === region,
            )
          ) {
            this.spinnerService.setIsLoading(true);
            return this.accountsHttp.getTables(account, region).pipe(
              finalize(() => {
                this.spinnerService.setIsLoading(false);
              }),
              catchError(() => {
                this.tableLoadFailed = true;
                return of(null);
              }),
            );
          } else {
            this.tables = [];
            this.form.controls.table.disable();
            this.form.controls.targetSk.disable();
            this.form.controls.skOperator.disable();
          }
          return of(null);
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((tables) => {
        if (tables) {
          this.tables = tables;
          this.form.controls.table.enable();
        }
      });

    this.form.controls.table.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((v) => {
        if (this.isEditMode) return;

        this.activeRuleset = null;
        this.matchingScope = null;
        if (this.tableHasSortKey(v)) {
          if (!this.form.controls.wholeTable.value) this.form.controls.targetSk.enable();
        } else {
          this.form.controls.targetSk.setValue(null);
          this.form.controls.targetSk.disable();
          this.form.controls.skOperator.setValue(null);
          this.form.controls.skOperator.disable();
        }
      });

    this.form.controls.table.valueChanges
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        switchMap((v) => {
          if (!v) return of(null);
          const accountId = this.form.controls.accountId.value!;
          const region = this.form.controls.region.value!;
          this.spinnerService.setIsLoading(true);
          return this.adminHttp.getActiveRuleset(accountId, region, v).pipe(
            finalize(() => this.spinnerService.setIsLoading(false)),
            catchError(() => of(null)),
          );
        }),
      )
      .subscribe((ruleset) => {
        this.activeRuleset = ruleset;
        this.updateMatchingScope();
      });

    this.form.controls.wholeTable.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((wholeTable) => {
        const { table, targetPk, pkOperator, targetSk, skOperator } = this.form.controls;
        if (wholeTable) {
          for (const control of [targetPk, pkOperator, targetSk, skOperator]) {
            control.disable({ emitEvent: false });
          }
        } else {
          targetPk.enable({ emitEvent: false });
          pkOperator.enable({ emitEvent: false });
          // Its own subscription enables the operator again when there is a sort key.
          if (this.tableHasSortKey(table.value)) targetSk.enable();
        }
        this.updateMatchingScope();
      });

    this.form.controls.noSensitiveFields.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((noSensitiveFields) => {
        const { ruleset } = this.form.controls;
        if (noSensitiveFields) {
          this.replacedPaths = this.rulePaths;
          ruleset.clear();
        } else if (!ruleset.length) {
          this.pushRules(this.replacedPaths.length ? this.replacedPaths : ['']);
        }
      });

    this.form.controls.targetPk.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.updateMatchingScope());

    this.form.controls.pkOperator.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.updateMatchingScope());

    this.form.controls.skOperator.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe(() => this.updateMatchingScope());

    this.form.controls.targetSk.valueChanges
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((value) => {
        if (value && value.trim()) {
          this.form.controls.skOperator.enable();
          this.form.controls.skOperator.addValidators(Validators.required);
        } else {
          this.form.controls.skOperator.setValue(null);
          this.form.controls.skOperator.clearValidators();
          this.form.controls.skOperator.disable();
        }
        this.form.controls.skOperator.updateValueAndValidity({ emitEvent: false });
        this.updateMatchingScope();
      });

    if (this.isEditMode) {
      this.loadRulesetForEdit();
    }
  }

  createRuleForm(): FormGroup<RulesetRuleFormType> {
    return this.fb.group<RulesetRuleFormType>({
      path: this.fb.control('', { validators: [Validators.required, Validators.maxLength(255)] }),
    });
  }

  addRule() {
    this.form.controls.ruleset.push(this.createRuleForm());
  }

  removeRule(index: number) {
    if (this.form.controls.ruleset.length === 1) {
      return;
    }
    this.form.controls.ruleset.removeAt(index);
  }

  private loadRulesetForEdit(): void {
    const encodedId = this.route.snapshot.paramMap.get('id');
    const decodedId = encodedId ? this.decodeRulesetId(encodedId) : null;

    if (!decodedId) {
      this.disableEditScopeControls();
      this.setFormError('invalidRulesetId', 'Invalid ruleset identifier.');
      return;
    }

    this.regionOptions = accountRegionOptions(
      this.route.snapshot.data['accounts'],
      decodedId.accountId,
    );
    this.form.patchValue(
      {
        accountId: decodedId.accountId,
        region: decodedId.region,
        table: decodedId.table,
      },
      { emitEvent: false },
    );
    this.disableEditScopeControls();

    if (
      !accountRegions(this.route.snapshot.data['accounts'], decodedId.accountId).some(
        (r) => r.code === decodedId.region,
      )
    ) {
      this.setFormError('rulesetLoad', 'This region is not enabled for the selected account.');
      return;
    }

    this.spinnerService.setIsLoading(true);
    this.accountsHttp
      .getTables(decodedId.accountId, decodedId.region)
      .pipe(
        switchMap((tables) => {
          this.tables = tables;
          return this.adminHttp.getActiveRuleset(
            decodedId.accountId,
            decodedId.region,
            decodedId.table,
          );
        }),
        catchError(() => of(null)),
        finalize(() => {
          this.spinnerService.setIsLoading(false);
        }),
      )
      .subscribe((ruleset) => {
        if (!ruleset) {
          this.setFormError('rulesetLoad', 'Ruleset could not be loaded.');
          return;
        }

        const scope = ruleset.activeRulesets[decodedId.scopeKey];
        if (!scope) {
          this.setFormError('rulesetLoad', 'Ruleset scope not found.');
          return;
        }

        this.activeRuleset = ruleset;
        this.populateEditForm(scope);
        this.disableEditScopeControls();
        this.lockRules(false);
      });
  }

  loadMatchingScope(): void {
    if (!this.matchingScope) return;

    const typedPaths = this.rulePaths.filter((path) => path.trim());
    this.form.controls.version.setValue(this.matchingScope.version ?? null);
    this.showPaths([...typedPaths, ...this.matchingScope.ruleset.map((rule) => rule.path)]);
    this.lockRules(false);
    this.matchingScope = null;
  }

  // Looks for an active scope with the entered keys. While there is one, the rules are locked: saving must replace
  // that scope knowingly, so the user has to load it first.
  private updateMatchingScope(): void {
    if (this.isEditMode) {
      return;
    }

    this.form.controls.version.setValue(null);
    this.matchingScope = null;

    const keys = this.scopeKeys();
    if (this.activeRuleset && keys) {
      this.matchingScope =
        Object.values(this.activeRuleset.activeRulesets).find(
          (scope) =>
            scope.targetPk === keys.targetPk &&
            scope.pkOperator === keys.pkOperator &&
            (keys.targetSk
              ? scope.targetSk === keys.targetSk && scope.skOperator === keys.skOperator
              : !scope.targetSk),
        ) ?? null;
    }

    this.lockRules(this.matchingScope !== null);
  }

  // The keys as entered, or null while they are incomplete. The backend stores another spelling of a number as one key.
  private scopeKeys(): (ScopeKeys & { pkOperator: RulesetOperator }) | null {
    const value = this.form.getRawValue();
    if (value.wholeTable) return { targetPk: '', pkOperator: 'BEGINS_WITH' };

    const targetPk = value.targetPk?.trim();
    const targetSk = value.targetSk?.trim();
    const { skOperator } = value;
    // Scopes saved without a partition key operator match the exact key.
    const pkOperator = value.pkOperator ?? (this.isEditMode ? 'EQUALS' : null);
    if (!targetPk || !pkOperator || (targetSk && !skOperator)) return null;

    return { targetPk, pkOperator, ...(targetSk && skOperator ? { targetSk, skOperator } : {}) };
  }

  private tableHasSortKey(name: string | null): boolean {
    return Boolean(this.tables.find((table) => table.name === name)?.sk);
  }

  private lockRules(locked: boolean): void {
    for (const control of [this.form.controls.ruleset, this.form.controls.noSensitiveFields]) {
      if (locked) control.disable({ emitEvent: false });
      else control.enable({ emitEvent: false });
    }
  }

  private pushRules(paths: string[]): void {
    for (const path of paths) {
      const rule = this.createRuleForm();
      rule.controls.path.setValue(path);
      this.form.controls.ruleset.push(rule);
    }
  }

  // Shows a saved scope, in which no paths means no sensitive fields.
  private showPaths(paths: string[]): void {
    this.replacedPaths = [];
    this.form.controls.noSensitiveFields.setValue(!paths.length, { emitEvent: false });
    this.form.controls.ruleset.clear();
    this.pushRules(paths);
  }

  private populateEditForm(scope: ActiveRulesetScope): void {
    this.form.patchValue(
      {
        wholeTable: isWholeTableScope(scope),
        targetPk: scope.targetPk,
        pkOperator: scope.pkOperator ?? null,
        targetSk: scope.targetSk ?? null,
        skOperator: scope.skOperator ?? null,
        version: scope.version ?? null,
      },
      { emitEvent: false },
    );
    this.showPaths(scope.ruleset.map((rule) => rule.path));
  }

  private disableEditScopeControls(): void {
    this.form.controls.accountId.disable({ emitEvent: false });
    this.form.controls.region.disable({ emitEvent: false });
    this.form.controls.table.disable({ emitEvent: false });
    this.form.controls.wholeTable.disable({ emitEvent: false });
    this.form.controls.targetPk.disable({ emitEvent: false });
    this.form.controls.pkOperator.disable({ emitEvent: false });
    this.form.controls.targetSk.disable({ emitEvent: false });
    this.form.controls.skOperator.disable({ emitEvent: false });
  }

  private decodeRulesetId(value: string): DecodedRulesetId | null {
    try {
      const decoded = this.fromBase64Url(value);
      const [accountId, region, table, ...scopeParts] = decoded.split('#');
      const scopeKey = scopeParts.join('#');

      if (!accountId || !region || !table || !scopeKey) {
        return null;
      }

      return { accountId, region, table, scopeKey };
    } catch {
      return null;
    }
  }

  private fromBase64Url(value: string): string {
    const base64 = value.replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64.padEnd(base64.length + ((4 - (base64.length % 4)) % 4), '=');
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));

    return new TextDecoder().decode(bytes);
  }

  private setFormError(key: string, message: string): void {
    this.form.setErrors({ ...(this.form.errors ?? {}), [key]: message });
  }

  submit() {
    if (this.form.invalid) {
      showValidationErrors(this.form);
      return;
    }

    if (this.form.controls.ruleset.disabled) return;

    const value = this.form.getRawValue();
    const scopeKeys = this.scopeKeys();
    if (!scopeKeys) return;

    const payload: CreateRulesetRequestPayload = {
      accountId: value.accountId ?? '',
      region: value.region ?? '',
      table: value.table ?? '',
      ruleset: value.ruleset.map((rule) => ({
        path: rule.path?.trim() ?? '',
      })),
      ...scopeKeys,
    };

    if (value.version) {
      payload.version = value.version;
    }

    if (payload.ruleset.length) {
      this.save(payload);
      return;
    }

    this.modalService.confirm({
      nzTitle: 'Save without redaction?',
      nzContent: `This states that ${describeScope(scopeKeys)} in ${payload.table} have no sensitive fields. Requesters with access see them in full, unless another ruleset redacts them.`,
      nzOkText: 'Save without redaction',
      nzOkDanger: true,
      nzOnOk: () => this.save(payload),
    });
  }

  private save(payload: CreateRulesetRequestPayload): void {
    this.saveError = null;
    this.spinnerService.setIsLoading(true);
    this.adminHttp
      .createRulesetRequest(payload)
      .pipe(
        finalize(() => {
          this.spinnerService.setIsLoading(false);
        }),
      )
      .subscribe({
        next: () => {
          this.router.navigate(['/admin/configuration']);
        },
        error: (err) => {
          if (err.status === 404) {
            this.form.setErrors({ notFound: 'Target entity not found' });
          } else {
            this.saveError =
              err.status === 409
                ? this.conflictMessage(payload)
                : (invalidKeyMessage(err) ?? 'The ruleset could not be saved.');
          }
        },
      });
  }

  // A new scope also conflicts when the entered number is another spelling of a key that has a ruleset already: the
  // backend reduces both to the same key, while the form only finds a scope by the same text.
  private conflictMessage(payload: CreateRulesetRequestPayload): string {
    return payload.version || this.isEditMode
      ? 'Someone else changed this ruleset. Reload the page and try again.'
      : 'These keys already have a ruleset. Update that one instead.';
  }
}
