# 16 · Questions for the payment provider and the acquiring bank

Send to PayFast (APPS) and to each hotel's acquiring bank. Every answer is evidence for [05](05-provider-capability-matrix.md): record who answered, when, and in what form (email, document, contract clause).

## A. Account and money flow

1. Is each hotel (or each branch) its own merchant, with settlement to its own bank account? Can one merchant account serve several branches, and how is each payment then attributed?
2. Settlement: how many days after payment? Which fees are deducted, and how are they shown?
3. Is the settlement report available by API, by file (format?), or only in the portal?
4. Do you allow a platform (Stay360) to collect funds and redistribute them? *Stay360 does not intend to do this; please confirm it is not needed.*

## B. Payments the guest makes

5. Which methods are live for hotels: cards (Visa, Mastercard, UnionPay, PayPak), JazzCash, Easypaisa, bank account, Raast? Any minimum or maximum amount?
6. Is 3-D Secure always applied to cards? Can a merchant switch it off? *(We will not ask to.)*
7. Is an email address and a mobile number always required? Can a foreign phone number be used?
8. How long is a payment token valid? Can the same order number be paid twice in the live system?
9. The status query (`/api/transaction/view/basket/id/`): which login does it use? Which `status_code` and `response_code` values mean refused, unfinished and unknown? With several attempts for one order, which does it show?
10. Notifications: from which addresses do they come, how often are they retried, and what does your system expect as an answer?

## C. Refunds, voids, disputes

11. Is there an API for refunds or voids, or only the portal? Partial refunds?
12. How are chargebacks notified, and how long does the merchant have to respond? What evidence do you accept for a hotel reservation?

## D. Card capabilities (none will be switched on without written answers)

13. **Tokenization:** can a guest's card be stored by you, with Stay360 receiving only a token? For hotels in Pakistan, in PKR?
14. **Pre-authorisation and capture:** available? How long does an authorisation stay valid? Partial capture?
15. **Merchant-initiated charges:** can a stored card be charged later without the guest present (for example a no-show fee under the guest's agreed terms)? Under which scheme rules (Visa and Mastercard guaranteed reservation, MIT frameworks)?
16. **MOTO:** may a hotel take card details by phone through your system? *(Stay360 will not store them in any case.)*
17. **OTA virtual cards:** can a virtual card from Booking.com or Agoda be charged through you without the card number passing through Stay360?
18. What does the guest's consent have to look like, and what must be kept as proof?
19. With hosted checkout only, which PCI DSS self-assessment questionnaire applies to the hotel and to Stay360? And with tokenization?

## E. Testing

20. Sandbox keys for each capability above, test cards for success, refusal and 3-D Secure failure, and a way to have your server send notifications to our test copy.
21. Can a small live transaction be made and refunded for acceptance, and is there a cost?

## F. For the acquiring bank (where it is not the provider)

22. Is the hotel's merchant category code 7011 (hotels)? Does the bank allow no-show charges and advance deposits under that agreement?
23. What are the dispute rates or limits that would put the account at risk?
24. Does the bank need to approve a platform (Stay360) acting for the hotel?
