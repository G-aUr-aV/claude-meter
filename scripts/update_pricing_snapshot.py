"""Refresh app/data/pricing_snapshot.json from LiteLLM and report any disagreement with the fallback table.

    python scripts/update_pricing_snapshot.py            # fetch from LiteLLM
    python scripts/update_pricing_snapshot.py prices.json  # use an already-downloaded copy
"""
from __future__ import annotations

import json
import sys
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app.pricing import DATA_DIR, LITELLM_URL, TOKEN_FIELDS, fetch_litellm, load_json, normalize_litellm  # noqa: E402


def main() -> None:
    if len(sys.argv) > 1:
        models = normalize_litellm(load_json(Path(sys.argv[1])))
    else:
        models = fetch_litellm()
    fallbacks = load_json(DATA_DIR / "pricing_fallbacks.json")["models"]
    for name, fb in sorted(fallbacks.items()):
        live = models.get(name)
        if not live:
            print(f"  only in fallbacks: {name}")
            continue
        diffs = [f"{f} {fb.get(f)} vs {live.get(f)}" for f in TOKEN_FIELDS
                 if fb.get(f) is not None and live.get(f) is not None and abs(fb[f] - live[f]) > 1e-9]
        if diffs:
            print(f"  DIFF {name}: " + "; ".join(diffs))
    snapshot = {
        "source": LITELLM_URL,
        "fetched_at": datetime.now(timezone.utc).replace(microsecond=0).isoformat(),
        "models": dict(sorted(models.items())),
    }
    out = DATA_DIR / "pricing_snapshot.json"
    out.write_text(json.dumps(snapshot, indent=1) + "\n")
    print(f"wrote {len(models)} models to {out}")


if __name__ == "__main__":
    main()
