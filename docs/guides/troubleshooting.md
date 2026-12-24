# Troubleshooting Guide

This guide covers common issues you may encounter when using University Curriculum Enabling Tool.

*Documentation in progress.*

## Service Logs

Service output is written to `.process-manager/logs/` as `<service>.out.log` and `<service>.err.log`.

- Secrets, URL credentials, document text, and absolute paths are redacted before they reach the files.
- Each file is capped at 5 MB with 3 rotated backups. Files older than 14 days are deleted at the next start.
- The directory is readable only by the account that runs the tool (`0700`; files `0600`).
- Error responses show a short reference ID. Search the logs for that ID to find the matching entry.

### Debug Logging

Debug lines are off by default. To enable them for troubleshooting, set `UCET_DEBUG=1` in the environment and restart the services. Secrets and paths stay redacted. Turn debug logging off when finished.

| Variable | Default | Purpose |
| --- | --- | --- |
| `UCET_DEBUG` | off | Enables debug lines and exception details. |
| `UCET_LOG_MAX_BYTES` | 5242880 | Maximum size of one log file before rotation. |
| `UCET_LOG_BACKUP_COUNT` | 3 | Number of rotated files to keep. |
| `UCET_LOG_RETENTION_DAYS` | 14 | Age in days after which logs are deleted. |
| `UCET_LOG_DIR` | unset | Also writes a rotating backend log file to this directory. |

## Running as root or Administrator

The tool refuses to start services as `root` on Linux*, because the services would inherit full system rights. Run it as a standard user. If you must run as root, for example in a container or CI job, set `UCET_ALLOW_ROOT=1`:

```bash
UCET_ALLOW_ROOT=1 ./run.sh
```

On Windows*, the tool starts but logs a warning when run from an elevated (Administrator) session.

## Missing Environment Variables in Services

Each service receives only the variables it needs, not the full launcher environment. These variables reach every service:

- Proxies: `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`, `ALL_PROXY`
- Custom certificate authorities: `SSL_CERT_FILE`, `SSL_CERT_DIR`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`, `NODE_EXTRA_CA_CERTS`
- Offline or mirrored Hugging Face*: `HF_ENDPOINT`, `HF_HUB_OFFLINE`, `TRANSFORMERS_OFFLINE`
- Cache and tuning: `XDG_CACHE_HOME`, `XDG_CONFIG_HOME`, `OMP_NUM_THREADS`, `CUDA_VISIBLE_DEVICES`

`HF_HOME` also reaches the backend. `HF_TOKEN` reaches only the frontend and OVMS, and `PAYLOAD_SECRET` only the frontend.

To pass another variable, list its name in `UCET_EXTRA_ENV` (comma-separated) before you start the tool:

```bash
UCET_EXTRA_ENV=MY_SETTING,OTHER_SETTING ./run.sh
```

The process manager logs the name, never the value, of each explicitly configured variable it drops.

## Stale Process State After a Reboot

The process manager records each service's PID and start time in `.process-manager/processes.json`. It stops a recorded PID only if its start time still matches, so a reused PID is never killed. On Linux, the start time comes from `/proc`. On Windows, it comes from PowerShell (`Get-Process`). If the start time cannot be read, the check is skipped and only the PID is compared. If that happens, delete `.process-manager/processes.json` after a reboot.

## Protecting `.env` Files

The installers restrict `.env`, `frontend/.env`, and the standalone `.env` files to the current user. On Linux, they use `chmod 600`. On Windows, they use `icacls`, which also keeps access for SYSTEM and Administrators.

*Other names and brands may be claimed as the property of others.

