import { Component, inject } from '@angular/core';
import { ActivatedRoute, RouterLink } from '@angular/router';
import { NzAlertModule } from 'ng-zorro-antd/alert';
import { NzBreadCrumbModule } from 'ng-zorro-antd/breadcrumb';
import { RULESET_REQUIRED_MESSAGE } from '../../../core/ruleset-required';
import { ItemResponse } from '../services/record-http';
import { Record } from './record';

// Shows the record, or why it is refused: the route resolves `record` to null when no ruleset covers it.
@Component({
  selector: 'app-record-page',
  imports: [NzAlertModule, NzBreadCrumbModule, Record, RouterLink],
  template: `
    @if (isCovered) {
      <app-record />
    } @else {
      <nz-breadcrumb style="margin-bottom: 1rem">
        <nz-breadcrumb-item>
          <a routerLink="/my-requests">My requests</a>
        </nz-breadcrumb-item>
        <nz-breadcrumb-item>Record</nz-breadcrumb-item>
      </nz-breadcrumb>
      <nz-alert nzType="error" [nzMessage]="message" nzShowIcon />
    }
  `,
})
export class RecordPage {
  private readonly record = inject(ActivatedRoute).snapshot.data[
    'record'
  ] as ItemResponse<unknown> | null;
  protected readonly isCovered = this.record !== null;
  protected readonly message = RULESET_REQUIRED_MESSAGE;
}
