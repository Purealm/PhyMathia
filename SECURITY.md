# Security Policy

## Scope & Threat Model

PhyMathia is designed strictly as a **local-first, single-machine desktop web application**:

- The backend binds to `127.0.0.1` only and enforces a localhost Host allowlist, same-port local CORS/Origin checks, and CSRF protections against cross-site mutating requests.
- **Do not expose PhyMathia directly to a public network or untrusted LAN.**
- **Local Learning Profiles (Multi-Account)**: Profile switching separates canvases, knowledge libraries, quiz records, and learner profiles for organization on a personal device. It is **not** a cryptographic or security-enforced multi-user authentication boundary; anyone with local access to the running service or `data/` directory can read or modify stored profiles.
- **API Keys & Privacy**: Model API keys are stored locally in per-profile `auth.json` (`chmod 0600` + `fsync` on POSIX filesystems; filesystems without POSIX permission semantics, such as NTFS/FUSE mounts, may still expose them to other local OS users). Config API responses (`GET`/`POST /api/models/config`) return masked status only (`hasKey`/`keyHint`, never full plaintext), and plaintext keys are no longer persisted in browser `localStorage` or exported in backups — **re-enter keys after restoring a backup on another machine**. Requests carry `model_config_id` and the backend resolves keys from `auth.json`, strictly binding saved keys to trusted provider origins (saved `base_url` / provider origin allowlist) so tampered `base_url` values cannot exfiltrate them. Requests sent to cloud LLM providers are transmitted to the provider you configured; for fully offline inference, configure a local Ollama-compatible endpoint. High-risk `innerHTML` interpolation sites are gated at zero (`check:innerhtml --max 31 --max-high 0`), though strict CSP is not yet enabled due to inline event handlers.

## Reporting a Vulnerability

If you discover a security issue (such as XSS in rendering/import paths, path traversal, SSRF bypasses, or local origin/CSRF bypasses):

1. **Please do not open a public GitHub Issue** with exploit details.
2. Use GitHub's **Private Vulnerability Reporting** (Security Advisories) on [`Purealm/PhyMathia`](https://github.com/Purealm/PhyMathia/security) to report the issue privately, including:
   - Affected file/endpoint and version (`v1.5.x` or commit SHA)
   - Minimal reproduction steps or proof-of-concept
   - Expected vs. actual security impact

We will acknowledge reports and coordinate a fix before public disclosure.
