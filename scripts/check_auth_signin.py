"""Can anyone still sign in?

external.email is now false. In GoTrue that flag gates the email provider as a whole, not
only registration, so the question is whether it has also shut the door on Megan and Bert.

The probe is a password grant for an address that does not exist, with a random password:
nothing is created, no real account is touched, and no real credential is sent. Only the
error code matters -- the provider gate is checked before the user is looked up, so
  email_provider_disabled -> nobody can sign in, the dashboard is locked
  invalid_credentials     -> the provider still works, this address simply is not one
"""
import json, secrets, urllib.request, urllib.error
from pathlib import Path

CONFIG_PATH = Path(__file__).resolve().parent / "config.json"
sb = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))["supabase"]
URL = sb["url"].rstrip("/")
PUBLISHABLE = "sb_publishable_je1a_y38cKwFMggIT11sCg_DPzfVHNc"

payload = json.dumps({
    "email": f"does-not-exist-{secrets.token_hex(6)}@example.invalid",
    "password": secrets.token_urlsafe(24),
}).encode()

req = urllib.request.Request(
    f"{URL}/auth/v1/token?grant_type=password", data=payload,
    headers={"apikey": PUBLISHABLE, "Authorization": f"Bearer {PUBLISHABLE}",
             "Content-Type": "application/json"})
try:
    with urllib.request.urlopen(req, timeout=30) as r:
        print("HTTP", r.status, "- a token came back, which should not happen")
except urllib.error.HTTPError as e:
    body = e.read().decode()
    print("HTTP", e.code)
    try:
        d = json.loads(body)
        code = d.get("error_code") or d.get("error") or ""
        print("  error_code:", code)
        print("  message   :", d.get("msg") or d.get("error_description") or d.get("message"))
        print()
        if code == "email_provider_disabled":
            print("  => EMAIL SIGN-IN IS OFF. Megan and Bert cannot log in either.")
        elif code in ("invalid_credentials", "invalid_grant"):
            print("  => sign-in still works; that address simply is not a user.")
        else:
            print("  => unrecognised; read the message above.")
    except ValueError:
        print(" ", body[:400])
