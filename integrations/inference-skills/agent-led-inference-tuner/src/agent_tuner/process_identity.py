"""Read-only OS process identity observations for the restricted local E2."""

from __future__ import annotations

import hashlib
import os
import select
import signal
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Literal


class ActiveExecutionUnsupportedError(RuntimeError):
    """Raised before any active execution side effect on non-Linux hosts."""


def require_linux_active_execution(operation: str) -> None:
    if not sys.platform.startswith("linux"):
        raise ActiveExecutionUnsupportedError(
            f"LINUX_ACTIVE_EXECUTION_REQUIRED: {operation}"
        )


@dataclass(frozen=True)
class ProcessIdentityObservation:
    pid: int
    status: Literal["running", "zombie", "exited", "absent", "unknown"]
    process_start_id: str | None
    executable_path: str | None
    detail: str | None = None

    @property
    def alive(self) -> bool:
        return self.status == "running"


@dataclass
class StableProcessHandle:
    pid: int
    platform_kind: Literal["linux_pidfd"]
    raw_handle: int
    observation: ProcessIdentityObservation

    def close(self) -> None:
        if self.raw_handle < 0:
            return
        os.close(self.raw_handle)
        self.raw_handle = -1

    def send_signal(self, *, force: bool) -> None:
        if self.raw_handle < 0:
            raise RuntimeError("stable process handle is closed")
        signal.pidfd_send_signal(
            self.raw_handle, signal.SIGKILL if force else signal.SIGTERM
        )

    def wait_exited(self, timeout_seconds: float) -> bool:
        if self.raw_handle < 0:
            return True
        readable, _, _ = select.select([self.raw_handle], [], [], timeout_seconds)
        return bool(readable)


def file_sha256(path: Path | str) -> str:
    digest = hashlib.sha256()
    with Path(path).open("rb") as handle:
        while chunk := handle.read(1024 * 1024):
            digest.update(chunk)
    return "sha256:" + digest.hexdigest()


def _observe_linux(pid: int) -> ProcessIdentityObservation:
    process_dir = Path("/proc") / str(pid)
    stat_path = process_dir / "stat"
    try:
        stat = stat_path.read_text(encoding="utf-8")
        closing = stat.rfind(")")
        if closing < 0:
            raise ValueError("malformed /proc stat comm field")
        fields_after_name = stat[closing + 2 :].split()
        process_state = fields_after_name[0]
        start_ticks = fields_after_name[19]
        status = "zombie" if process_state in {"Z", "X", "x"} else "running"
        executable: str | None
        try:
            executable = os.path.realpath(os.readlink(process_dir / "exe"))
        except OSError:
            executable = None
        return ProcessIdentityObservation(
            pid=pid,
            status=status,
            process_start_id=f"linux-proc-startticks-{start_ticks}",
            executable_path=executable,
            detail=f"proc_state={process_state}",
        )
    except (FileNotFoundError, ProcessLookupError):
        return ProcessIdentityObservation(pid, "absent", None, None)
    except PermissionError as exc:
        return ProcessIdentityObservation(
            pid, "unknown", None, None, f"permission_denied:{exc}"
        )
    except (IndexError, OSError, ValueError) as exc:
        raise RuntimeError(f"PROCESS_IDENTITY_UNAVAILABLE: {pid}: {exc}") from exc


def observe_process_identity(pid: int) -> ProcessIdentityObservation:
    if pid <= 0:
        raise ValueError("pid must be positive")
    if sys.platform.startswith("linux"):
        return _observe_linux(pid)
    raise ActiveExecutionUnsupportedError(
        "LINUX_ACTIVE_EXECUTION_REQUIRED: observe_process_identity"
    )


def current_process_identity() -> ProcessIdentityObservation:
    return observe_process_identity(os.getpid())


def current_os_boot_identity() -> str:
    require_linux_active_execution("current_os_boot_identity")
    try:
        boot_id = Path("/proc/sys/kernel/random/boot_id").read_text(
            encoding="utf-8"
        ).strip()
        machine_id = Path("/etc/machine-id").read_text(encoding="utf-8").strip()
    except OSError as exc:
        raise RuntimeError(f"LINUX_HOST_IDENTITY_UNAVAILABLE: {exc}") from exc
    if not boot_id or not machine_id:
        raise RuntimeError("LINUX_HOST_IDENTITY_UNAVAILABLE: empty identity component")
    payload = f"Linux|{machine_id}|{boot_id}".encode("utf-8")
    return "host-boot-sha256-" + hashlib.sha256(payload).hexdigest()


def open_stable_process_handle(pid: int) -> StableProcessHandle:
    require_linux_active_execution("open_stable_process_handle")
    if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
        raise RuntimeError("LINUX_PIDFD_UNAVAILABLE")
    pidfd = os.pidfd_open(pid, 0)
    try:
        observation = _observe_linux(pid)
        if observation.status in {"absent", "unknown"}:
            if observation.status == "absent":
                raise ProcessLookupError(pid)
            raise PermissionError(f"cannot verify pid {pid}: {observation.detail}")
    except Exception:
        os.close(pidfd)
        raise
    return StableProcessHandle(pid, "linux_pidfd", pidfd, observation)


__all__ = [
    "ActiveExecutionUnsupportedError",
    "ProcessIdentityObservation",
    "StableProcessHandle",
    "current_os_boot_identity",
    "current_process_identity",
    "file_sha256",
    "open_stable_process_handle",
    "observe_process_identity",
    "require_linux_active_execution",
]
