import { AuditEntry } from '../../../core/models';
import { toAuditLogCsv } from './audit-log-csv';

const entry: AuditEntry = {
  userId: 'alice',
  createdAt: Date.UTC(2026, 11, 30, 9, 5, 7, 42),
  accountId: '111111111111',
  region: 'eu-central-1',
  table: 'orders',
  targetPk: 'order-1',
  targetSk: 'DETAILS',
  requestId: 'request-1',
  issueKey: 'ISSUE-1',
  recordFound: true,
  unredactedPaths: ['customer.email', 'items[].name'],
};

describe('audit log CSV', () => {
  const lines = (...entries: AuditEntry[]) => toAuditLogCsv(entries).split('\r\n');
  const withKey = (targetPk: string) => toAuditLogCsv([{ ...entry, targetPk }]);

  it('has a header and one line for each entry, as UTF-8 that spreadsheets recognize', () => {
    expect(lines(entry, { ...entry, targetSk: undefined, recordFound: false, unredactedPaths: [] })).toEqual([
      '\uFEFFTime (UTC),Username,Account,Region,Table,Target PK,Target SK,Request ID,Jira issue,Record found,Unredacted paths',
      '2026-12-30T09:05:07.042Z,alice,111111111111,eu-central-1,orders,order-1,DETAILS,request-1,ISSUE-1,Yes,customer.email; items[].name',
      '2026-12-30T09:05:07.042Z,alice,111111111111,eu-central-1,orders,order-1,,request-1,ISSUE-1,No,None',
      '',
    ]);
  });

  it('says which values of an older entry were not recorded', () => {
    const { userId, createdAt, table, targetPk } = entry;

    expect(lines({ userId, createdAt, table, targetPk, targetSk: 'N/A' })[1]).toBe(
      '2026-12-30T09:05:07.042Z,alice,Not recorded,Not recorded,orders,order-1,N/A,Not recorded,Not recorded,Not recorded,Not recorded',
    );
  });

  for (const start of ['=', '+', '-', '@', '\t']) {
    it(`keeps a cell that starts with ${JSON.stringify(start)} from running as a formula`, () => {
      expect(withKey(`${start}1+1`)).toContain(`,orders,'${start}1+1,DETAILS,`);
    });
  }

  it('keeps a cell that starts with a carriage return from running as a formula', () => {
    expect(withKey('\r=1+1')).toContain(`,orders,"'\r'=1+1",DETAILS,`);
  });

  // Excel splits lines at semicolons where they separate lists, also inside quotes that do not start a cell.
  it('keeps the parts into which a spreadsheet may split a cell from running as formulas', () => {
    expect(withKey('x;=1+1;-2')).toContain(`,orders,x;'=1+1;'-2,DETAILS,`);
    expect(withKey('x;"=1+1"')).toContain(`,orders,"x;'""=1+1""",DETAILS,`);
    expect(withKey('x\n=1+1')).toContain(`,orders,"x\n'=1+1",DETAILS,`);
    expect(withKey('x\t@y')).toContain(`,orders,x\t'@y,DETAILS,`);
  });

  it('leaves formula characters inside a cell alone', () => {
    expect(withKey('a=b+c-d@e')).toContain(',orders,a=b+c-d@e,DETAILS,');
  });

  it('quotes commas, quotes, and line breaks', () => {
    expect(withKey('a,b')).toContain(',orders,"a,b",DETAILS,');
    expect(withKey('say "hi"')).toContain(',orders,"say ""hi""",DETAILS,');
    expect(withKey('a\nb')).toContain(',orders,"a\nb",DETAILS,');
    expect(withKey('=HYPERLINK("http://x","y")')).toContain(
      `,orders,"'=HYPERLINK(""http://x"",""y"")",DETAILS,`,
    );
  });
});
