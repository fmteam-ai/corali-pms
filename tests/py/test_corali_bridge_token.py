"""v207.10: the bridge signs in again when the controller answers an expired token with HTTP 200 + -44112."""
import importlib.util, os, sys

spec = importlib.util.spec_from_file_location("corali_bridge", os.path.join(os.path.dirname(__file__), "..", "..", "scripts", "corali_bridge.py"))
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)

calls = []
state = {"tokens": 0, "expired": True}

def fake_http(method, url, body=None, headers=None, insecure=False):
    calls.append(url)
    if "/authorize/token" in url:
        state["tokens"] += 1
        return 200, {"errorCode": 0, "result": {"accessToken": "AT-%d" % state["tokens"]}}
    if headers.get("Authorization") == "AccessToken=AT-1" and state["expired"]:
        state["expired"] = False
        return 200, {"errorCode": -44112, "msg": "The access token has expired."}
    return 200, {"errorCode": 0, "result": {"data": [{"siteId": "S1", "name": "CORALI"}]}}

bridge.http = fake_http
om = bridge.Omada({"url": "https://192.168.10.2", "omadacId": "x" * 32, "clientId": "c", "clientSecret": "s", "siteName": "corali"})
assert om.site_id() == "S1", "site found after re-sign-in"
assert state["tokens"] == 2, state

# a controller that keeps saying -44112 after a fresh sign-in: one retry only, then OMADA_AUTH (no endless loop)
def always_expired(method, url, body=None, headers=None, insecure=False):
    if "/authorize/token" in url:
        return 200, {"errorCode": 0, "result": {"accessToken": "AT"}}
    return 200, {"errorCode": -44112}
bridge.http = always_expired
try:
    bridge.Omada({"url": "https://192.168.10.2", "omadacId": "x" * 32, "clientId": "c", "clientSecret": "s"}).site_id()
    raise SystemExit("expected OMADA_AUTH")
except bridge.OmadaError as e:
    assert str(e) == "OMADA_AUTH", e
print("ok corali_bridge token refresh")
