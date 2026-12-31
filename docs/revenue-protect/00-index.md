# Stay360 Revenue Protect

*Secure bookings. Reduce no-shows. Protect hotel revenue.*

**Status, 31 December 2026:** merged on 26 December 2026 (#237) and on the live system since that day (decision D-4); risk when booked was added on 29 December 2026 and reached the live system on 31 December 2026. **Not yet tried with a real guest or a real payment.** The pilot at Creek, Ramna and Boulevard was approved on 26 December 2026 (D-3) and has not started. Read [20 · Release readiness](20-release-readiness.md) first. It says what works, what is staff-assisted, what is not built and what is needed to go live.

Revenue Protect works inside the existing Stay360 system. It uses the existing bookings, bills, PayFast connection, messages, audit log, rights and background jobs. Nothing was rebuilt: it adds payment terms that stay with each booking, a payment status apart from the booking status, follow-up, a work queue, OTA cases recorded by staff, no-show checks and a dashboard.

## Documents

The numbers in the brief (section 27) are given in the right-hand column. Files 05 and 09 keep the names that the code already points to.

| File | Document | For | Brief § 27 |
|---|---|---|---|
| [01](01-audit-report.md) | Audit of the existing system | Founder, engineers | 1 |
| [02](02-product-requirements.md) | Product requirements | Founder, product | 2 |
| [03](03-software-requirements.md) | Software requirements | Engineers, testers | 3 |
| [04](04-architecture.md) | Architecture and integration diagrams | Engineers | 4 |
| [05](05-provider-capability-matrix.md) | Payment provider capability matrix | Founder, engineers | 5 |
| [06](06-channel-compliance-matrix.md) | Channel policy and compliance matrix | Managers, product | 6 |
| [07](07-database.md) | Database schema and migration | Engineers | 7 |
| [08](08-api.md) | API | Engineers | 8 |
| [09](09-security-and-pci.md) | Security, card data and threat model | Security, engineers | 12 |
| [10](10-state-diagrams.md) | Payment and booking state diagrams | Engineers, testers | 9 |
| [11](11-user-stories.md) | User stories and acceptance criteria | Product, testers | 10 |
| [12](12-ui-ux.md) | Screens | Designers, staff trainers | 11 |
| [13](13-roadmap.md) | Development plan and roadmap | Founder, project lead | 13 |
| [14](14-qa-test-plan-and-results.md) | Test plan and **measured** results | Testers | 14 |
| [15](15-staff-sops.md) | Staff procedures and training | Front desk, managers | 15 |
| [16](16-gateway-bank-questionnaire.md) | Questions for the payment provider and the bank | Founder, finance | 16 |
| [17](17-deployment-and-rollback.md) | Deployment and rollback | Operations | 17 |
| [18](18-limitations-and-dependencies.md) | Limitations and third-party dependencies | Everyone | 18 |
| [19](19-sunset-pilot-plan.md) | Sunset BnB pilot (Creek, Ramna and Boulevard) | Founder, managers | 19 |
| [20](20-release-readiness.md) | Implementation and release readiness | Founder | 20 |

## Where the code is

| Part | Path |
|---|---|
| Rules engine: pure functions with no database and no clock | `packages/revenue-protect/src` |
| Migration and its undo script | `packages/db/migrations/0124_revenue_protect.sql`, `packages/db/rollback/0124_revenue_protect.down.sql` |
| API, background job | `apps/api/src/revenue-protect/`, `apps/api/src/jobs/platform-jobs.ts` |
| Where bookings and payment requests use it | `apps/api/src/reservations/reservations.service.ts`, `apps/api/src/online-payments/online-payments.service.ts`, `deposit-rule.service.ts` |
| Screens | `apps/staff-web/src/protect/`, texts in `apps/staff-web/src/i18n/rvp.ts` (English and Urdu) |
| Tests | `packages/revenue-protect/src/*.test.ts`, `packages/db/test/revenue-protect.test.ts`, `apps/api/test/revenue-protect.test.ts`, `apps/staff-web/e2e/revenueprotect.mjs` |

## Rules that hold everywhere

- No card number, expiry date, security code, OTP or authentication value is stored, logged or sent anywhere by Stay360. The tables have no column for them.
- 3-D Secure and issuer authentication happen on the payment provider's page. Stay360 never sees them and cannot skip them.
- Nothing is charged to a card. Card guarantees, pre-authorisations and no-show charges to a card are **off**, because no provider has been shown to support them (see [05](05-provider-capability-matrix.md)).
- No booking is cancelled and no room is released by a timer, an expired link or an unpaid request. A person decides. For an OTA booking, the cancellation also needs a manager's approval and the OTA's own confirmation.
- A card is reported invalid only with a real card failure, how it was found and what was seen. An unpaid payment link is not a card failure.
- Where the branch has recorded that the OTA takes the money, the guest is never asked to pay it again. Where it has recorded that the contract forbids payment requests, or that nobody has checked, none is sent. An OTA the branch has not recorded is treated the same way: nobody asks its guests, neither staff nor the automatic rule nor follow-up, until a manager saves its terms (founder decision D-1, 25 December 2026). A flexible OTA booking is never asked before its free cancellation ends, including one made before the terms were saved.
- Money goes from the guest to the hotel's own merchant account. Stay360 never collects it centrally.
- Advances are money held, not revenue. The dashboard shows them apart and takes refunds off.
- Nothing in it uses nationality or any protected characteristic. Risk comes only from what happened with the booking and with that guest at that branch.
- PCI DSS: **no certification or compliance is claimed.** See [09](09-security-and-pci.md).
