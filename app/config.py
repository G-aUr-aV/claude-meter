from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from .pricing import LITELLM_URL


def _paths(value: str) -> list[Path]:
    parts = [p.strip() for chunk in value.split(",") for p in chunk.split(os.pathsep)]
    return [Path(p).expanduser() for p in parts if p]


@dataclass(frozen=True)
class Settings:
    sources: list[Path]
    db_path: Path
    poll_seconds: float
    pricing_url: str
    pricing_refresh_hours: float
    pricing_overrides: Path | None
    default_tz: str

    @classmethod
    def from_env(cls) -> "Settings":
        env = os.environ.get
        default_sources = "/data/claude/projects" if Path("/data/claude/projects").exists() else "~/.claude/projects"
        overrides = env("PRICING_OVERRIDES")
        return cls(
            sources=_paths(env("CLAUDE_PROJECTS_DIRS", default_sources)),
            db_path=Path(env("METER_DB", "/var/lib/claude-meter/meter.db")).expanduser(),
            poll_seconds=max(2.0, float(env("POLL_SECONDS", "15"))),
            pricing_url=env("PRICING_URL", LITELLM_URL),
            pricing_refresh_hours=float(env("PRICING_REFRESH_HOURS", "24")),
            pricing_overrides=Path(overrides).expanduser() if overrides else None,
            default_tz=env("TZ", "UTC") or "UTC",
        )
