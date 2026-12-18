# Copyright (C) 2025 Intel Corporation
# SPDX-License-Identifier: Apache-2.0
"""Redacting, size-limited logging for the backend (threat T7)."""
import io
import logging
import logging.handlers
import os
import re
import sys
import threading
import uuid

REDACTED = "[REDACTED]"
MAX_LOG_FIELD_CHARS = int(os.environ.get("UCET_LOG_MAX_FIELD_CHARS", 500))
LOG_MAX_BYTES = int(os.environ.get("UCET_LOG_MAX_BYTES", 5 * 1024 * 1024))
LOG_BACKUP_COUNT = int(os.environ.get("UCET_LOG_BACKUP_COUNT", 3))

# Field-name matching rules, not credentials. The prefix lets client_secret, DB_PASSWORD and
# AZURE_OPENAI_API_KEY match (\b does not split at '_'). Keep in sync with redact.ts and log-redact.mjs.
_SENSITIVE_FIELD_NAMES = (
    r"[a-z0-9_-]{0,64}(?:"
    + "|".join(
        (
            r"api[_-]?key",
            r"access[_-]?key",
            r"private[_-]?key",
            r"secret",
            r"passw(?:or)?d",
            r"token",
            r"authorization",
            r"credentials?",
            r"session(?:[_-]?id)?",
            r"cookie",
        )
    )
    + ")"
)

_REDACTIONS = (
    (re.compile(r"\bhf_[A-Za-z0-9]{10,}"), REDACTED),
    (re.compile(r"\bsk-[A-Za-z0-9_\-]{16,}"), REDACTED),
    (re.compile(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=\-]{8,}"), "Bearer " + REDACTED),
    (
        re.compile(
            r"(?i)(?P<key>[\"']?\b" + _SENSITIVE_FIELD_NAMES + r"[\"']?\s*[:=]\s*)(?P<val>\"[^\"]*\"|'[^']*'|[^\s,;&}\]\"']+)"
        ),
        r"\g<key>" + REDACTED,
    ),
    (re.compile(r"(?P<scheme>[a-zA-Z][a-zA-Z0-9+.\-]*://)[^/\s:@]+(?::[^/\s@]*)?@"), r"\g<scheme>" + REDACTED + "@"),
    (re.compile(r"(?P<url>https?://[^\s?#\"']+)\?[^\s\"']*"), r"\g<url>?" + REDACTED),
)

# Absolute POSIX, drive-letter, UNC and file:// paths; keep only the final component. A directory
# segment may hold up to 5 space-separated words ("Jane Doe", "My Course"); the last segment stops at
# whitespace. Keep identical to PATH_RE in redact.ts and log-redact.mjs.
_PATH_WORD = r"[^\s\\/:'\"<>|]+"
_PATH_SEGMENT = r"(?:" + _PATH_WORD + r"(?: " + _PATH_WORD + r"){0,4}(?=[\\/])|" + _PATH_WORD + r")"
_PATH_TAIL = r"(?:[\\/]" + _PATH_SEGMENT + r")+"
_PATH_ROOTS = r"home|Users|tmp|var|opt|usr|root|mnt|srv|etc|proc|media|app|data|Volumes|private|workspace"
_PATH_RE = re.compile(
    r"(?<![\w:/.\-])(?:"
    + r"file:///?(?:[A-Za-z]:)?" + _PATH_TAIL
    + r"|/(?:" + _PATH_ROOTS + r")" + _PATH_TAIL
    + r"|[A-Za-z]:" + _PATH_TAIL
    + r"|\\\\" + _PATH_WORD + _PATH_TAIL
    + r")"
)


def _shorten_path(match: "re.Match[str]") -> str:
    value = match.group(0).rstrip("/\\")
    base = re.split(r"[\\/]", value)[-1]
    return "<path>/" + base if base else "<path>"


def redact(value, max_chars: int = None) -> str:
    """Mask secrets, URL credentials/queries and absolute paths, then cap the length."""
    text = value if isinstance(value, str) else str(value)
    limit = MAX_LOG_FIELD_CHARS if max_chars is None else max_chars
    original_length = len(text)
    # Bound the input first so regex cost stays small for huge strings.
    if limit:
        text = text[: limit * 4]
    for pattern, replacement in _REDACTIONS:
        text = pattern.sub(replacement, text)
    text = _PATH_RE.sub(_shorten_path, text)
    if limit and (len(text) > limit or original_length > limit * 4):
        text = text[:limit] + f"...[truncated {original_length - limit} chars]"
    return text


def debug_enabled() -> bool:
    return os.environ.get("UCET_DEBUG", "").strip().lower() in ("1", "true", "yes")


def new_error_id() -> str:
    return uuid.uuid4().hex[:12]


MAX_EXCEPTION_MESSAGE_CHARS = 200


class RedactingFormatter(logging.Formatter):
    """Redacts the final line; without debug, logs the exception type and a capped message, no traceback."""

    def format(self, record: logging.LogRecord) -> str:
        exc_info, exc_text = record.exc_info, record.exc_text
        extra = ""
        if exc_info and not debug_enabled():
            record.exc_info, record.exc_text = None, None
            if exc_info[0]:
                extra = f" | exception={exc_info[0].__name__}"
                message = redact(str(exc_info[1]), max_chars=MAX_EXCEPTION_MESSAGE_CHARS) if exc_info[1] else ""
                if message:
                    extra += f": {message}"
        try:
            line = super().format(record) + extra
        finally:
            record.exc_info, record.exc_text = exc_info, exc_text
        return redact(line, max_chars=MAX_LOG_FIELD_CHARS * 8 if debug_enabled() else MAX_LOG_FIELD_CHARS * 4)


class SecureRotatingFileHandler(logging.handlers.RotatingFileHandler):
    """Rotating handler whose files are always owner-only (0600)."""

    def _open(self):
        fd = os.open(self.baseFilename, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        try:
            os.chmod(self.baseFilename, 0o600)
        except OSError:
            pass
        return io.open(fd, self.mode, encoding=self.encoding, errors=self.errors)


class RedactingStream:
    """Line-buffered stdout/stderr wrapper so stray print() calls are redacted too."""

    MAX_PENDING_CHARS = 8192

    def __init__(self, stream):
        self._stream = stream
        self._buffer = ""
        self._lock = threading.Lock()

    def write(self, data):
        if not isinstance(data, str):
            return self._stream.write(data)
        with self._lock:
            *lines, self._buffer = (self._buffer + data).split("\n")
            for line in lines:
                self._stream.write(redact(line) + "\n")
            # A line without a newline must not grow the buffer without bound.
            if len(self._buffer) >= self.MAX_PENDING_CHARS:
                self._stream.write(redact(self._buffer) + "\n")
                self._buffer = ""
        return len(data)

    def flush(self):
        with self._lock:
            if self._buffer:
                self._stream.write(redact(self._buffer))
                self._buffer = ""
            self._stream.flush()

    def __getattr__(self, name):
        return getattr(self._stream, name)


def install_stream_redaction() -> None:
    for name in ("stdout", "stderr"):
        stream = getattr(sys, name)
        if not isinstance(stream, RedactingStream):
            setattr(sys, name, RedactingStream(stream))


_SAFE_PATH_PUNCTUATION = " /\\-._~:+@"
_SAFE_NAME_PUNCTUATION = "-._"


def _sanitize_log_dir(raw_dir: str) -> str:
    """Return an absolute, allow-list-checked copy of the log directory or raise ValueError."""
    if not isinstance(raw_dir, str) or not raw_dir.strip() or len(raw_dir) > 4096:
        raise ValueError("invalid log directory")
    if ".." in re.split(r"[\\/]", raw_dir):
        raise ValueError("log directory must not contain '..'")
    # Copy character by character so only allow-listed characters survive.
    copied = ""
    for char in raw_dir.strip():
        if not (char.isalnum() or char in _SAFE_PATH_PUNCTUATION):
            raise ValueError("log directory contains invalid characters")
        copied += char
    return os.path.abspath(copied)


def _sanitize_log_name(raw_name: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9" + re.escape(_SAFE_NAME_PUNCTUATION) + r"]", "_", str(raw_name))
    return cleaned.lstrip(".") or "ucet"


def configure_logging(name: str = "ucet") -> logging.Logger:
    """Return the app logger: redacted stderr, plus a rotating 0600 file when UCET_LOG_DIR is set."""
    logger = logging.getLogger(name)
    if getattr(logger, "_ucet_configured", False):
        return logger

    logger.setLevel(logging.DEBUG if debug_enabled() else logging.INFO)
    logger.propagate = False
    formatter = RedactingFormatter("%(asctime)s %(levelname)s %(name)s: %(message)s")

    stream_handler = logging.StreamHandler()
    stream_handler.setFormatter(formatter)
    logger.addHandler(stream_handler)

    raw_log_dir = os.environ.get("UCET_LOG_DIR")
    if raw_log_dir:
        try:
            log_dir = _sanitize_log_dir(raw_log_dir)
        except ValueError as exc:
            logger.warning("UCET_LOG_DIR ignored, file logging disabled: %s", exc)
        else:
            os.makedirs(log_dir, mode=0o700, exist_ok=True)
            try:
                os.chmod(log_dir, 0o700)
            except OSError:
                pass
            file_handler = SecureRotatingFileHandler(
                os.path.join(log_dir, _sanitize_log_name(name) + ".log"),
                maxBytes=LOG_MAX_BYTES,
                backupCount=LOG_BACKUP_COUNT,
                encoding="utf-8",
            )
            file_handler.setFormatter(formatter)
            logger.addHandler(file_handler)

    logger._ucet_configured = True  # type: ignore[attr-defined]
    return logger
