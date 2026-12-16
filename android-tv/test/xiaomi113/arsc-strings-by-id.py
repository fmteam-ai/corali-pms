# Every simple string resource of an APK set (base + config splits), keyed by resource ID, in «aapt2 dump resources» form.
import sys
from zipfile import ZipFile
from androguard.core.axml import ARSCParser
out = {}
for apk in sys.argv[1:]:
    z = ZipFile(apk)
    if "resources.arsc" not in z.namelist(): continue
    p = ARSCParser(z.read("resources.arsc")); p._analyse()
    for rid, cfgs in p.resource_values.items():
        if (rid >> 16) & 0xff == 0: continue
        for cfg, e in cfgs.items():
            if e.is_complex(): continue
            it = e.key
            if getattr(it, "data_type", None) != 3: continue  # TYPE_STRING
            v = p.stringpool_main.getString(it.data)
            if "-" in (cfg.get_language_and_region() or ""): continue  # regional variants: the TV runs the default / plain language
            loc = cfg.get_language() if hasattr(cfg, "get_language") else ""
            loc = "" if not loc or loc == "\x00\x00" else loc
            out.setdefault(rid, {}).setdefault(loc, v)
for rid in sorted(out):
    print(f"    resource 0x{rid:08x} string/r{rid:08x}")
    for lang, v in out[rid].items():
        print(f'      ({lang}) "' + v.replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ") + '"')
