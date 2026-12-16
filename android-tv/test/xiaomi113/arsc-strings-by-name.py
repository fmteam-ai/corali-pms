# Dump every string resource of one or more APKs (base + config splits) in «aapt2 dump resources» text form.
import sys, json
from androguard.core.axml import ARSCParser
from zipfile import ZipFile
out = {}
for apk in sys.argv[1:]:
    with ZipFile(apk) as z:
        if "resources.arsc" not in z.namelist(): continue
        p = ARSCParser(z.read("resources.arsc"))
    for pkg in p.get_packages_names():
        for loc in p.get_locales(pkg):
            try: xml = p.get_string_resources(pkg, loc)
            except Exception: continue
            import xml.etree.ElementTree as ET
            root = ET.fromstring(xml.decode("utf-8") if isinstance(xml, bytes) else xml)
            if "-" in loc: continue  # regional variants (en-rGB …): the TV runs en-US = the default strings
            lang = loc if loc not in ("\x00\x00", "") else ""
            if lang == "\x00\x00": lang = ""
            for s in root.findall("string"):
                out.setdefault(s.get("name"), {})[lang] = "".join(s.itertext())
for i, (name, vals) in enumerate(sorted(out.items())):
    print(f"    resource 0x7f{i:06x} string/{name}")
    for lang, v in vals.items():
        print(f'      ({lang}) "' + v.replace("\\", "\\\\").replace('"', '\\"').replace("\n", " ") + '"')
