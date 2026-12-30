"""Read one row from Supabase so the project does not get paused for inactivity.

The free plan pauses a project after about a week with no activity, and the dashboard is
only used monthly, so the gap between real runs is always longer than the timeout. Supabase
counts genuine app requests as activity, so this reads an actual row rather than calling
something that returns a constant -- a request that never touches a table has been reported
not to count.

Costs nothing, sends a few hundred bytes, and only ever reads. Run it daily from Task
Scheduler via keep_awake.bat. If it ever does pause anyway, nothing is lost: the data stays
and the project is resumed with one click in the Supabase dashboard.

The service key is read from scripts/config.json, which is gitignored, and never leaves
this machine except in the request to Supabase itself.
"""

import json
import sys
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

TIMEOUT = 30
HERE = Path(__file__).resolve().parent


def main() -> int:
    stamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    try:
        config = json.loads((HERE / "config.json").read_text(encoding="utf-8"))
    except Exception as e:
        print(f"{stamp}  cannot read config.json -- {e}")
        return 1

    sb = config.get("supabase") or {}
    url, key = sb.get("url"), sb.get("service_key")
    if not url or not key or "PASTE" in key:
        print(f"{stamp}  Supabase not configured in config.json; nothing to do")
        return 0

    # A real table read, which is what the inactivity check looks at.
    req = urllib.request.Request(
        f"{url.rstrip('/')}/rest/v1/snapshots?select=period&order=period.desc&limit=1")
    req.add_header("apikey", key)
    req.add_header("Authorization", f"Bearer {key}")

    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
            rows = json.loads(r.read().decode("utf-8"))
        latest = rows[0].get("period") if rows else "(no rows)"
        print(f"{stamp}  awake -- latest snapshot {latest}")
        return 0
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:200]
        print(f"{stamp}  HTTP {e.code} {detail}")
        return 1
    except Exception as e:
        # DNS failure is what a paused project looks like: its hostname is withdrawn.
        print(f"{stamp}  unreachable -- {e}")
        print(f"{stamp}  if this persists, the project may be paused: resume it at "
              f"https://supabase.com/dashboard")
        return 1


if __name__ == "__main__":
    sys.exit(main())
