# Insurance premium review

The review covered the Investments form, premium confirmation, payment history and investment API. No blocking defect remained in the tested paths.

## High priority safeguards

- Duplicate confirmations could inflate the balance. The PATCH handler in app/api/investments/route.ts checks the signed-in owner, currency, version, active status, due date and absence of that date in history. One conditional database write adds the amount, appends history, increments the version and advances the date.
- Stale edits and deletes could discard confirmed payments. Both now check the same version. Once history exists, the ordinary editor cannot change the policy type or total, or move the schedule back to a paid date.
- The server applies the existing rate and origin checks, accepts a strict request shape, calculates the next date itself and checks the total limit before incrementing. No payment credentials or external money movement are involved.

## Operational limits

The existing renewal field is interpreted as the next unpaid due date for active recurring insurance. Check older records before first confirmation. History starts with the first confirmation. Finex does not infer payments from the opening balance. The history is stored with the policy and removed if that record is deleted. There is no payment reversal action. Reminders are visible on the policy card while viewing Investments.

## Verification

The default suite passed 287 tests. Two database tests passed separately on a disposable replica set, including concurrent confirmations and rejection of foreign or stale writes. Isolated Playwright previews used synthetic data at 320 and 1200 pixels. Production build and type checking passed. Lint reported two warnings in generated coverage files. A live signed-in end-to-end flow was not tested.
