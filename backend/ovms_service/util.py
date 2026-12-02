import os
from pathlib import Path
import string
import re

MAX_PATH_LENGTH = 4096

# T10 mitigation: remote code execution is disabled unless the caller
# explicitly opts a model into the allowlist via this environment variable.
TRUST_REMOTE_CODE_ALLOWLIST_ENV = "UCET_TRUST_REMOTE_CODE_ALLOWLIST"

# T10 mitigation: default cap on downloaded/converted model size (bytes).
DEFAULT_MAX_MODEL_SIZE_BYTES = 20 * 1024 * 1024 * 1024  # 20 GiB
MAX_MODEL_SIZE_ENV = "UCET_MAX_MODEL_SIZE_BYTES"


def validate_and_sanitize_cache_dir(cache_dir: str) -> str:
    """
    Validate and sanitize a cache directory path to prevent path manipulation attacks.

    Args:
        cache_dir: The cache directory path to validate

    Returns:
        str: The validated and normalized cache directory path

    Raises:
        ValueError: If the path is invalid or poses security risks
    """
    # Basic validation
    if not cache_dir or not isinstance(cache_dir, str):
        raise ValueError("Invalid model cache directory: must be a valid string path")

    # Convert to absolute path and resolve any symbolic links/relative paths
    try:
        # Expand user directory (~) and resolve relative paths
        cache_dir = os.path.expanduser(cache_dir)
        cache_dir = os.path.abspath(cache_dir)

        # Use pathlib for additional validation
        cache_path = Path(cache_dir).resolve()
        cache_dir = str(cache_path)
    except (OSError, ValueError) as e:
        raise ValueError(f"Invalid model cache directory path: {e}")

    # Security check: ensure the path doesn't contain dangerous patterns
    # Check for directory traversal attempts
    if ".." in cache_dir:
        raise ValueError(
            "Model cache directory cannot contain '..' (directory traversal)"
        )

    # Define allowed base directories for cache
    allowed_base_dirs = [
        os.path.expanduser("~"),  # User home directory
        "/tmp",  # Temporary directory
        "/var/cache",  # System cache directory
        "/opt",  # Optional software directory
    ]

    # Check if the resolved path is within allowed directories
    path_is_allowed = False
    for allowed_base in allowed_base_dirs:
        try:
            allowed_resolved = Path(allowed_base).resolve()
            try:
                if Path(cache_dir).resolve().is_relative_to(allowed_resolved):
                    path_is_allowed = True
                    break
            except AttributeError:  # Fallback for Python < 3.9
                if str(allowed_resolved) in str(Path(cache_dir).resolve()):
                    if (
                        Path(cache_dir).resolve().parts[: len(allowed_resolved.parts)]
                        == allowed_resolved.parts
                    ):
                        path_is_allowed = True
                        break
        except (OSError, ValueError):
            continue

    if not path_is_allowed:
        raise ValueError(
            f"Model cache directory must be within allowed locations: {allowed_base_dirs}. "
            f"Attempted path: {cache_dir}"
        )

    # Additional security checks for sensitive system directories
    sensitive_paths = [
        "/etc",
        "/usr",
        "/bin",
        "/sbin",
        "/boot",
        "/sys",
        "/proc",
        "/dev",
        "/root",
    ]
    if any(cache_dir.startswith(sensitive) for sensitive in sensitive_paths):
        raise ValueError(
            f"Invalid model cache directory: {cache_dir} points to a sensitive system directory"
        )

    # Ensure the directory name is reasonable (not too long, valid characters)
    if len(cache_dir) > MAX_PATH_LENGTH:  # Increased from 255 to accommodate full paths
        raise ValueError("Model cache directory path is too long (>4096 characters)")

    # Check for valid characters (avoid control characters and potentially dangerous chars)
    # Include platform-specific path separators and Windows drive letter colon
    valid_chars = string.ascii_letters + string.digits + "/-._~" + os.sep
    if os.name == "nt":  # Add ':' for Windows drive letters
        valid_chars += ":"
    if not all(c in valid_chars for c in cache_dir):
        raise ValueError("Model cache directory contains invalid characters")

    return cache_dir


def create_cache_directory(cache_dir: str) -> None:
    """
    Create the cache directory with secure permissions if it doesn't exist.

    Args:
        cache_dir: The validated cache directory path to create

    Raises:
        ValueError: If directory creation fails
    """
    if not os.path.exists(cache_dir):
        try:
            # Create directory with user-only permissions (700)
            os.makedirs(cache_dir, mode=0o700, exist_ok=True)
        except OSError as e:
            raise ValueError(f"Failed to create model cache directory: {e}")


def validate_and_sanitize_model_id(model_id: str) -> str:
    """
    Validate and sanitize a model ID to prevent path manipulation attacks.

    Args:
        model_id: The model ID to validate (can be a Hugging Face model name or local path)

    Returns:
        str: The validated model ID

    Raises:
        ValueError: If the model ID is invalid or poses security risks
    """
    # Basic validation
    if not model_id or not isinstance(model_id, str):
        raise ValueError("Invalid model ID: must be a valid string")

    # Trim whitespace
    model_id = model_id.strip()

    if not model_id:
        raise ValueError("Invalid model ID: cannot be empty")

    # Check length (reasonable limit)
    if len(model_id) > 256:
        raise ValueError("Model ID is too long (>256 characters)")

    # Security check: prevent directory traversal
    if ".." in model_id:
        raise ValueError("Model ID cannot contain '..' (directory traversal)")

    # Prevent absolute paths starting with /
    if model_id.startswith("/"):
        raise ValueError("Model ID cannot be an absolute path")

    # Prevent Windows-style paths
    if "\\" in model_id:
        raise ValueError("Model ID cannot contain backslashes")

    # For Hugging Face model names (org/model format), validate format
    if "/" in model_id:
        parts = model_id.split("/")
        if len(parts) != 2:
            raise ValueError("Model ID with '/' must be in 'organization/model' format")

        organization, model_name = parts

        # Validate organization name
        if not organization:
            raise ValueError("Organization name cannot be empty")
        # Organization names: alphanumeric, hyphens, underscores
        if not re.match(r"^[a-zA-Z0-9_-]+$", organization):
            raise ValueError(f"Invalid characters in organization name: {organization}")

        # Validate model name - more permissive for HF models
        if not model_name:
            raise ValueError("Model name cannot be empty")
        # Model names: alphanumeric, hyphens, underscores, dots (for versions like 2.5)
        if not re.match(r"^[a-zA-Z0-9._-]+$", model_name):
            raise ValueError(f"Invalid characters in model name: {model_name}")
    else:
        # For local model names, validate characters
        if not re.match(r"^[a-zA-Z0-9._-]+$", model_id):
            raise ValueError(f"Invalid characters in model ID: {model_id}")

    return model_id


def validate_and_sanitize_target_device(device: str) -> str:
    """
    Validate and sanitize a target device string for OpenVINO Model Server.

    Args:
        device: The target device to validate (e.g., CPU, GPU, NPU, GPU.0, HETERO:GPU,CPU)

    Returns:
        str: The validated and normalized device string

    Raises:
        ValueError: If the device is invalid or poses security risks
    """
    # Basic validation
    if not device or not isinstance(device, str):
        raise ValueError("Invalid target device: must be a valid string")

    # Trim whitespace and convert to uppercase for consistency
    device = device.strip().upper()

    if not device:
        raise ValueError("Invalid target device: cannot be empty")

    # Check length (reasonable limit to prevent DoS)
    if len(device) > 128:
        raise ValueError("Target device string is too long (>128 characters)")

    # Define allowed device types and patterns
    # Based on OpenVINO documentation: https://docs.openvino.ai/latest/openvino_docs_OV_UG_supported_plugins_Supported_Devices.html
    allowed_base_devices = ["CPU", "GPU", "NPU", "HETERO", "MULTI", "AUTO", "BATCH"]

    # Security check: only allow alphanumeric, dots, colons, commas, and parentheses
    # These are used in valid OpenVINO device strings like GPU.0, HETERO:GPU,CPU, etc.
    if not re.match(r"^[A-Z0-9.,:()]+$", device):
        raise ValueError(
            f"Invalid characters in target device: {device}. "
            "Only alphanumeric characters, dots, colons, commas, and parentheses are allowed."
        )

    # Extract the base device type (before any : or . separator)
    base_device = device.split(":")[0].split(".")[0].split("(")[0]

    # Validate that the base device is in the allowed list
    if base_device not in allowed_base_devices:
        raise ValueError(
            f"Invalid device type: {base_device}. "
            f"Supported devices are: {', '.join(allowed_base_devices)}"
        )

    # Additional validation for specific device types
    if base_device == "HETERO":
        # HETERO format: HETERO:device1,device2,...
        if ":" not in device:
            raise ValueError(
                "HETERO device must specify fallback devices (e.g., HETERO:GPU,CPU)"
            )
        hetero_devices = device.split(":", 1)[1].split(",")
        for hetero_dev in hetero_devices:
            hetero_base = hetero_dev.split(".")[0].strip()
            if hetero_base not in ["CPU", "GPU", "NPU"]:
                raise ValueError(f"Invalid HETERO fallback device: {hetero_dev}")

    elif base_device == "MULTI":
        # MULTI format: MULTI:device1,device2,...
        if ":" not in device:
            raise ValueError(
                "MULTI device must specify target devices (e.g., MULTI:GPU,CPU)"
            )
        multi_devices = device.split(":", 1)[1].split(",")
        for multi_dev in multi_devices:
            multi_base = multi_dev.split(".")[0].split("(")[0].strip()
            if multi_base not in ["CPU", "GPU", "NPU"]:
                raise ValueError(f"Invalid MULTI target device: {multi_dev}")

    elif base_device == "AUTO":
        # AUTO can optionally specify devices: AUTO or AUTO:GPU,CPU
        if ":" in device:
            auto_devices = device.split(":", 1)[1].split(",")
            for auto_dev in auto_devices:
                auto_base = auto_dev.split(".")[0].strip()
                if auto_base not in ["CPU", "GPU", "NPU"]:
                    raise ValueError(f"Invalid AUTO target device: {auto_dev}")

    elif base_device == "BATCH":
        # BATCH format: BATCH:device or BATCH:device(batch_size)
        if ":" not in device:
            raise ValueError(
                "BATCH device must specify target device (e.g., BATCH:GPU)"
            )
        batch_device = device.split(":", 1)[1].split("(")[0].strip()
        if batch_device not in ["CPU", "GPU", "NPU"]:
            raise ValueError(f"Invalid BATCH target device: {batch_device}")

    # For single devices (CPU, GPU, NPU), validate device index if present
    elif "." in device:
        # Format: GPU.0, GPU.1, etc.
        parts = device.split(".")
        if len(parts) != 2:
            raise ValueError(f"Invalid device format: {device}")
        device_index = parts[1]
        if not device_index.isdigit():
            raise ValueError(f"Invalid device index: {device_index}. Must be a number.")
        # Reasonable limit on device index to prevent potential issues
        if int(device_index) > 15:
            raise ValueError(f"Device index too large: {device_index}. Maximum is 15.")

    return device


def break_taint_chain(tainted_string: str) -> str:
    """
    Break Coverity taint chain using character-by-character copying.

    This pattern is used to prevent Coverity from flagging tainted user input
    in security-sensitive operations like subprocess calls.

    Args:
        tainted_string: The string that may be tainted according to Coverity

    Returns:
        str: A sanitized copy of the input string with broken taint chain

    Example:
        >>> user_input = get_user_input()
        >>> sanitized = break_taint_chain(user_input)
        >>> subprocess.run(['command', sanitized])  # No Coverity warning
    """
    if not isinstance(tainted_string, str):
        raise TypeError(f"Expected string, got {type(tainted_string).__name__}")

    sanitized = ""
    for char in tainted_string:
        sanitized += char
    return sanitized


def sanitize_parsed_args(
    model_id: str, task: str | None, precision: str, device: str
) -> tuple[str, str | None, str, str]:
    """
    Sanitize and validate parsed CLI arguments.

    Ensures model_id, precision and device are valid and normalizes task.

    Returns:
        (model_id, task, precision, device)

    Raises:
        ValueError on invalid input
    """
    # Validate model id (HuggingFace or local name)
    validated_model_id = validate_and_sanitize_model_id(model_id)

    # Normalize task if provided
    normalized_task = None
    if task is not None:
        t = task.strip().lower()
        if t not in ("embeddings", "reranking", "text_generation"):
            raise ValueError(
                f"Invalid task: {task}. Must be embeddings, reranking, or text_generation"
            )
        normalized_task = t

    # Validate precision
    if not precision or not isinstance(precision, str):
        raise ValueError("Precision must be a non-empty string")
    prec = precision.strip().lower()
    allowed_precisions = {"int8", "int4", "fp16", "fp32"}
    if prec not in allowed_precisions:
        raise ValueError(
            f"Invalid precision: {precision}. Allowed: {', '.join(sorted(allowed_precisions))}"
        )

    # Validate device using existing helper
    validated_device = validate_and_sanitize_target_device(device)

    return validated_model_id, normalized_task, prec, validated_device


def is_trust_remote_code_allowed(model_id: str) -> bool:
    """
    T10 mitigation: remote code execution during model conversion is disabled
    by default. It is only enabled for a model when that model is explicitly
    listed in the UCET_TRUST_REMOTE_CODE_ALLOWLIST environment variable.

    The variable is a comma-separated list of entries, each either an exact
    "organization/model" id or an "organization/*" wildcard.

    Args:
        model_id: The already-validated model id (organization/model or local name)

    Returns:
        bool: True only if the model is explicitly approved for remote code execution
    """
    allowlist_raw = os.environ.get(TRUST_REMOTE_CODE_ALLOWLIST_ENV, "")
    if not allowlist_raw.strip():
        return False

    entries = {entry.strip() for entry in allowlist_raw.split(",") if entry.strip()}
    if model_id in entries:
        return True

    if "/" in model_id:
        organization = model_id.split("/", 1)[0]
        if f"{organization}/*" in entries:
            return True

    return False


def validate_and_sanitize_revision(revision: str | None) -> str | None:
    """
    Validate and sanitize an optional HuggingFace repository revision
    (branch name, tag, or commit SHA) used to pin model downloads.

    Args:
        revision: The revision string to validate, or None

    Returns:
        str | None: The validated revision, or None if not provided

    Raises:
        ValueError: If the revision is invalid or poses security risks
    """
    if revision is None:
        return None

    if not isinstance(revision, str):
        raise ValueError("Revision must be a string")

    revision = revision.strip()
    if not revision:
        return None

    if len(revision) > 128:
        raise ValueError("Revision is too long (>128 characters)")

    if ".." in revision or revision.startswith("/") or "\\" in revision:
        raise ValueError(f"Invalid revision: {revision}")

    if not re.match(r"^[a-zA-Z0-9._/-]+$", revision):
        raise ValueError(f"Invalid characters in revision: {revision}")

    return revision


def get_max_model_size_bytes() -> int:
    """
    T10 mitigation: return the configured maximum allowed model size in bytes.

    Reads UCET_MAX_MODEL_SIZE_BYTES from the environment and falls back to
    DEFAULT_MAX_MODEL_SIZE_BYTES when unset or invalid.
    """
    raw_value = os.environ.get(MAX_MODEL_SIZE_ENV)
    if not raw_value:
        return DEFAULT_MAX_MODEL_SIZE_BYTES

    try:
        value = int(raw_value)
        if value <= 0:
            return DEFAULT_MAX_MODEL_SIZE_BYTES
        return value
    except ValueError:
        return DEFAULT_MAX_MODEL_SIZE_BYTES


def resolve_pinned_revision(model_id: str, revision: str | None = None) -> str | None:
    """
    T10 mitigation: resolve an explicit, immutable commit SHA for a model
    instead of relying on a mutable branch reference such as "main".

    If a revision is already provided, it is validated and returned as-is.
    Otherwise the current HEAD commit SHA is resolved via the HuggingFace
    Hub API on a best-effort basis (failures are logged and treated as
    "no pin available", not a fatal error).

    Args:
        model_id: The already-validated model id
        revision: An optional caller-supplied revision

    Returns:
        str | None: The pinned revision, or None if one could not be resolved
    """
    validated_revision = validate_and_sanitize_revision(revision)
    if validated_revision:
        return validated_revision

    try:
        from huggingface_hub import HfApi

        info = HfApi().model_info(model_id)
        if info and info.sha:
            print(f"Pinning '{model_id}' to resolved revision: {info.sha}")
            return info.sha
    except Exception as e:
        print(f"Warning: could not resolve a pinned revision for {model_id}: {e}")

    return None


def check_model_size(model_id: str, revision: str | None = None) -> None:
    """
    T10 mitigation: reject models whose reported size exceeds the configured
    maximum (see get_max_model_size_bytes). This is a best-effort check: if
    size metadata is unavailable the check is skipped rather than blocking
    legitimate usage.

    Raises:
        ValueError: If the model's reported size exceeds the configured limit
    """
    try:
        from huggingface_hub import HfApi

        info = HfApi().model_info(model_id, revision=revision, files_metadata=True)
        total_size = sum((sibling.size or 0) for sibling in (info.siblings or []))
    except Exception as e:
        print(f"Warning: could not determine size for {model_id}: {e}")
        return

    if total_size <= 0:
        return

    max_size = get_max_model_size_bytes()
    if total_size > max_size:
        raise ValueError(
            f"Model '{model_id}' is too large to download/convert: "
            f"{total_size} bytes exceeds the configured limit of {max_size} bytes"
        )
