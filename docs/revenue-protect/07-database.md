# 07 · Database schema and migration

Migration: `packages/db/migrations/0124_revenue_protect.sql`. Undo: `packages/db/rollback/0124_revenue_protect.down.sql`. Types: `packages/db/src/types.ts`.

## 1. Rules for every table

- `tenant_id` on every row, with forced row-level security (`tenant_isolation`). The application role (`hos_app`) cannot see or write another business's rows.
- Foreign keys always include `tenant_id`, so a row cannot point at another business's booking.
- Money in `bigint` minor units with its currency. No floating point.
- Records of what happened are **append-only**, enforced by triggers (`prevent_mutation`): booking terms, calls and messages, exceptions, case steps. Truncating them is refused too.
- **No column for any card data**: no card number, expiry, security code, OTP or authentication value.

## 2. Tables

| Table | One row per | Main columns | Protection |
|---|---|---|---|
| `revenue_protect_plan` | business | `tier` (BASIC, PROFESSIONAL, ENTERPRISE), `features_on` and `features_off` (parts added to or taken out of the tier), `set_by` (the Stay360 person) | `hos_app` may only read it. No row: every part is on |
| `payment_policy` | policy version | `policy_key`, `version`, `property_id` (null: all branches), `priority`, `conditions` (jsonb), `requirement` (jsonb), `status` (DRAFT, PUBLISHED, RETIRED), author, publisher | One published version per key (unique index). Trigger: a published policy cannot be changed except to retire it; its publisher cannot be its author; a retired one stays retired; only drafts can be deleted |
| `reservation_payment_terms` | booking and version | `version`, `reason` (BOOKED, CHANGED), `basis` (RATE_PLAN, POLICY), `policy_id`, `policy_version`, `required_minor`, `due_at`, `request_from`, `terms` (jsonb: the whole decision with its reasons) | Append-only |
| `reservation.confirm_on_payment` | (new column) | boolean, false by default | A hold that becomes a confirmed booking when its advance is paid |
| `channel_payment_profile` | branch and OTA | `collection`, `off_platform_requests`, `card_replacement_hours`, `no_show_report_hours`, `terms_note`, who checked and when | Check: `ALLOWED` needs a note and who checked it |
| `rp_settings` | branch | `follow_up`, `risk`, `no_show` (jsonb) | Checked by the API against the schemas |
| `rp_task` | booking and step | `step_key`, `action`, `due_at`, `status` (OPEN, DONE, SKIPPED), `done_how`, `skip_reason` | Unique (booking, step key): a step is never made twice |
| `rp_contact_log` | call or message | `how`, `outcome` (8 values), `promised_at`, `arrival_at`, `note`, who | Append-only |
| `rp_exception` | decision | `kind` (WAIVE, EXTEND, REVOKE), `until_at`, `reason_code`, `note`, who | Append-only. The latest row counts |
| `rp_case` | OTA case | `kind`, `status`, `card_failure`, `validated_via`, `evidence`, `wait_until`, `amount_minor` | One open case of each kind per booking. Check: an invalid-card case needs a failure, how it was found and evidence |
| `rp_case_event` | case step | `step`, `outcome`, `reference`, `note`, who | Append-only |

New rights in `permission`: `revenue_protect.view`, `.follow_up`, `.report`, `.manage`, `.policy_publish`, `.exception`, `.ota_case`, `.ota_approve`. They are given to the role templates in `packages/auth/src/roles.ts`.

## 3. Relations

```mermaid
erDiagram
  tenant ||--o| revenue_protect_plan : "has"
  tenant ||--o{ payment_policy : "drafts"
  property ||--o{ payment_policy : "own policies"
  property ||--o| rp_settings : "has"
  property ||--o{ channel_payment_profile : "per OTA"
  reservation ||--o{ reservation_payment_terms : "versions"
  payment_policy ||--o{ reservation_payment_terms : "applied as"
  reservation ||--o{ rp_task : "follow-up"
  reservation ||--o{ rp_contact_log : "calls"
  reservation ||--o{ rp_exception : "decisions"
  reservation ||--o{ rp_case : "OTA cases"
  rp_case ||--o{ rp_case_event : "steps"
```

## 4. Safety of the migration

- **Adds only.** One new column on `reservation`, with a default, so existing rows are untouched. No existing column changes; no data is moved.
- Bookings that already exist have no terms row. They keep working as before (API test *without a policy or an OTA profile …*), except that an OTA booking's guest is asked only once the branch has saved that OTA's terms and they allow it, and not before the booking's free cancellation ends (decision D-1).
- Runs in one transaction, like every migration (`packages/db/src/migrate.ts`), which also checks that an applied migration file was not changed afterwards.
- **Undo:** the rollback script drops everything the migration added, **with its data** (policies, terms, calls, cases). Database test *the rollback script removes all of it, and the migration applies again after it* runs it. Take a backup before undoing in production; see [17](17-deployment-and-rollback.md).

## 5. Idempotency and races

| Risk | Answer |
|---|---|
| Two follow-up rounds at once | `INSERT … ON CONFLICT DO NOTHING` on (booking, step key) |
| Two people publishing the same policy key | One published version per key (unique index); the second gets an error |
| Two cases of one kind for a booking | Unique open case per (booking, kind): `CASE_ALREADY_OPEN` |
| A booking made twice | The existing idempotency key on bookings |
| A payment notification received twice | The existing order number and transaction checks of online payments |
| Payment and cancellation at the same moment | Unchanged from before Revenue Protect: online payments lock the booking row while a payment is recorded, and a payment that arrives for a cancelled booking waits for a person. Not load-tested ([14](14-qa-test-plan-and-results.md)) |
