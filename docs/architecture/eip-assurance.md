# Independent engineering assurance

The Factory consumes the existing EIP Review Host pinned at v1.10.0 (`69ce92a286814c18241016e422c21b1d685e1c4a`; see "Bumping the pinned EIP release" below). The PR-only workflow uses read-only permissions, no AI provider, no paid service, and verifies the head, base, repository, PR, run, engine, gate, policy source and analysis outcomes. It does not publish PR comments or deploy.

The first onboarding PR may use the EIP-supported base-policy advisory fallback only for the same-repository `integration/eip-assurance-onboarding` branch to main, while main lacks a policy. Independently review the policy and workflow and verify actual evidence before integration. Once merged, the base policy is mandatory; caller or policy changes still require independent review. This does not change branch protection.

## Bumping the pinned EIP release

The pin lives in the `env:` block at the top of `.github/workflows/eip-assurance.yml`: `EIP_COMMIT` (the full commit SHA) and `EIP_VERSION` (the release tag, for display and for the action's own input). GitHub Actions does not allow an expression after `uses:`, so the same SHA must also appear once on the `uses: IcodeNet/icode-engineering-intelligence-platform@<sha>` line. The step "Check the review action pin matches EIP_COMMIT" fails the run if the two differ, so a forgotten edit cannot pass quietly. To bump:

1. Choose the release, then find its full 40-character commit SHA. Never use a tag or a branch name after `uses:`.
2. Change `EIP_COMMIT` and `EIP_VERSION` in the `env:` block.
3. Change the SHA on the `uses:` line to the same value.
4. Update the SHA quoted at the top of this page, and have the change independently reviewed, as it is a change to a protected `.github/` file.

Factory has co-located tests under src/ and ui/; EIP distinguishes test file names using its test expectation checks. Existing Factory CI remains mandatory. A passing EIP report is not a substitute for independent engineering review or production approval.

For AEEP-related integration PRs, inspect the exact-head EIP artifact and findings, exact-head CI and separate reviewer findings. Merge through the authorised coordinator only with all gates satisfied. The proposed deployment workflow removes main-push deployment and guards the job to a deliberate workflow dispatch on main. This separates engineering merges from a separately authorised release. The owner must approve this operational policy change before integration; check the current workflow and governance again before merging. No credentials, infra changes or deployment are authorised by this onboarding.
