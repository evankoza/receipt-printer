"""Copy the messenger page into a static site (GitHub Pages etc.).

    python publish-messenger.py <site folder> <relay url, e.g. https://relay.example.com>
"""
import pathlib
import shutil
import sys

site, relay = pathlib.Path(sys.argv[1]), sys.argv[2].rstrip("/")
web = pathlib.Path(__file__).parent / "web"
page = (web / "messages.html").read_text(encoding="utf-8")
blank = '<meta name="relay" content="">'
assert page.count(blank) == 1, "messages.html lost its relay tag"
site.mkdir(parents=True, exist_ok=True)
(site / "index.html").write_text(page.replace(blank, blank.replace('""', f'"{relay}"')), encoding="utf-8", newline="\n")
for name in ("messages.js", "messages.webmanifest", "paper-mail.svg"):
    shutil.copyfile(web / name, site / name)
print(f"messenger copied to {site}, talking to {relay}")
