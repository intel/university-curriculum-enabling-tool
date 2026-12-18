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

