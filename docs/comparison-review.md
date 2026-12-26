# Spending comparison review

No outstanding release blocker was identified in the comparison component or its read path. The review covers the local changes and uses synthetic data.

## Access and data handling

- The comparison GET route requires a signed-in session and applies the existing read limit. It validates the expense filters and requires both dates within a maximum of 731 days. Responses are private and cannot be cached.
- The first aggregation stage in lib/expenses.ts applies the same account, category, payment and date filters as the expense list. The response contains only calendar dates and daily purchase and refund totals in minor currency units. The local replica-set test includes a second account with a purchase on the same date.
- The panel cancels superseded requests and checks the result key before display. Its own retry state and React error boundary isolate comparison failures from the bar chart.

## Interpretation and checks

The comparison uses calendar periods anchored to the selected end date, capped at today. The start date still controls the existing analytics. Net spending attributes refunds to purchase dates. Completed periods are compared in full. For partial periods the headline uses matching elapsed dates, clamped to the prior month's last day. The dashed line includes the entire previous period. A zero baseline suppresses percentage change.

The default test suite passed 283 tests. The opt-in MongoDB test passed separately. Production build, type checking and npm audit passed. Lint reported only two existing generated coverage warnings. An isolated Playwright preview exercised all period buttons, both spending modes and navigation at 320, 375 and 1280 pixels with synthetic responses. Both lines rendered without horizontal page overflow. A signed-in end-to-end session with live filters was outside this verification.
