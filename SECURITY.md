# Security policy

## Status

This backend is a **testnet MVP** and has not been audited. It holds testnet signing keys in environment variables, and refuses to sign on any other network. A production deployment needs a proper key-management setup (HSM, KMS or an external signer).

## Reporting a vulnerability

Please report privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability**. Do not open a public issue or pull request for a security problem.

Include what you found, how to reproduce it, and what an attacker could do with it.

## What counts

In scope:

- Calling a console route without a valid token, or with a role that should be refused
- A maker approving their own mint or burn request
- Private data (cash references, alerts, approvals, tokens, secrets) reachable from a public route or a log
- Forging or replaying a webhook that a receiver following the README would accept
- An evidence pack that verifies but does not match what happened on chain
- SQL injection or other input handling flaws

Out of scope: problems that need access to the server's `.env` or database, denial of service against a local development setup, and testnet RPC availability.

## Related repositories

- [clawmark-contracts](https://github.com/clawmarkhq/clawmark-contracts/security)
- [clawmark-frontend](https://github.com/clawmarkhq/clawmark-frontend/security)
