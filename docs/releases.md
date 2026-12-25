# How a release reaches production

1. **Merge to `main`.** The tests run, one release is built and it goes to AWS staging. The summary of that run ("Deploy to AWS staging") shows the **release id**, 12 characters.
2. **Start the production run.** GitHub, Actions, "Deploy to AWS production", Run workflow, on `main`. Paste the release id, type the **6-digit code** that your authenticator app shows for "Stay360 release approval", and press Run workflow.
3. The run checks the code, puts the release on the production server and checks that it answers. If it does not, the release before it is put back.

To go back to an earlier release, do step 2 with its id. Only the program goes back, not changes to the database.

## The approval

Nothing reaches production without a person's yes. `scripts/release-approval.mjs` accepts one of two:

- **The code.** It counts for the moment the run was started (up to 90 seconds old), works once, and does not carry over when a run is run again. The history of releases then shows the name with "(code)".
- **The Approve button** (Review deployments). GitHub has it while this repository is public. Once the repository is private, GitHub's free, Pro and Team plans drop it, and the code is the only way.

A code that is typed must be right, also when somebody pressed the button.

What the code protects against: a release that nobody approved, for example one that is started by a tool that works with your GitHub account. It does not protect against somebody who may change this repository's workflows; that is decided by who has write access.

GitHub lets a run be run again for 30 days with the workflow as it was then. Runs from before December 2026's change were approved with the button and do not ask for a code, so do not run those again: start a new run.

## The key

The authenticator app and the repository secret `RELEASE_CODE_KEY` (Settings, Secrets and variables, Actions) hold the same key: 32 letters and digits, A to Z and 2 to 7. GitHub never shows it again after it is saved. Do not send it to anyone, and do not paste it into a chat.

- **New phone, or the key was seen by somebody:** make a new key, add it to the app and save it over the old one in GitHub. The old codes stop working at once.
- **To check it:** start "Deploy to AWS production" with the code and "Only check my code" ticked, without a release id. It checks the code and the way to AWS, and deploys nothing.

## Making this repository private

1. Save the key, and check it as above. While the repository is public, GitHub also asks for the Approve button.
2. Look at GitHub's Billing page. Minutes of GitHub Actions are free only for public repositories. Private ones share one allowance (2,000 a month on the free plan, 3,000 on Pro); past it, builds stop unless a payment method and a budget are set. This repository used about 2,500 a month in December 2026.
3. Settings, General, Danger Zone, Change visibility.
4. Check the code again. This time there is no Approve button, and the run goes through on the code alone.
5. Merge something small, and see that staging still builds and deploys.
