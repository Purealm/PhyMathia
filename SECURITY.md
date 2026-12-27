# Security Policy

## Scope & Threat Model

PhyMathia is designed strictly as a **local-first, single-machine desktop web application**:

- The backend binds to `127.0.0.1` only and enforces a localhost Host allowlist, same-port local CORS/Origin checks, and CSRF protections against cross-site mutating requests.
- **Do not expose PhyMathia directly to a public network or untrusted LAN.**
- **Local Learning Profiles (Multi-Account)**: Profile switching separates canvases, knowledge libraries, quiz records, and learner profiles for organization on a personal device. It is **not** a cryptographic or security-enforced multi-user authentication boundary; anyone with local access to the running service or `data/` directory can read or modify stored profiles.
- **API Keys & Privacy**: Model API keys are stored locally (split into `auth.json` and excluded from standard backups). Requests sent to cloud LLM providers are transmitted to the provider you configured; for fully offline inference, configure a local Ollama-compatible endpoint.

## Reporting a Vulnerability

If you discover a security issue (such as XSS in rendering/import paths, path traversal, SSRF bypasses, or local origin/CSRF bypasses):

1. **Please do not open a public GitHub Issue** with exploit details.
2. Use GitHub's **Private Vulnerability Reporting** (Security Advisories) on [`Purealm/PhyMathia`](https://github.com/Purealm/PhyMathia/security) to report the issue privately, including:
   - Affected file/endpoint and version (`v1.5.x` or commit SHA)
   - Minimal reproduction steps or proof-of-concept
   - Expected vs. actual security impact

We will acknowledge reports and coordinate a fix before public disclosure.
