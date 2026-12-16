# Security

This repository is an incomplete experimental foundation, not a secure remote-control product. Keep it on localhost; do not expose it publicly or store sensitive project content in it. The current authentication is a single shared password with process-local sessions; it has not undergone security review. Database records are not encrypted by the application. No Claude credentials, cookies, or tokens should be entered into this software.

Report security issues privately to the repository owner; do not include passwords or tokens in reports. Rotate the RCC_PASSWORD and restart the service to invalidate sessions. Delete `.env` only after retaining any credentials needed to access your database; deleting the database volume irreversibly removes stored records.

The opt-in Claude Code hooks retain account and session identifiers locally in a growing JSONL file; they do not yet have automatic retention. Protect and delete that file as appropriate. The extension reads rendered text only when explicitly invoked, and does not transmit it. Neither component has received a security review.
