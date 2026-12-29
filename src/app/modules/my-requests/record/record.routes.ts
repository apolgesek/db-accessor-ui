import { ActivatedRouteSnapshot, Routes } from '@angular/router';
import { catchError, of, throwError } from 'rxjs';
import { isRulesetRequired } from '../../../core/ruleset-required';
import { RecordPage } from './record-page';
import { RecordHttp } from '../services/record-http';
import { inject } from '@angular/core';

export const RECORD_ROUTES: Routes = [
  {
    path: ':id',
    component: RecordPage,
    resolve: {
      record: (route: ActivatedRouteSnapshot) => {
        const id = route.paramMap.get('id') as string;
        const recordHttp = inject(RecordHttp);
        return recordHttp
          .getRecord(id)
          .pipe(
            catchError((error: unknown) =>
              isRulesetRequired(error) ? of(null) : throwError(() => error),
            ),
          );
      },
    },
  },
];
