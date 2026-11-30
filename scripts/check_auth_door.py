"""The flag says the door is shut. This knocks on it.

/auth/v1/settings reports the server's own config, but it is a report. The thing a stranger
with the public key would actually do is POST to /auth/v1/signup, so that is what is tried
here, with the public key, exactly as a stranger would.

GoTrue refuses on disable_signup before it creates anything, so when this is working nothing
is written. If it somehow is NOT working, an account exists that should not -- so the script
deletes it at once with the service key and says so loudly rather than leaving it standing.
"""
import json, secrets, urllib.request, urllib.error
from pathlib import Path

CONFIG_PATH = Path(__file__).resolve().parent / "config.json"
sb = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))["supabase"]
URL = sb["url"].rstrip("/")
SERVICE = sb["service_key"]
PUBLISHABLE = "sb_publishable_je1a_y38cKwFMggIT11sCg_DPzfVHNc"

email = f"rls-probe-{secrets.token_hex(6)}@example.invalid"
payload = json.dumps({"email": email, "password": secrets.token_urlsafe(24)}).encode()

req = urllib.request.Request(
    f"{URL}/auth/v1/signup", data=payload,
    headers={"apikey": PUBLISHABLE, "Authorization": f"Bearer {PUBLISHABLE}",
             "Content-Type": "application/json"})
try:
    with urllib.request.urlopen(req, timeout=30) as r:
        d = json.loads(r.read().decode())
    uid = (d.get("user") or d).get("id")
    print(f"HTTP {r.status}  *** REGISTRATION SUCCEEDED -- THE DOOR IS STILL OPEN ***")
    print("  created:", email, "id", uid)
    if uid:
        dreq = urllib.request.Request(
            f"{URL}/auth/v1/admin/users/{uid}", method="DELETE",
            headers={"apikey": SERVICE, "Authorization": f"Bearer {SERVICE}"})
        with urllib.request.urlopen(dreq, timeout=30) as dr:
            print(f"  deleted again (HTTP {dr.status}) -- but the setting is not doing its job")
except urllib.error.HTTPError as e:
    d = json.loads(e.read().decode() or "{}")
    code = d.get("error_code") or d.get("error") or ""
    print(f"HTTP {e.code}")
    print("  error_code:", code)
    print("  message   :", d.get("msg") or d.get("error_description") or d.get("message"))
    print()
    print("  => registration refused; nothing was created."
          if code in ("signup_disabled", "email_provider_disabled")
          else "  => refused, but not for the reason expected -- read the message above.")

# and the two real accounts must be untouched by any of this
req = urllib.request.Request(
    f"{URL}/auth/v1/admin/users?per_page=50",
    headers={"apikey": SERVICE, "Authorization": f"Bearer {SERVICE}"})
with urllib.request.urlopen(req, timeout=30) as r:
    users = json.loads(r.read().decode()).get("users", [])
print(f"\n=== accounts on the project: {len(users)} ===")
for u in sorted(users, key=lambda x: x.get("email") or ""):
    print(f"  {u.get('email'):<28} confirmed={bool(u.get('email_confirmed_at'))}  "
          f"last sign-in {(u.get('last_sign_in_at') or 'never')[:19]}")
