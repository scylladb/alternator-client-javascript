# Release signing

See [the release runbook](../../RELEASING.md) for operator commands, repository
variables, environment secrets, and retry behavior. Provision a dedicated release
signing identity for this repository.

Private preparation imports only a passphrase-protected signing subkey into an
isolated temporary GnuPG home. The certification primary stays offline. A fresh
agent checks the passphrase; key layout is checked before and after first use.
Passphrases travel through pipes, not command arguments or temporary files.
Public verification uses another isolated keyring without private credentials.
Temporary keyrings and agents are cleaned up on success, failure and catchable
cancellation. Execution supervision requires Linux.

Release signatures must match both configured fingerprints. Expired, revoked,
missing, ambiguous and bad signatures fail. Verification walks all commits after
the original dispatch and checks the release tag's signed name and commit target.
Public certificate changes and fingerprint changes require coordinated review.
Retain old public certificates externally for historical verification.
